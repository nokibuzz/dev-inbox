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
import { createAdapter } from '../sources/registry.js';
import { pollSource } from '../sources/runner.js';
import type { SourceConfig } from '../sources/types.js';

/**
 * `dev-inbox doctor`: one line per feature. ✓ works, ✗ set up but broken, – not set up (feature off).
 * "Not set up" is not an error: that feature is simply off.
 */
export type CheckState = 'ok' | 'fix' | 'off' | 'untested';
export interface Check {
  name: string;
  state: CheckState;
  detail: string;
}

const ICON: Record<CheckState, string> = { ok: '✓', fix: '✗', off: '–', untested: '?' };
const tilde = (p: string) => p.replace(homedir(), '~');

/** `brief`: only what works and what to fix; parts you did not set up are one count, not a line each. */
export function formatDoctor(checks: Check[], color = false, opts: { brief?: boolean } = {}): string {
  const paint = (s: CheckState, t: string) => (!color ? t : s === 'ok' ? `\x1b[32m${t}\x1b[0m` : s === 'fix' ? `\x1b[31m${t}\x1b[0m` : `\x1b[2m${t}\x1b[0m`);
  const shown = opts.brief ? checks.filter((c) => c.state !== 'off') : checks;
  const width = Math.max(0, ...shown.map((c) => c.name.length)) + 2;
  const lines = shown.map((c) => `  ${paint(c.state, ICON[c.state])} ${c.name.padEnd(width)}${c.detail}`);
  const count = (s: CheckState) => checks.filter((c) => c.state === s).length;
  const summary = [`${count('ok')} ok`, count('fix') ? `${count('fix')} to fix` : '', count('off') ? `${count('off')} off` : '', count('untested') ? `${count('untested')} not tested` : ''].filter(Boolean).join(' · ');
  const more = opts.brief && count('off') ? `${count('off')} not set up or off: dev-inbox doctor lists them` : '';
  return ['Dev Inbox doctor', ...lines, '', summary, ...(more ? [more] : []), count('fix') || count('off') ? 'Fix or add: dev-inbox wizard' : ''].filter((l, i, a) => l || i < a.length - 1).join('\n');
}

/** Why a call failed, in words a developer can act on. `type` is the source type (REST sources differ). */
export function explainError(msg: string, type = ''): string {
  if (/not signed in/i.test(msg)) return '';
  const jira = type === 'jira-rest' || /\/rest\/(api|agile)\//.test(msg);
  const gitlab = type === 'gitlab-rest';
  const graph = type === 'graph';
  if (/not JSON|sign-in page/i.test(msg)) return ' → a sign-in page answered instead of the API: wrong URL, or company SSO/VPN in between';
  if (/\b401\b|unauthori[sz]ed/i.test(msg)) {
    if (jira) return ' → login rejected: Atlassian e-mail or API token wrong, expired or revoked (new token: dev-inbox wizard)';
    if (gitlab) return ' → token rejected: GitLab token wrong, expired or revoked (new token with read_api: dev-inbox wizard)';
    if (graph) return ' → Microsoft sign-in expired or revoked: dev-inbox login microsoft';
    return ' → sign-in rejected: token wrong or expired, or this user may not use the MCP server (ask your admin)';
  }
  if (/\b(403|404)\b/.test(msg) && /\/board\/\d+/.test(msg)) return ' → board not found, or your account cannot see it: check the board id in the profile and your board access';
  if (/\b403\b|forbidden/i.test(msg)) {
    if (gitlab) return ' → no permission: the token needs read_api, and you need access to the group or project';
    if (graph) return ' → no permission: the app registration lacks this scope, or admin consent is missing';
    return ' → no permission: missing token scope or project access';
  }
  if (/\b429\b|too many requests/i.test(msg)) return ' → rate limit: Dev Inbox waited and will try again; raise pollSeconds if this repeats';
  if (/\b404\b|not found/i.test(msg)) return gitlab ? ' → not found: wrong GitLab URL, or a group/project path in the profile does not exist' : ' → not found: wrong site URL, or the tool or user does not exist on this server';
  if (/ENOTFOUND|ECONNREFUSED|fetch failed|EAI_AGAIN/i.test(msg)) return ' → server unreachable: VPN off or wrong URL';
  if (/no answer in|timed? ?out|ETIMEDOUT/i.test(msg)) return ' → no answer: VPN off or server unreachable';
  return '';
}

