import { spawnSync } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { alertsOf, healthOf, configPath, devInboxHome, loadConfig, type AppConfig } from '../config.js';
import { featureOn, featureSource } from '../features.js';
import { readRoster } from '../local/discover.js';
import {
  CLAUDE_HOOK_EVENTS,
  hasCodexNotify,
  hasStatusLine,
  missingClaudeHooks,
  missingCodexHooks,
  missingPaths,
  ourHookCommands,
  type ClaudeSettings,
  type HookSettings,
} from '../local/install.js';
import { connect } from '../mcp/connect.js';
import { INTEGRATIONS } from '../sources/catalog.js';
import type { SourceConfig } from '../sources/types.js';

/**
 * `dev-inbox doctor`: one line per feature. ✓ works, ✗ set up but broken, – not set up (feature off).
 * "Not set up" is not an error: that feature is simply off.
 */
export type CheckState = 'ok' | 'fix' | 'off';
export interface Check {
  name: string;
  state: CheckState;
  detail: string;
}

const ICON: Record<CheckState, string> = { ok: '✓', fix: '✗', off: '–' };
const tilde = (p: string) => p.replace(homedir(), '~');

export function formatDoctor(checks: Check[], color = false): string {
  const paint = (s: CheckState, t: string) => (!color ? t : s === 'ok' ? `\x1b[32m${t}\x1b[0m` : s === 'fix' ? `\x1b[31m${t}\x1b[0m` : `\x1b[2m${t}\x1b[0m`);
  const width = Math.max(...checks.map((c) => c.name.length)) + 2;
  const lines = checks.map((c) => `  ${paint(c.state, ICON[c.state])} ${c.name.padEnd(width)}${c.detail}`);
  const count = (s: CheckState) => checks.filter((c) => c.state === s).length;
  const summary = [`${count('ok')} ok`, count('fix') ? `${count('fix')} to fix` : '', count('off') ? `${count('off')} off` : ''].filter(Boolean).join(' · ');
  return ['Dev Inbox doctor', ...lines, '', summary, count('fix') || count('off') ? 'Fix or add: dev-inbox wizard' : ''].filter((l, i, a) => l || i < a.length - 1).join('\n');
}

