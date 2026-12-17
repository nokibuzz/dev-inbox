import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { stdin, stdout } from 'node:process';
import { Writable } from 'node:stream';
import { createInterface, type Interface } from 'node:readline/promises';
import { configPath, devInboxHome, type AppConfig } from '../config.js';
import {
  addClaudeHooks,
  addCodexHooks,
  addStatusLine,
  claudeEventsFor,
  hasCodexNotify,
  missingClaudeHooks,
  missingCodexHooks,
  ourHookCommands,
  updateHookCommand,
  type ClaudeSettings,
  type HookSettings,
} from '../local/install.js';
import { featureOn } from '../features.js';
import { githubSource, googleCalendarSource, INTEGRATIONS, nth } from '../sources/catalog.js';
import type { SourceConfig } from '../sources/types.js';
import { writeSecrets } from '../secrets.js';
import { formatDoctor, runDoctor } from './doctor.js';
import { selfCommand, splitCmd } from './setup.js';
import type { AlertsConfig } from '../alerts.js';
import { healthStep } from './initHealth.js';
import { argocdStep, gitlabRestStep, icsStep, jiraRestStep, microsoftStep, readInboxDefaults, teamsAlertStep, type InboxDefaults } from './initRest.js';
import { launchdPath, launchdPlist, startCommands, systemdPath, systemdUnit } from '../local/service.js';

/**
 * `dev-inbox wizard` (alias `init`): a step-by-step setup. It asks which tools you use, asks for tokens (hidden input),
 * and writes ~/.dev-inbox/config.json plus ~/.dev-inbox/secrets.env (mode 0600).
 * Agent settings (~/.claude, ~/.codex) change only after an explicit yes, with a backup first.
 * `--profile <file>`: team defaults (GitLab URL and groups, Jira site and boards, Microsoft tenant) from a
 * ViperTerm team profile's `inbox` section. Tokens are typed here only.
 * Read-only: every source it sets up only reads.
 */
const bold = (s: string) => (stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s: string) => (stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);

/** Output that can go quiet: tokens are typed without echo. */
class MutableOutput extends Writable {
  muted = false;
  override _write(chunk: Buffer, _enc: BufferEncoding, done: () => void) {
    const text = chunk.toString();
    if (!this.muted) stdout.write(text);
    else if (text.includes('\n') || text.includes('\r')) stdout.write('\n');
    done();
  }
}

class Prompt {
  constructor(
    private rl: Interface,
    private out: MutableOutput,
  ) {}
  async ask(q: string, def = ''): Promise<string> {
    const a = (await this.rl.question(`${q}${def ? dim(` [${def}]`) : ''}: `)).trim();
    return a || def;
  }
  async yes(q: string, def: boolean): Promise<boolean> {
    const a = (await this.rl.question(`${q} ${dim(def ? '[Y/n]' : '[y/N]')}: `)).trim().toLowerCase();
    return a ? a.startsWith('y') || a.startsWith('d') : def;
  }
  async secret(q: string): Promise<string> {
    stdout.write(`${q} ${dim('(hidden, Enter to skip)')}: `);
    this.out.muted = true;
    try {
      return (await this.rl.question('')).trim();
    } finally {
      this.out.muted = false;
    }
  }
  async choose(q: string, options: string[], def: number[] = []): Promise<number[]> {
    options.forEach((o, i) => console.log(`  ${i + 1}) ${o}`));
    const a = await this.ask(`${q} ${dim(def.length ? '(numbers, comma separated)' : '(numbers, comma separated, Enter to skip)')}`, def.map((i) => i + 1).join(', '));
    return parseChoice(a, options.length);
  }
}

/** "1, 3" or "1 3" to 0-based indexes; out-of-range numbers are ignored. */
export function parseChoice(answer: string, count: number): number[] {
  return [...new Set(answer.split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= count).map((n) => n - 1))];
}