const short = (msg: string, n = 110) => msg.replace(/\s+/g, ' ').slice(0, n);

/**
 * Connects, checks the tools, then runs the source's real read-only poll once (the same calls the inbox
 * makes). "Connected" alone is not enough: a server can list its tools and still refuse every query.
 */
export async function checkSource(s: SourceConfig, tools: string[], timeoutMs: number, probe = true): Promise<Check> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      (async () => {
        const conn = await connect(s.id, s.server);
        try {
          // REST sources have no tool list: the poll itself is the test.
          const names = s.server.transport === 'rest' ? tools : (await conn.client.listTools()).tools.map((t) => t.name);
          const missing = tools.filter((t) => !names.includes(t));
          if (missing.length || !probe) return { missing, query: undefined };
          let adapter;
          try {
            adapter = createAdapter(s);
          } catch {
            return { missing, query: undefined };
          }
          const { stats } = await pollSource({ adapter, conn, config: s }, new Date());
          return { missing, query: stats };
        } finally {
          await conn.close().catch(() => {});
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000}s`)), timeoutMs);
      }),
    ]);
    const ms = Date.now() - started;
    if (result.missing.length) return { name: s.id, state: 'fix', detail: `connected, but tools missing: ${result.missing.join(', ')}` };
    const toolsText = `${tools.length}/${tools.length} tools`;
    const q = result.query;
    if (s.server.transport === 'rest' && q) {
      const notes = (q.notes ?? []).filter((n) => !/^GET /.test(n)).join(' · ');
      if (q.errors.length) {
        const first = q.errors[0] ?? '';
        return { name: s.id, state: 'fix', detail: `REST · ${notes ? `${notes} · ` : ''}failed (${q.errors.length}/${q.toolCalls} calls): ${short(first)}${explainError(q.errors.join(' '), s.type)}` };
      }
      return { name: s.id, state: 'ok', detail: `REST · ${notes ? `${notes} · ` : ''}${q.items} item${q.items === 1 ? '' : 's'} · ${ms} ms` };
    }
    if (!q) return { name: s.id, state: 'ok', detail: `connected · ${toolsText} · ${ms} ms` };
    if (q.errors.length) {
      const first = q.errors[0] ?? '';
      return { name: s.id, state: 'fix', detail: `connected · ${toolsText} · query failed (${q.errors.length}/${q.toolCalls} calls): ${short(first)}${explainError(q.errors.join(' '))}` };
    }
    return { name: s.id, state: 'ok', detail: `connected · ${toolsText} · query ok, ${q.items} item${q.items === 1 ? '' : 's'} · ${ms} ms` };
  } catch (err) {
    const msg = short(err instanceof Error ? err.message : String(err), 90);
    return { name: s.id, state: 'fix', detail: `cannot connect: ${msg}${explainError(msg, s.type)}` };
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
      sourceChecks.push(opts.offline ? Promise.resolve({ name: source.id, state: 'untested', detail: 'configured, not tested (--offline): run doctor without --offline to test the server' }) : checkSource(source, integration.tools?.(source) ?? [], opts.timeoutMs ?? 15_000));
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
  for (const s of configured.filter((x) => !seen.has(x.id))) sourceChecks.push(opts.offline ? Promise.resolve({ name: s.id, state: 'untested', detail: 'configured, not tested (--offline)' }) : checkSource(s, [], opts.timeoutMs ?? 15_000));
  for (const d of disabled.filter((x) => !seen.has(x.id))) sourceChecks.push(Promise.resolve({ name: d.id, state: 'fix', detail: d.reason }));
  checks.push(...(await Promise.all(sourceChecks)));
  checks.push(await discoveryCheck(config));
  checks.push(await alertsCheck(config));
  checks.push(await teamsCheck(config));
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
  return { name: 'alerts', state: where === 'none' ? 'off' : 'ok', detail: `${where} · only while the inbox is open (background: dev-inbox wizard service)` };
}

/** Teams alerts: set up, secret present, URL shape, and the last send (accepted is not delivered). */
async function teamsCheck(config: AppConfig): Promise<Check> {
  const raw = config.alerts?.teams;
  if (!raw?.webhook) return { name: 'teams alerts', state: 'off', detail: 'not set up (dev-inbox wizard teams: your private chat with Flow bot)' };
  if (raw.enabled === false) return { name: 'teams alerts', state: 'off', detail: 'turned off in config (alerts.teams.enabled)' };
  const cfg = alertsOf(config).teams;
  if (!cfg?.webhook) return { name: 'teams alerts', state: 'fix', detail: 'TEAMS_WEBHOOK_URL not set in secrets.env · dev-inbox wizard' };
  const { validWebhook } = await import('../teams.js');
  const bad = validWebhook(cfg.webhook);
  if (bad) return { name: 'teams alerts', state: 'fix', detail: `webhook URL: ${bad}` };
  let last: { at: string; state: string; detail: string } | undefined;
  try {
    const { openLocal } = await import('./common.js');
    const local = await openLocal();
    last = local.get('teams:last');
    local.close();
  } catch {
    // no local file yet
  }
  if (!last) return { name: 'teams alerts', state: 'untested', detail: 'set up, nothing sent yet · test: dev-inbox alert test' };
  return { name: 'teams alerts', state: last.state === 'accepted' ? 'ok' : 'fix', detail: `last send ${last.at.slice(0, 16).replace('T', ' ')}: ${last.detail}` };
}

/** Post-deploy health: configured services, and whether each probe server can start here. */
export function healthCheck(config: AppConfig, has: (bin: string) => boolean = (b) => spawnSync('which', [b], { stdio: 'ignore' }).status === 0): Check {
  if (!config.health?.services?.length) return { name: 'health checks', state: 'off', detail: 'no post-deploy checks (dev-inbox wizard health)' };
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

/**
 * A doctor report safe to paste into a bug report: no host names, e-mail addresses, home paths or
 * token-like strings. Versions on top, so whoever reads it can reproduce it.
 */
export function redactReport(text: string, home = homedir()): string {
  return text
    .split(home)
    .join('~')
    .replace(/signed in as [^·\n]+/g, 'signed in as <user> ')
    .replace(/board \d+ "[^"]*"/g, 'board <id> "<board>"')
    .replace(/board \d+/g, 'board <id>')
    .replace(/groups: [^·\n]+/g, 'groups: <groups> ')
    .replace(/https?:\/\/[^\s/'"]+/gi, (m) => `${m.split('://')[0]}://<host>`)
    .replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, '<email>')
    .replace(/\b(glpat|ghp|github_pat|xox[abp]|ATATT|sk-[a-z]+)[-_\w]{8,}/gi, '<token>')
    .replace(/\b([a-z0-9-]+\.)+(com|net|org|io|se|rs|cloud|internal|local|corp)\b/gi, '<host>');
}

export async function doctorCommand(args: string[], config?: string): Promise<number> {
  const checks = await runDoctor({ config, offline: args.includes('--offline') });
  if (args.includes('--copy')) {
    const { VERSION } = await import('../version.js');
    const os = await import('node:os');
    const report = redactReport([`dev-inbox ${VERSION} · node v${process.versions.node} · ${os.platform()} ${os.release()} ${os.arch()}`, formatDoctor(checks, false)].join('\n'));
    console.log(report);
    const copied = spawnSync('pbcopy', { input: report }).status === 0;
    console.error(copied ? '\nCopied (redacted). Check it once more before you share it.' : '\nRedacted. Copy it from above.');
    return checks.some((c) => c.state === 'fix') ? 1 : 0;
  }
  if (args.includes('--json')) console.log(JSON.stringify(checks, null, 2));
  else console.log(formatDoctor(checks, process.stdout.isTTY));
  return checks.some((c) => c.state === 'fix') ? 1 : 0;
}