async function checkSource(s: SourceConfig, tools: string[], timeoutMs: number): Promise<Check> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      (async () => {
        const conn = await connect(s.id, s.server);
        try {
          const { tools: list } = await conn.client.listTools();
          return list.map((t) => t.name);
        } finally {
          await conn.close().catch(() => {});
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000}s`)), timeoutMs);
      }),
    ]);
    const missing = tools.filter((t) => !result.includes(t));
    const ms = Date.now() - started;
    if (missing.length) return { name: s.id, state: 'fix', detail: `connected, but tools missing: ${missing.join(', ')}` };
    return { name: s.id, state: 'ok', detail: `connected · ${tools.length}/${tools.length} tools · ${ms} ms` };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 90);
    const hint = /not signed in/.test(msg) ? '' : /401|403|unauthor|forbidden/i.test(msg) ? ' → token wrong or missing scope' : '';
    return { name: s.id, state: 'fix', detail: `cannot connect: ${msg}${hint}` };
  } finally {
    clearTimeout(timer);
  }
}

function readJson(path: string): ClaudeSettings | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ClaudeSettings;
  } catch {
    return undefined;
  }
}

function onPath(cmd: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function localChecks(home = homedir()): Check[] {
  const checks: Check[] = [];
  const claudeSettings = readJson(join(home, '.claude', 'settings.json'));
  const claudeFound = existsSync(join(home, '.claude'));
  if (!claudeFound) checks.push({ name: 'claude hooks', state: 'off', detail: 'Claude Code not found · agent status off' });
  else {
    const settings = (claudeSettings ?? {}) as ClaudeSettings;
    const missing = missingClaudeHooks(settings);
    const broken = ourHookCommands(settings, 'claude').flatMap((c) => missingPaths(c, existsSync));
    if (missing.length < CLAUDE_HOOK_EVENTS.length && broken.length)
      checks.push({ name: 'claude hooks', state: 'fix', detail: `point to a missing file (${broken[0]}) · node or Dev Inbox moved: run dev-inbox wizard` });
    else if (missing.length === 0) checks.push({ name: 'claude hooks', state: 'ok', detail: 'instant agent status on' });
    else if (missing.length < CLAUDE_HOOK_EVENTS.length)
      checks.push({ name: 'claude hooks', state: 'ok', detail: `on · ${missing.length} newer events not added yet (${missing.join(', ')}): dev-inbox wizard adds them` });
    else checks.push({ name: 'claude hooks', state: 'off', detail: 'not installed (optional: sessions are found without hooks, hooks are instant)' });
  }

  if (claudeFound) {
    checks.push(
      claudeSettings && hasStatusLine(claudeSettings)
        ? { name: 'status line', state: 'ok', detail: 'Claude Code shows the inbox line' }
        : { name: 'status line', state: 'off', detail: 'not set (optional)' },
    );
    const claudeJson = readJson(join(home, '.claude.json')) as { mcpServers?: Record<string, unknown> } | undefined;
    checks.push(
      claudeJson?.mcpServers?.['dev-inbox']
        ? { name: 'mcp server', state: 'ok', detail: 'agents can ask what needs you' }
        : { name: 'mcp server', state: 'off', detail: 'not added to Claude Code (optional)' },
    );
  }

  const codexToml = join(home, '.codex', 'config.toml');
  if (!existsSync(join(home, '.codex'))) checks.push({ name: 'codex', state: 'off', detail: 'Codex not found · Codex status off' });
  else {
    const toml = existsSync(codexToml) ? readFileSync(codexToml, 'utf8') : '';
    const hooks = readJson(join(home, '.codex', 'hooks.json')) as HookSettings | undefined;
    const missing = missingCodexHooks(hooks ?? {});
    const broken = ourHookCommands(hooks ?? {}, 'codex').flatMap((c) => missingPaths(c, existsSync));
    if (missing.length === 0 && broken.length) checks.push({ name: 'codex hooks', state: 'fix', detail: `point to a missing file (${broken[0]}) · run dev-inbox wizard` });
    else if (missing.length === 0) checks.push({ name: 'codex hooks', state: 'ok', detail: 'Codex status on · trust them once in Codex: /hooks' });
    else if (hasCodexNotify(toml)) checks.push({ name: 'codex notify', state: 'ok', detail: 'turn done only · hooks also show working and approvals: dev-inbox wizard' });
    else if (/^\s*notify\s*=/m.test(toml)) checks.push({ name: 'codex hooks', state: 'off', detail: 'not installed (another notify command is set) · dev-inbox wizard' });
    else checks.push({ name: 'codex hooks', state: 'off', detail: 'not installed · Codex status off · dev-inbox wizard' });
  }

  const notifier = process.platform === 'darwin' ? 'osascript' : 'notify-send';
  checks.push(onPath(notifier) ? { name: 'notifications', state: 'ok', detail: `desktop alerts via ${notifier}` } : { name: 'notifications', state: 'off', detail: `${notifier} not found · desktop alerts off` });
  return checks;
}

export async function runDoctor(opts: { config?: string; offline?: boolean; timeoutMs?: number } = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const [major] = process.versions.node.split('.').map(Number);
  checks.push({ name: 'node', state: (major ?? 0) >= 22 ? 'ok' : 'fix', detail: `v${process.versions.node}${(major ?? 0) >= 22 ? '' : ' · needs 22 or newer'}` });

  let config: AppConfig;
  try {
    config = await loadConfig(opts.config);
  } catch (err) {
    checks.push({ name: 'config', state: 'fix', detail: `cannot read: ${err instanceof Error ? err.message : String(err)}` });
    return checks;
  }
  if (config.synthetic)
    checks.push({
      name: 'config',
      state: 'off',
      detail: config.path ? `${tilde(config.path)} has no sources yet · sources are SYNTHETIC · dev-inbox wizard` : `none at ${tilde(configPath())} · all sources are SYNTHETIC`,
    });
  else {
    const secrets = join(devInboxHome(), 'secrets.env');
    const loose = existsSync(secrets) && process.platform !== 'win32' && (await import('node:fs')).statSync(secrets).mode & 0o077;
    checks.push({ name: 'config', state: loose ? 'fix' : 'ok', detail: `${tilde(config.path ?? '')}${loose ? ' · secrets.env readable by others: chmod 600' : ''}` });
  }

  const oauthOn = featureOn('oauth', config.features);
  checks.push({ name: 'oauth', state: oauthOn ? 'ok' : 'off', detail: oauthOn ? `on (${featureSource('oauth', config.features)}) · off: dev-inbox feature oauth off` : `off (${featureSource('oauth', config.features)}) · Google Calendar sign-in off` });

  const configured = config.synthetic ? [] : config.sources;
  const disabled = config.disabled ?? [];
  const seen = new Set<string>();
  const sourceChecks: Promise<Check>[] = [];
  for (const integration of INTEGRATIONS) {
    const source = configured.find((s) => integration.matches(s));
    const off = disabled.find((d) => (integration.matchesId ? integration.matchesId(d.id) : d.id === integration.id));
    if (source) {
      seen.add(source.id);
      sourceChecks.push(opts.offline ? Promise.resolve({ name: source.id, state: 'ok', detail: 'configured (not tested: --offline)' }) : checkSource(source, integration.tools?.(source) ?? [], opts.timeoutMs ?? 15_000));
    } else if (off) {
      seen.add(off.id);
      const state: CheckState = /disabled|feature off/.test(off.reason) ? 'off' : 'fix';
      const detail =
        off.reason === 'disabled in config'
          ? `turned off · on again: dev-inbox source ${off.id} on`
          : / not set$/.test(off.reason)
            ? `${off.reason} · ${integration.feature} off · no access? dev-inbox source ${off.id} off`
            : `${off.reason} · ${integration.feature} off`;
      sourceChecks.push(Promise.resolve({ name: integration.id, state, detail }));
    } else {
      sourceChecks.push(Promise.resolve({ name: integration.id, state: 'off', detail: integration.unavailable ? `not available: ${integration.unavailable}` : `not set up · ${integration.feature} off` }));
    }
  }
  // Sources the catalog does not know (custom declarative ones) still get a connection test.
  for (const s of configured.filter((x) => !seen.has(x.id))) sourceChecks.push(opts.offline ? Promise.resolve({ name: s.id, state: 'ok', detail: 'configured' }) : checkSource(s, [], opts.timeoutMs ?? 15_000));
  for (const d of disabled.filter((x) => !seen.has(x.id))) sourceChecks.push(Promise.resolve({ name: d.id, state: 'fix', detail: d.reason }));
  checks.push(...(await Promise.all(sourceChecks)));
  checks.push(await discoveryCheck(config));
  checks.push(await alertsCheck(config));
  checks.push(healthCheck(config));
  checks.push(...localChecks());
  return checks;
}

async function alertsCheck(config: AppConfig): Promise<Check> {
  const cfg = alertsOf(config);
  const where = cfg.desktop !== false ? 'desktop' : 'none';
  let daemon: { pid: number; at: string } | undefined;
  try {
    const { openLocal } = await import('./common.js');
    const local = await openLocal();
    daemon = local.get<{ pid: number; at: string }>('daemon');
    local.close();
  } catch {
    // No local file yet.
  }
  const running = daemon && Date.now() - new Date(daemon.at).getTime() < 3 * 60_000;
  if (running) return { name: 'alerts', state: 'ok', detail: `${where} · daemon running (pid ${daemon!.pid}), alerts also when the inbox is closed` };
  return { name: 'alerts', state: where === 'none' ? 'off' : 'ok', detail: `${where} · only while the inbox is open (background: dev-inbox wizard, step Alerts)` };
}

/** Post-deploy health: configured services, and whether each probe server can start here. */
export function healthCheck(config: AppConfig, has: (bin: string) => boolean = (b) => spawnSync('which', [b], { stdio: 'ignore' }).status === 0): Check {
  if (!config.health?.services?.length) return { name: 'health checks', state: 'off', detail: 'no post-deploy checks (dev-inbox wizard, step Health checks)' };
  const cfg = healthOf(config)!;
  const missingSecret = Object.keys(config.health.servers ?? {}).filter((n) => !cfg.servers?.[n]);
  const missingBin = Object.entries(cfg.servers ?? {})
    .filter(([, s]) => s.transport === 'stdio' && !has(s.command))
    .map(([n, s]) => `${n} needs ${(s as { command: string }).command}`);
  const services = cfg.services.map((s) => s.name).join(', ');
  if (missingSecret.length || missingBin.length)
    return { name: 'health checks', state: 'fix', detail: [...missingSecret.map((n) => `${n}: secret missing in secrets.env`), ...missingBin].join(' · ') };
  return { name: 'health checks', state: 'ok', detail: `${services} · ${config.synthetic ? 'SYNTHETIC servers' : Object.keys(cfg.servers ?? {}).join(', ') || 'HTTP only'} · test: dev-inbox health test` };
}

async function discoveryCheck(config: AppConfig): Promise<Check> {
  if (!featureOn('discover', config.features)) return { name: 'claude sessions', state: 'off', detail: 'discovery off (features.discover)' };
  try {
    const found = await readRoster();
    return { name: 'claude sessions', state: 'ok', detail: `${found.length} active · found without hooks (claude agents --json)` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { name: 'claude sessions', state: 'off', detail: code === 'ENOENT' ? 'claude not on PATH' : 'needs Claude Code 2.1.139 or newer (claude agents --json)' };
  }
}

export async function doctorCommand(args: string[], config?: string): Promise<number> {
  const checks = await runDoctor({ config, offline: args.includes('--offline') });
  if (args.includes('--json')) console.log(JSON.stringify(checks, null, 2));
  else console.log(formatDoctor(checks, process.stdout.isTTY));
  return checks.some((c) => c.state === 'fix') ? 1 : 0;
}