function readJsonFile<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function backup(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const to = `${path}.bak-dev-inbox-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(path, to);
  return to;
}

/**
 * A source from an earlier run: keep it, set it up again, or turn it off. Skipping must never leave a
 * source you cannot use switched on (doctor would show it as broken instead of off).
 */
export type ExistingChoice = 'new' | 'keep' | 'reconfigure' | 'off';
export function existingChoice(answer: string): Exclude<ExistingChoice, 'new'> {
  const a = answer.trim().toLowerCase();
  return a.startsWith('r') ? 'reconfigure' : a.startsWith('o') || a.startsWith('t') ? 'off' : 'keep';
}

async function existingStep(p: Prompt, sources: Map<string, SourceConfig>, id: string, label: string): Promise<ExistingChoice> {
  const s = sources.get(id);
  if (!s) return 'new';
  console.log(`  ${label} is set up${s.enabled === false ? ' (turned off)' : ''}.`);
  const choice = existingChoice(await p.ask(`  Keep, reconfigure or turn off? ${dim('k / r / o')}`, 'k'));
  if (choice === 'off') {
    sources.set(id, { ...s, enabled: false });
    console.log(dim(`  ${label} turned off: doctor shows it as off. On again: dev-inbox source ${id} on`));
  }
  return choice;
}

/** No token typed and none saved: offer to keep the source off until there is one. */
async function tokenLater(p: Prompt, sources: Map<string, SourceConfig>, id: string, label: string, typed: boolean, envName: string): Promise<void> {
  if (typed || process.env[envName]) return;
  const later = await p.yes(`  No ${label} token. Set it up later (${label} stays off until then)?`, true);
  const s = sources.get(id);
  if (later && s) {
    sources.set(id, { ...s, enabled: false });
    console.log(dim(`  ${label} saved, turned off. Later: dev-inbox wizard, or add ${envName} to secrets.env and run dev-inbox source ${id} on`));
  } else console.log(dim(`  ${label} stays on without a token: doctor shows "${envName} not set" until you add it.`));
}

/** Steps in the wizard; each can be skipped with Enter. */
const STEPS = 7;

export async function initCommand(args: string[] = []): Promise<number> {
  if (!stdin.isTTY) {
    console.error('dev-inbox wizard is interactive. Run it in a terminal.');
    return 2;
  }
  // When started from the inbox (/wizard), Ink has just released stdin: take it back.
  if (stdin.isRaw) stdin.setRawMode(false);
  stdin.ref();
  stdin.resume();
  const out = new MutableOutput();
  const rl = createInterface({ input: stdin, output: out, terminal: true });
  const p = new Prompt(rl, out);
  // Secrets of an earlier run (tokens), so tests and fallbacks use the real values.
  (await import('../secrets.js')).loadSecrets();
  const existing = readJsonFile<Partial<AppConfig>>(configPath());
  const sources = new Map<string, SourceConfig>((existing?.sources ?? []).map((s) => [s.id, s]));
  const secrets: Record<string, string> = {};
  const notes: string[] = [];
  // Team defaults (hosts, boards, groups) from a ViperTerm profile. Never tokens.
  const profileFile = args[args.indexOf('--profile') + 1];
  let defaults: InboxDefaults = {};
  if (args.includes('--profile') && profileFile) {
    const d = readInboxDefaults(profileFile);
    if ('error' in d) {
      console.error(d.error);
      rl.close();
      return 2;
    }
    defaults = d;
  }
  const signIn: string[] = [];
  /** Settings beside sources that this run changes (alerts, health checks). */
  const extra: Partial<AppConfig> = {};
  let installService = false;
  let testHealth = false;

  try {
    console.log(`\n${bold('Dev Inbox setup')}`);
    console.log(`Writes ${configPath().replace(homedir(), '~')} and secrets.env (mode 600). Every source is read-only.`);
    if (defaults.profile || defaults.jira || defaults.gitlab || defaults.microsoft || defaults.argocd || defaults.victorialogs)
      console.log(
        dim(
          `Team defaults from ${defaults.profile ? `profile "${defaults.profile}"` : 'the profile'}: ${
            [defaults.gitlab && 'GitLab', defaults.jiras?.length && `Jira${defaults.jiras.length > 1 ? ` (${defaults.jiras.length})` : ''}`, defaults.argocd?.length && `Argo CD (${defaults.argocd.length})`, defaults.microsoft && 'Microsoft 365', defaults.victorialogs && 'VictoriaLogs'].filter(Boolean).join(', ') ||
            'none for Dev Inbox'
          }. Press Enter to accept a default.`,
        ),
      );
    console.log(existing ? 'A config exists. For each source you set up before: keep it, reconfigure it, or turn it off.\n' : 'Skip any step with Enter. Run this again any time: dev-inbox wizard, or /wizard in the inbox.\n');

    // 1. Code hosting
    console.log(bold(`1/${STEPS} Code hosting`));
    const glState = await existingStep(p, sources, 'gitlab', 'GitLab');
    const ghState = await existingStep(p, sources, 'github', 'GitHub');
    const offer = [glState === 'new' ? 'GitLab' : '', ghState === 'new' ? 'GitHub (experimental)' : ''].filter(Boolean);
    const picked = offer.length ? (await p.choose('Which do you use?', offer)).map((i) => offer[i]) : [];
    const code = [glState === 'reconfigure' || picked.includes('GitLab') ? 0 : -1, ghState === 'reconfigure' || picked.includes('GitHub (experimental)') ? 1 : -1];
    // An MCP-based GitLab source from an earlier version: offer the REST one (no MCP server needed).
    if (glState === 'keep' && sources.get('gitlab')?.type === 'gitlab' && (await p.yes('  Switch GitLab to direct REST (recommended: no MCP server, review state from approvals)?', true))) code[0] = 0;
    if (code.includes(0)) {
      const s = await gitlabRestStep(p, defaults.gitlab, sources.get('gitlab'), secrets, (t) => console.log(t), dim);
      if (s) sources.set('gitlab', s);
      if (s?.enabled === false) console.log(dim('  GitLab saved, turned off. On again: dev-inbox wizard, or dev-inbox source gitlab on'));
    }
    if (code.includes(1)) {
      console.log(dim('  Create a fine-grained token: https://github.com/settings/personal-access-tokens  access: notifications, pull requests (read)'));
      const token = await p.secret('GitHub token');
      if (token) secrets.GITHUB_TOKEN = token;
      sources.set('github', githubSource());
      await tokenLater(p, sources, 'github', 'GitHub', Boolean(token), 'GITHUB_TOKEN');
      notes.push('GitHub support is experimental: it reads notifications only and is not tested against the real server yet.');
    }

    // 2. Issues
    console.log(`\n${bold(`2/${STEPS} Tickets`)}`);
    const jiraState = await existingStep(p, sources, 'jira', 'Jira');
    // Rovo MCP needs an admin setting for API tokens and often fails with 401 or missing tools: offer REST.
    const rovo = jiraState === 'keep' && sources.get('jira')?.type === 'jira';
    const toRest = rovo && (await p.yes('  Switch to Jira REST (personal API token, no Rovo MCP)? The old source stays until the test passes.', true));
    if (toRest || jiraState === 'reconfigure' || (jiraState === 'new' && (await p.yes('Do you use Jira (Atlassian cloud)?', Boolean(defaults.jira))))) {
      const old = sources.get('jira');
      const s = await jiraRestStep(p, defaults.jira, old, secrets, (t) => console.log(t), dim);
      if (s && (s.enabled !== false || !toRest)) sources.set('jira', s);
      else if (toRest) console.log(dim('  Kept the old Jira source. Try again: dev-inbox wizard'));
      if (s?.enabled === false && !toRest) console.log(dim('  Jira saved, turned off. On again: dev-inbox wizard, or dev-inbox source jira on'));
    }
    // More Jiras: another site, or a second set of boards under its own name ("Incident Management").
    if (sources.get('jira')?.type === 'jira-rest') {
      for (let n = 1; n < 6; n++) {
        const { id } = nth('jira', 'JIRA_AUTH', n);
        const state = await existingStep(p, sources, id, `Jira #${n + 1} (${String((sources.get(id)?.options as { label?: string })?.label ?? id)})`);
        const d = defaults.jiras?.[n];
        if (state === 'keep' || state === 'off') continue;
        if (state === 'new' && !(await p.yes(d ? `Add "${d.label ?? d.site}" from the team profile?` : 'Add another Jira (another site, or boards under another name)?', Boolean(d)))) break;
        const more = await jiraRestStep(p, d, sources.get(id), secrets, (t) => console.log(t), dim, { n });
        if (more) sources.set(id, more);
      }
    }

    // 3. Deploys
    console.log(`\n${bold(`3/${STEPS} Deploys`)}`);
    const argos = [...sources.values()].filter((s) => s.type === 'argocd');
    let argoState: ExistingChoice = 'new';
    if (argos.length) {
      console.log(`  Argo CD is set up: ${argos.map((s) => (s.options as { label?: string })?.label ?? s.id).join(', ')}.`);
      argoState = existingChoice(await p.ask(`  Keep, reconfigure or turn off? ${dim('k / r / o')}`, 'k'));
      if (argoState === 'off') for (const s of argos) sources.set(s.id, { ...s, enabled: false });
    }
    if (argoState === 'reconfigure' || (argoState === 'new' && (await p.yes('Do you deploy with Argo CD?', Boolean(defaults.argocd?.length))))) {
      for (const s of argos) sources.delete(s.id);
      for (const s of await argocdStep(p, defaults.argocd, argos, secrets, (t) => console.log(t), dim)) sources.set(s.id, s);
    }

    // 4. Calendar (OAuth), chat, cloud agents
    console.log(`\n${bold(`4/${STEPS} Calendar, chat, cloud agents`)}`);
    console.log(dim('  Meetings become cards ("Starts in 10 min") and alerts. Pick one or more:'));
    const icsState = await existingStep(p, sources, 'calendar-ics', 'Calendar link (ICS)');
    const gcState = await existingStep(p, sources, 'calendar', 'Google Calendar');
    const msState = await existingStep(p, sources, 'microsoft', 'Teams and Outlook');
    const calOffer = [
      icsState === 'new' ? 'Outlook / Teams calendar from its ICS link (no admin, no sign-in; Google and Apple links work too)' : '',
      gcState === 'new' ? 'Google Calendar (OAuth sign-in)' : '',
      msState === 'new' ? 'Teams chats, Outlook mail and meetings (Microsoft 365 sign-in; needs an app registration by your admin)' : '',
    ];
    const calList = calOffer.filter(Boolean);
    const calPicked = calList.length ? (await p.choose('Which do you use?', calList, defaults.microsoft?.clientId ? [calList.indexOf(calOffer[2]!)].filter((i) => i >= 0) : [])).map((i) => calList[i]) : [];
    if (icsState === 'reconfigure' || calPicked.includes(calOffer[0])) {
      const r = await icsStep(p, icsState === 'reconfigure', secrets, (t) => console.log(t), dim);
      if (r && r !== 'keep') sources.set('calendar-ics', r);
    }
    const oauthOn = featureOn('oauth', existing?.features);
    const wantGoogle = gcState === 'reconfigure' || calPicked.includes(calOffer[1]);
    if (wantGoogle && !oauthOn) console.log(dim('  OAuth is turned off (dev-inbox feature oauth on). Google Calendar skipped.'));
    else if (wantGoogle) {
      console.log(dim('  One-time setup in Google Cloud (about 3 minutes):'));
      console.log(dim('   1. console.cloud.google.com → pick or create a project → enable "Google Calendar MCP API"'));
      console.log(dim('   2. Google Auth Platform → Clients → Create client → type "Desktop app"'));
      console.log(dim('   3. Copy the client ID and client secret here. Dev Inbox asks only for read-only scopes.'));
      console.log(dim('   Guide: https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server'));
      const clientId = await p.ask('Client ID');
      const secret = await p.secret('Client secret');
      if (clientId) {
        if (secret) secrets.GOOGLE_CLIENT_SECRET = secret;
        sources.set('calendar', googleCalendarSource(clientId));
        if (await p.yes('Sign in now? (opens your browser)', true)) signIn.push('calendar');
        else notes.push('Sign in later: dev-inbox login calendar');
      }
    }
    if (msState === 'reconfigure' || calPicked.includes(calOffer[2])) {
      const r = await microsoftStep(p, defaults.microsoft, sources.get('microsoft'), (t) => console.log(t), dim);
      if (r) {
        sources.set('microsoft', r.source);
        if (r.signIn) signIn.push('microsoft');
        else notes.push('Sign in to Microsoft later: dev-inbox login microsoft');
      }
    }
    for (const i of INTEGRATIONS.filter((x) => x.unavailable)) console.log(`  – ${i.label}: ${dim(i.unavailable!)}`);

    // 5. Local agents
    console.log(`\n${bold(`5/${STEPS} Local agents`)}`);
    const self = selfCommand();
    const home = homedir();
    const claudeSettingsPath = join(home, '.claude', 'settings.json');
    if (existsSync(join(home, '.claude'))) {
      let settings = readJsonFile<ClaudeSettings>(claudeSettingsPath) ?? {};
      if (existsSync(claudeSettingsPath) && !readJsonFile(claudeSettingsPath)) console.log('  ~/.claude/settings.json is not valid JSON. Skipped. Use: dev-inbox setup claude');
      else {
        const changed: string[] = [];
        const stale = ourHookCommands(settings, 'claude').filter((c) => c !== `${self} hook claude`);
        if (stale.length && (await p.yes(`Point the Claude Code hooks to this install (${self})? Now: ${stale[0]}`, true))) {
          settings = updateHookCommand(settings, `${self} hook claude`, 'claude') as ClaudeSettings;
          changed.push('hook command');
        }
        // Older Claude Code may not know the newer events: add only the ones its version has.
        const events = claudeEventsFor(claudeVersion());
        const missing = missingClaudeHooks(settings, events);
        console.log(dim('  Claude Code 2.1.139+ already reports its sessions to Dev Inbox without hooks. Hooks make it instant and add detail.'));
        if (missing.length === 0) console.log('  ✓ Claude Code hooks already installed.');
        else if (
          await p.yes(
            missing.length < events.length
              ? `Add the ${missing.length} new hook events (${missing.join(', ')})?`
              : 'Add Dev Inbox hooks to Claude Code? (instant "waiting for you"; the hook prints nothing)',
            true,
          )
        ) {
          const r = addClaudeHooks(settings, `${self} hook claude`, events);
          settings = r.settings;
          changed.push(`hooks: ${r.added.join(', ')}`);
        }
        if (!settings.statusLine && (await p.yes('Show the inbox line in the Claude Code status line?', false))) {
          settings = addStatusLine(settings, `${self} status`).settings;
          changed.push('statusLine');
        }
        if (changed.length) {
          mkdirSync(join(home, '.claude'), { recursive: true });
          const bak = backup(claudeSettingsPath);
          writeFileSync(claudeSettingsPath, `${JSON.stringify(settings, null, 2)}\n`);
          console.log(`  ✓ Updated ~/.claude/settings.json (${changed.join('; ')})${bak ? dim(`  backup: ${bak.replace(home, '~')}`) : ''}`);
        }
      }
      if (await p.yes('Let Claude Code ask Dev Inbox what needs you (MCP server)?', false)) notes.push(`Run: claude mcp add --scope user dev-inbox -- ${self} mcp`);
    } else console.log(dim('  Claude Code not found. Skipped.'));

    if (existsSync(join(home, '.codex'))) {
      // Codex hooks report working, waiting for approval and done. The older `notify` only reports "turn done".
      const hooksPath = join(home, '.codex', 'hooks.json');
      const current = readJsonFile<HookSettings>(hooksPath);
      if (existsSync(hooksPath) && !current) console.log('  ~/.codex/hooks.json is not valid JSON. Skipped.');
      else {
        let codexHooks: HookSettings = current ?? {};
        const staleCodex = ourHookCommands(codexHooks, 'codex').filter((c) => c !== `${self} hook codex`);
        if (staleCodex.length && (await p.yes(`Point the Codex hooks to this install (${self})?`, true))) {
          codexHooks = updateHookCommand(codexHooks, `${self} hook codex`, 'codex');
          const bak = backup(hooksPath);
          writeFileSync(hooksPath, `${JSON.stringify(codexHooks, null, 2)}\n`);
          console.log(`  ✓ Updated the hook command in ~/.codex/hooks.json${bak ? dim(`  backup: ${bak.replace(home, '~')}`) : ''}`);
        }
        const missing = missingCodexHooks(codexHooks);
        if (missing.length === 0) console.log('  ✓ Codex hooks already installed.');
        else if (await p.yes('Add Dev Inbox hooks to Codex? (working, waiting for approval, done; in ~/.codex/hooks.json)', true)) {
          const r = addCodexHooks(codexHooks, `${self} hook codex`);
          const bak = backup(hooksPath);
          writeFileSync(hooksPath, `${JSON.stringify(r.settings, null, 2)}\n`);
          console.log(`  ✓ Updated ~/.codex/hooks.json (${r.added.join(', ')})${bak ? dim(`  backup: ${bak.replace(home, '~')}`) : ''}`);
          notes.push('In Codex, open /hooks once and trust the Dev Inbox hooks. Codex runs new hooks only after you trust them.');
          const toml = existsSync(join(home, '.codex', 'config.toml')) ? readFileSync(join(home, '.codex', 'config.toml'), 'utf8') : '';
          if (hasCodexNotify(toml)) notes.push('Codex also has the older Dev Inbox notify line in ~/.codex/config.toml. The hooks replace it: you can remove that line.');
        }
      }
    } else console.log(dim('  Codex not found. Skipped.'));

    // 6. Alerts
    console.log(`\n${bold(`6/${STEPS} Alerts`)}`);
    const alerts: AlertsConfig = { ...existing?.alerts };
    alerts.desktop = await p.yes('Desktop alerts when something needs you now?', existing?.notifications !== false && alerts.desktop !== false);
    // Older configs may still hold phone push settings: they are no longer used.
    delete (alerts as Record<string, unknown>).ntfy;
    delete (alerts as Record<string, unknown>).quietHours;
    if (alerts.desktop !== false) {
      const had = alerts.brief?.morning || alerts.brief?.evening;
      if (await p.yes('Daily brief: what waits in the morning, what got done in the evening?', Boolean(had))) {
        const time = (v: string, fallback: string) => (/^\d{1,2}:\d{2}$/.test(v.trim()) ? v.trim() : v.trim() === '-' ? undefined : fallback);
        const morning = time(await p.ask('Morning brief at (HH:MM, - for none)', alerts.brief?.morning ?? '09:00'), '09:00');
        const evening = time(await p.ask('End-of-day summary at (HH:MM, - for none)', alerts.brief?.evening ?? '17:30'), '17:30');
        alerts.brief = { ...alerts.brief, morning, evening };
        console.log(`  ${dim('Sent by the background service (next question). Read them any time: dev-inbox brief, dev-inbox standup.')}`);
      } else alerts.brief = undefined;
    }
    const teams = await teamsAlertStep(p, Boolean(alerts.teams?.webhook), secrets, (t) => console.log(t), dim);
    if (teams === 'off') alerts.teams = { ...alerts.teams, enabled: false };
    else if (teams && teams !== 'keep') alerts.teams = { webhook: teams.webhook };
    extra.alerts = alerts;

    // 7. Post-deploy health
    console.log(`\n${bold(`7/${STEPS} Health checks after a deploy`)}`);
    const health = await healthStep(p, existing?.health, secrets, (s) => console.log(s), dim, { defaults: { victorialogs: defaults.victorialogs } });
    extra.health = health;
    testHealth = !!health && (await p.yes('Test the health probes now (dev-inbox health test)?', true));

    const serviceFile = process.platform === 'darwin' ? launchdPath() : process.platform === 'linux' ? systemdPath() : undefined;
    if (serviceFile) {
      installService = await p.yes(
        existsSync(serviceFile)
          ? 'Dev Inbox runs in the background already. Update its service file?'
          : 'Keep Dev Inbox running in the background, so alerts come while the inbox is closed?',
        // With no real sources the inbox shows demo data: no background service by default.
        !existsSync(serviceFile) && (sources.size > 0 || !!existing?.sources) && Boolean(alerts.desktop !== false || alerts.brief || extra.health),
      );
    }
  } finally {
    rl.close();
  }

  // Write config and secrets.
  mkdirSync(devInboxHome(), { recursive: true, mode: 0o700 });
  if (sources.size > 0 || Object.keys(extra).length) {
    // Without sources the file keeps only settings, and the inbox shows SYNTHETIC demo sources.
    const config = { pollSeconds: 120, ...existing, ...extra, ...(sources.size ? { sources: [...sources.values()] } : {}) };
    if (existsSync(configPath())) backup(configPath());
    writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`);
    console.log(`\n✓ Saved ${configPath().replace(homedir(), '~')}${sources.size ? ` (${[...sources.keys()].join(', ')})` : ''}`);
  }
  if (Object.keys(secrets).length) writeSecrets(secrets);
  if (sources.size === 0) console.log('No sources chosen. ViperTerm\'s Inbox stays empty (demo only when you ask for it in the Guide); `dev-inbox` in a terminal shows SYNTHETIC demo data. Local agents and your tasks still work.');
  if (installService) installBackgroundService();
  if (extra.health && sources.size === 0 && !existing?.sources) notes.push('Health checks start after a deploy of your change: add GitLab (and Argo CD) so Dev Inbox sees deploys. Until then the demo data is used.');
  for (const n of notes) console.log(`• ${n}`);
  if (testHealth && (sources.size || existing?.sources)) {
    console.log(`\n${bold('Testing the health probes…')}`);
    const { loadSecrets } = await import('../secrets.js');
    loadSecrets();
    const { healthCommand } = await import('./health.js');
    const { loadConfig } = await import('../config.js');
    if ((await healthCommand(await loadConfig(), ['test'], new Date())) !== 0) console.log('Some probes failed. Fix the config, then: dev-inbox health test');
  }
  for (const id of signIn) {
    console.log(`\n${bold(`Sign in: ${id}`)}`);
    const { loginCommand } = await import('./login.js');
    if ((await loginCommand([id])) !== 0) console.log(`Try again later: dev-inbox login ${id}`);
  }

  console.log(`\n${bold('Checking…')}`);
  const checks = await runDoctor({ offline: args.includes('--no-check') });
  console.log(formatDoctor(checks, stdout.isTTY));

  console.log(`\n${bold('How to use')}
  dev-inbox                  open the inbox (j/k move, Enter open, x done, s snooze, f focus, ? help)
  dev-inbox run -- npm test  run a long command; the inbox tells you when it fails
  dev-inbox status           one line for tmux or a prompt
  dev-inbox doctor           check what works and what is off
  dev-inbox demo             a 1-minute preview with fake agents`);
  return 0;
}

function claudeVersion(): string | undefined {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

/** Writes the launchd agent (macOS) or systemd user unit (Linux) for `dev-inbox daemon` and starts it. */
function installBackgroundService(): void {
  const argv = splitCmd(selfCommand());
  const env = process.env.DEV_INBOX_HOME ? { DEV_INBOX_HOME: process.env.DEV_INBOX_HOME } : undefined;
  const file = process.platform === 'darwin' ? launchdPath() : systemdPath();
  const body = process.platform === 'darwin' ? launchdPlist(argv, { logPath: join(devInboxHome(), 'daemon.log'), env }) : systemdUnit(argv, { env });
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) backup(file);
  writeFileSync(file, body);
  const steps = startCommands();
  steps.forEach((cmd, i) => {
    try {
      execFileSync(cmd[0]!, cmd.slice(1), { stdio: 'ignore', timeout: 10_000 });
    } catch {
      // `launchctl bootout` fails when the agent was not loaded yet: that is fine. Only the last step counts.
      if (i === steps.length - 1) console.log(`  Could not start it. Run: ${cmd.join(' ')}`);
    }
  });
  console.log(`✓ Background service: ${file.replace(homedir(), '~')} (log: ${join(devInboxHome(), 'daemon.log').replace(homedir(), '~')})`);
}
