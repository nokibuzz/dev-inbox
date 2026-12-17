import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { stdin, stdout } from 'node:process';
import { Writable } from 'node:stream';
import { emitKeypressEvents } from 'node:readline';
import { createInterface, type Interface } from 'node:readline/promises';
import { configPath, devInboxHome, missingEnv, type AppConfig } from '../config.js';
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
import { parseJiraUrl } from '../sources/jiraRest.js';
import { launchdPath, launchdPlist, startCommands, systemdPath, systemdUnit } from '../local/service.js';

/**
 * `dev-inbox wizard` (alias `init`): a menu of the setup's parts (code hosting, Jira, deploys, calendar and chats,
 * agents, alerts, Teams, health, background), each with its state. Pick one, set it up, and it is saved at once;
 * nothing else is asked. `dev-inbox wizard jira` opens one part directly; `--all` runs every part in order.
 * Tokens are typed hidden and go to ~/.dev-inbox/secrets.env (mode 0600); the rest to ~/.dev-inbox/config.json.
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
  // You picked this part to change it: Enter sets it up again.
  const choice = existingChoice(await p.ask(`  Reconfigure, keep or turn off? ${dim('r / k / o')}`, 'r'));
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

/** What the wizard works on: the config as it will be saved, typed secrets, and what to do at the end. */
interface Ctx {
  p: Prompt;
  /** The saved config (updated after every section). */
  existing?: Partial<AppConfig>;
  sources: Map<string, SourceConfig>;
  secrets: Record<string, string>;
  notes: string[];
  defaults: InboxDefaults;
  signIn: string[];
  /** Settings beside sources (alerts, health checks). */
  extra: Partial<AppConfig>;
  testHealth: boolean;
}

type SectionState = 'ok' | 'off' | 'none' | 'warn';
interface Section {
  key: string;
  title: string;
  status(c: Ctx): { state: SectionState; text: string };
  run(c: Ctx): Promise<void>;
}

const sourcesOf = (c: Ctx, test: (s: SourceConfig) => boolean) => [...c.sources.values()].filter(test);
const labelOfSource = (s: SourceConfig) => String((s.options as { label?: string } | undefined)?.label ?? s.id);
const hostOf = (u: string | undefined) => {
  try {
    return u ? new URL(u).host : '';
  } catch {
    return '';
  }
};

/** ✓ when every listed source is on and has its secrets, ✗ when one lacks a secret, – when all are off. */
function sourcesStatus(list: SourceConfig[], text: (on: SourceConfig[]) => string): { state: SectionState; text: string } {
  if (!list.length) return { state: 'none', text: 'not set up' };
  const on = list.filter((s) => s.enabled !== false);
  if (!on.length) return { state: 'off', text: 'turned off' };
  const missing = on.flatMap((s) => missingEnv(s));
  return missing.length ? { state: 'warn', text: `${text(on)} · ${missing[0]} missing` } : { state: 'ok', text: text(on) };
}

const SECTIONS: Section[] = [
  {
    key: 'code',
    title: 'Code hosting (GitLab, GitHub)',
    status: (c) => sourcesStatus(sourcesOf(c, (s) => s.id === 'gitlab' || s.id === 'github'), (on) => on.map((s) => (s.id === 'gitlab' ? `GitLab ${hostOf((s.server as { baseUrl?: string; url?: string }).baseUrl ?? (s.server as { url?: string }).url)}` : 'GitHub')).join(', ')),
    run: codeStep,
  },
  {
    key: 'jira',
    title: 'Jira boards and dashboards',
    status: (c) =>
      sourcesStatus(sourcesOf(c, (s) => s.type === 'jira-rest' || s.type === 'jira'), (on) =>
        on.map((s) => {
          const o = (s.options ?? {}) as { label?: string; boards?: Array<{ name?: string; id?: number; url?: string }> };
          const names = (o.boards ?? []).map((b) => b.name ?? (b.url ? parseJiraUrl(b.url).view?.kind : `board ${b.id}`)).filter(Boolean);
          return `${o.label ?? 'Jira'}${names.length ? `: ${names.join(', ')}` : ''}`;
        }).join(' · '),
      ),
    run: jiraStep,
  },
  {
    key: 'deploys',
    title: 'Deploys (Argo CD)',
    status: (c) => sourcesStatus(sourcesOf(c, (s) => s.type === 'argocd'), (on) => on.map(labelOfSource).join(', ')),
    run: deploysStep,
  },
  {
    key: 'calendar',
    title: 'Calendar, Teams chats, Outlook',
    status: (c) => sourcesStatus(sourcesOf(c, (s) => ['calendar-ics', 'calendar', 'microsoft'].includes(s.id)), (on) => on.map((s) => ({ 'calendar-ics': `calendar ${labelOfSource(s) === 'calendar-ics' ? 'link' : labelOfSource(s)}`, calendar: 'Google Calendar', microsoft: 'Teams and Outlook' })[s.id] ?? s.id).join(', ')),
    run: calendarStep,
  },
  {
    key: 'agents',
    title: 'Local agents (Claude Code, Codex hooks)',
    status: () => {
      const home = homedir();
      const claude = readJsonFile<ClaudeSettings>(join(home, '.claude', 'settings.json'));
      const codex = readJsonFile<HookSettings>(join(home, '.codex', 'hooks.json'));
      const parts = [
        existsSync(join(home, '.claude')) ? `Claude Code ${claude && ourHookCommands(claude, 'claude').length ? '✓' : 'no hooks'}` : '',
        existsSync(join(home, '.codex')) ? `Codex ${codex && ourHookCommands(codex, 'codex').length ? '✓' : 'no hooks'}` : '',
      ].filter(Boolean);
      if (!parts.length) return { state: 'none', text: 'no agent found' };
      return { state: parts.every((x) => x.endsWith('✓')) ? 'ok' : 'none', text: parts.join(' · ') };
    },
    run: agentsStep,
  },
  {
    key: 'alerts',
    title: 'Desktop alerts and daily brief',
    status: (c) => {
      const a = c.extra.alerts ?? c.existing?.alerts;
      const on = c.existing?.notifications !== false && a?.desktop !== false;
      if (!on) return { state: 'off', text: 'desktop alerts off' };
      const brief = [a?.brief?.morning, a?.brief?.evening].filter(Boolean).join(' and ');
      return { state: 'ok', text: `desktop alerts on${brief ? ` · brief at ${brief}` : ''}` };
    },
    run: alertsStep,
  },
  {
    key: 'teams',
    title: 'Alerts to your private Teams chat',
    status: (c) => {
      const t = (c.extra.alerts ?? c.existing?.alerts)?.teams;
      if (!t?.webhook) return { state: 'none', text: 'not set up' };
      if (t.enabled === false) return { state: 'off', text: 'turned off' };
      return missingEnv(t.webhook).length && !c.secrets.TEAMS_WEBHOOK_URL ? { state: 'warn', text: 'TEAMS_WEBHOOK_URL missing' } : { state: 'ok', text: 'chat with Flow bot' };
    },
    run: teamsStep,
  },
  {
    key: 'health',
    title: 'Health checks after a deploy',
    status: (c) => {
      const h = c.extra.health ?? c.existing?.health;
      return h?.services?.length ? { state: 'ok', text: `${h.services.length} service${h.services.length === 1 ? '' : 's'}: ${h.services.map((x) => x.name).slice(0, 3).join(', ')}` } : { state: 'none', text: 'not set up' };
    },
    run: healthSection,
  },
  {
    key: 'service',
    title: 'Run in the background',
    status: () => {
      const f = process.platform === 'darwin' ? launchdPath() : process.platform === 'linux' ? systemdPath() : undefined;
      if (!f) return { state: 'none', text: 'not on this system' };
      return existsSync(f) ? { state: 'ok', text: 'installed' } : { state: 'none', text: 'not installed: alerts come only while the inbox is open' };
    },
    run: serviceStep,
  },
];

/** Section keys for `dev-inbox wizard <key>`; a few friendlier names too. */
const ALIASES: Record<string, string> = { gitlab: 'code', github: 'code', argo: 'deploys', argocd: 'deploys', microsoft: 'calendar', outlook: 'calendar', ics: 'calendar', hooks: 'agents', claude: 'agents', codex: 'agents', brief: 'alerts', chat: 'teams', background: 'service', daemon: 'service' };
export const sectionKey = (arg: string | undefined) => (arg ? (SECTIONS.find((x) => x.key === (ALIASES[arg.toLowerCase()] ?? arg.toLowerCase()))?.key) : undefined);
export const SECTION_KEYS = SECTIONS.map((x) => x.key);

const ICON: Record<SectionState, string> = { ok: '✓', off: '–', none: '·', warn: '✗' };
const paint = (state: SectionState, s: string) => (!stdout.isTTY ? s : state === 'ok' ? `\x1b[32m${s}\x1b[0m` : state === 'warn' ? `\x1b[31m${s}\x1b[0m` : `\x1b[2m${s}\x1b[0m`);

/** The menu lines: one per section, its state and what it holds. */
export function menuLines(rows: Array<{ title: string; state: SectionState; text: string }>, sel: number, width = 100): string[] {
  const titleWidth = Math.max(...rows.map((r) => r.title.length)) + 2;
  return rows.map((r, i) => {
    const line = `${i === sel ? '›' : ' '} ${i + 1}. ${ICON[r.state]} ${r.title.padEnd(titleWidth)}${r.text}`;
    const cut = line.length > width - 1 ? `${line.slice(0, width - 2)}…` : line;
    return i === sel && stdout.isTTY ? `\x1b[7m${cut}\x1b[0m` : paint(r.state, cut);
  });
}

/**
 * The menu: ↑/↓ (or j/k) and Enter, or a number. Returns a section index, or undefined for "done".
 * Raw keys while it shows; the line editor is closed meanwhile, so nothing typed leaks into a prompt.
 */
async function pickSection(c: Ctx, start: number): Promise<number | undefined> {
  const rows = () => SECTIONS.map((x) => ({ title: x.title, ...x.status(c) }));
  let sel = start;
  let drawn = 0;
  const width = (stdout.columns ?? 100) - 1;
  const draw = () => {
    if (drawn) stdout.write(`\x1b[${drawn}A\x1b[J`);
    const lines = [...menuLines(rows(), sel, width), dim('  ↑/↓ choose · Enter set up · 1–9 jump · q done')];
    stdout.write(`${lines.join('\n')}\n`);
    drawn = lines.length;
  };
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  draw();
  try {
    return await new Promise<number | undefined>((resolve) => {
      const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
        const done = (v: number | undefined) => {
          stdin.off('keypress', onKey);
          resolve(v);
        };
        if (key.ctrl && key.name === 'c') return done(undefined);
        if (key.name === 'up' || str === 'k') sel = (sel + SECTIONS.length - 1) % SECTIONS.length;
        else if (key.name === 'down' || str === 'j' || key.name === 'tab') sel = (sel + 1) % SECTIONS.length;
        else if (key.name === 'return') return done(sel);
        else if (str && /^[1-9]$/.test(str) && Number(str) <= SECTIONS.length) return done(Number(str) - 1);
        else if (key.name === 'escape' || str === 'q' || str === 's') return done(undefined);
        else return;
        draw();
      };
      stdin.on('keypress', onKey);
    });
  } finally {
    stdin.setRawMode(false);
  }
}

/** A fresh line editor for one section, closed after it (the menu reads raw keys in between). */
async function inSection(c: Ctx, out: MutableOutput, run: () => Promise<void>): Promise<void> {
  const rl = createInterface({ input: stdin, output: out, terminal: true });
  c.p = new Prompt(rl, out);
  try {
    await run();
  } finally {
    rl.close();
  }
}

let backedUp = false;
/** Saves config.json and secrets.env now: each section counts on its own, quitting later loses nothing. */
function save(c: Ctx): void {
  mkdirSync(devInboxHome(), { recursive: true, mode: 0o700 });
  if (c.sources.size > 0 || Object.keys(c.extra).length) {
    const config = { pollSeconds: 120, ...c.existing, ...c.extra, ...(c.sources.size ? { sources: [...c.sources.values()] } : {}) };
    if (existsSync(configPath()) && !backedUp) {
      backup(configPath());
      backedUp = true;
    }
    writeFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`);
    c.existing = config;
  }
  if (Object.keys(c.secrets).length) writeSecrets(c.secrets);
}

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
  // Secrets of an earlier run (tokens), so tests and fallbacks use the real values.
  (await import('../secrets.js')).loadSecrets();
  const existing = readJsonFile<Partial<AppConfig>>(configPath());
  // Team defaults (hosts, boards, groups) from a ViperTerm profile. Never tokens.
  const profileFile = args[args.indexOf('--profile') + 1];
  let defaults: InboxDefaults = {};
  if (args.includes('--profile') && profileFile) {
    const d = readInboxDefaults(profileFile);
    if ('error' in d) {
      console.error(d.error);
      return 2;
    }
    defaults = d;
  }
  const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--profile');
  const only = positional[0];
  if (only && !sectionKey(only)) {
    console.error(`Unknown part "${only}". One of: ${SECTION_KEYS.join(', ')}`);
    return 2;
  }
  const c: Ctx = { p: undefined as unknown as Prompt, existing, sources: new Map((existing?.sources ?? []).map((s) => [s.id, s])), secrets: {}, notes: [], defaults, signIn: [], extra: {}, testHealth: false };
  backedUp = false;

  console.log(`\n${bold('Dev Inbox setup')}`);
  console.log(dim(`Writes ${configPath().replace(homedir(), '~')} and secrets.env (mode 600). Every source is read-only.`));
  if (defaults.profile || defaults.jira || defaults.gitlab || defaults.microsoft || defaults.argocd || defaults.victorialogs)
    console.log(
      dim(
        `Team defaults from ${defaults.profile ? `profile "${defaults.profile}"` : 'the profile'}: ${
          [defaults.gitlab && 'GitLab', defaults.jiras?.length && `Jira${defaults.jiras.length > 1 ? ` (${defaults.jiras.length})` : ''}`, defaults.argocd?.length && `Argo CD (${defaults.argocd.length})`, defaults.microsoft && 'Microsoft 365', defaults.victorialogs && 'VictoriaLogs'].filter(Boolean).join(', ') ||
          'none for Dev Inbox'
        }. Press Enter to accept a default.`,
      ),
    );

  let ran = 0;
  const runOne = async (i: number) => {
    const sec = SECTIONS[i]!;
    ran++;
    console.log(`\n${bold(sec.title)}`);
    await inSection(c, out, () => sec.run(c));
    save(c);
    const st = sec.status(c);
    console.log(paint(st.state, `${ICON[st.state]} ${sec.title}: ${st.text}`));
  };

  if (only) await runOne(SECTIONS.findIndex((x) => x.key === sectionKey(only)));
  else if (args.includes('--all')) for (let i = 0; i < SECTIONS.length; i++) await runOne(i);
  else {
    console.log(existing ? 'Pick what to change. Each part is saved as soon as it is done.\n' : 'Pick what to set up, in any order. Each part is saved as soon as it is done.\n');
    let at = Math.max(0, SECTIONS.findIndex((x) => x.status(c).state !== 'ok'));
    for (;;) {
      const i = await pickSection(c, at);
      if (i === undefined) break;
      await runOne(i);
      at = i;
      console.log('');
    }
  }

  if (ran) await finish(c, args);
  return 0;
}

/** After the menu: sign-ins, a health test if asked, notes and a doctor check. */
async function finish(c: Ctx, args: string[]): Promise<void> {
  if (c.sources.size === 0 && !c.existing?.sources) console.log('\nNo sources set up yet. ViperTerm\'s Inbox stays empty (demo only when you ask for it in the Guide); `dev-inbox` in a terminal shows SYNTHETIC demo data. Local agents and your tasks still work.');
  if (c.extra.health && c.sources.size === 0 && !c.existing?.sources) c.notes.push('Health checks start after a deploy of your change: add GitLab (and Argo CD) so Dev Inbox sees deploys. Until then the demo data is used.');
  for (const n of c.notes) console.log(`• ${n}`);
  if (c.testHealth && c.existing?.sources) {
    console.log(`\n${bold('Testing the health probes…')}`);
    const { loadSecrets } = await import('../secrets.js');
    loadSecrets();
    const { healthCommand } = await import('./health.js');
    const { loadConfig } = await import('../config.js');
    if ((await healthCommand(await loadConfig(), ['test'], new Date())) !== 0) console.log('Some probes failed. Fix the config, then: dev-inbox health test');
  }
  for (const id of c.signIn) {
    console.log(`\n${bold(`Sign in: ${id}`)}`);
    const { loginCommand } = await import('./login.js');
    if ((await loginCommand([id])) !== 0) console.log(`Try again later: dev-inbox login ${id}`);
  }
  if (!c.existing) return;
  console.log(`\n${bold('Checking…')}`);
  const checks = await runDoctor({ offline: args.includes('--no-check') });
  console.log(formatDoctor(checks, stdout.isTTY, { brief: true }));
  console.log(`\n${bold('How to use')}
  dev-inbox                  open the inbox (j/k move, Enter open, x done, s snooze, f focus, ? help)
  dev-inbox wizard           change one part of the setup (dev-inbox wizard jira: only Jira)
  dev-inbox doctor           check what works and what is off`);
}

async function codeStep(c: Ctx): Promise<void> {
  const { p, sources, secrets, notes, defaults } = c;
  const glState = await existingStep(p, sources, 'gitlab', 'GitLab');
  const ghState = await existingStep(p, sources, 'github', 'GitHub');
  const offer = [glState === 'new' ? 'GitLab' : '', ghState === 'new' ? 'GitHub (experimental)' : ''].filter(Boolean);
  const picked = offer.length ? (await p.choose('Which do you use?', offer, defaults.gitlab ? [0] : [])).map((i) => offer[i]) : [];
  const code = [glState === 'reconfigure' || picked.includes('GitLab') ? 0 : -1, ghState === 'reconfigure' || picked.includes('GitHub (experimental)') ? 1 : -1];
  // An MCP-based GitLab source from an earlier version: offer the REST one (no MCP server needed).
  if (glState === 'keep' && sources.get('gitlab')?.type === 'gitlab' && (await p.yes('  Switch GitLab to direct REST (recommended: no MCP server, review state from approvals)?', true))) code[0] = 0;
  if (code.includes(0)) {
    const s = await gitlabRestStep(p, defaults.gitlab, sources.get('gitlab'), secrets, (t) => console.log(t), dim);
    if (s) sources.set('gitlab', s);
    if (s?.enabled === false) console.log(dim('  GitLab saved, turned off. On again: dev-inbox wizard code, or dev-inbox source gitlab on'));
  }
  if (code.includes(1)) {
    console.log(dim('  Create a fine-grained token: https://github.com/settings/personal-access-tokens  access: notifications, pull requests (read)'));
    const token = await p.secret('GitHub token');
    if (token) secrets.GITHUB_TOKEN = token;
    sources.set('github', githubSource());
    await tokenLater(p, sources, 'github', 'GitHub', Boolean(token), 'GITHUB_TOKEN');
    notes.push('GitHub support is experimental: it reads notifications only and is not tested against the real server yet.');
  }
}

async function jiraStep(c: Ctx): Promise<void> {
  const { p, sources, secrets, defaults } = c;
  const jiraState = await existingStep(p, sources, 'jira', 'Jira');
  // Rovo MCP needs an admin setting for API tokens and often fails with 401 or missing tools: offer REST.
  const rovo = jiraState === 'keep' && sources.get('jira')?.type === 'jira';
  const toRest = rovo && (await p.yes('  Switch to Jira REST (personal API token, no Rovo MCP)? The old source stays until the test passes.', true));
  if (toRest || jiraState === 'reconfigure' || (jiraState === 'new' && (await p.yes('Do you use Jira (Atlassian cloud)?', true)))) {
    const old = sources.get('jira');
    const s = await jiraRestStep(p, defaults.jira, old, secrets, (t) => console.log(t), dim);
    if (s && (s.enabled !== false || !toRest)) sources.set('jira', s);
    else if (toRest) console.log(dim('  Kept the old Jira source. Try again: dev-inbox wizard jira'));
    if (s?.enabled === false && !toRest) console.log(dim('  Jira saved, turned off. On again: dev-inbox wizard jira, or dev-inbox source jira on'));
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
}

async function deploysStep(c: Ctx): Promise<void> {
  const { p, sources, secrets, defaults } = c;
  const argos = [...sources.values()].filter((s) => s.type === 'argocd');
  let argoState: ExistingChoice = 'new';
  if (argos.length) {
    console.log(`  Argo CD is set up: ${argos.map(labelOfSource).join(', ')}.`);
    argoState = existingChoice(await p.ask(`  Reconfigure, keep or turn off? ${dim('r / k / o')}`, 'r'));
    if (argoState === 'off') for (const s of argos) sources.set(s.id, { ...s, enabled: false });
  }
  if (argoState === 'reconfigure' || (argoState === 'new' && (await p.yes('Do you deploy with Argo CD?', Boolean(defaults.argocd?.length))))) {
    for (const s of argos) sources.delete(s.id);
    for (const s of await argocdStep(p, defaults.argocd, argos, secrets, (t) => console.log(t), dim)) sources.set(s.id, s);
  }
}

async function calendarStep(c: Ctx): Promise<void> {
  const { p, sources, secrets, notes, defaults, signIn } = c;
  console.log(dim('  Meetings become cards ("Starts in 10 min") and alerts. Pick one or more:'));
  const icsState = await existingStep(p, sources, 'calendar-ics', 'Calendar link (ICS)');
  const gcState = await existingStep(p, sources, 'calendar', 'Google Calendar');
  const msState = await existingStep(p, sources, 'microsoft', 'Teams and Outlook');
  const calOffer = [
    icsState === 'new' ? 'Outlook / Teams calendar from its ICS link (no admin, no sign-in; Google and Apple links work too)' : '',
    gcState === 'new' ? 'Google Calendar (OAuth sign-in)' : '',
    msState === 'new' ? 'Teams group chats, Outlook mail and meetings (Microsoft 365 sign-in; needs an app registration by your admin)' : '',
  ];
  const calList = calOffer.filter(Boolean);
  const calPicked = calList.length ? (await p.choose('Which do you use?', calList, defaults.microsoft?.clientId ? [calList.indexOf(calOffer[2]!)].filter((i) => i >= 0) : [])).map((i) => calList[i]) : [];
  if (icsState === 'reconfigure' || calPicked.includes(calOffer[0])) {
    const r = await icsStep(p, icsState === 'reconfigure', secrets, (t) => console.log(t), dim);
    if (r && r !== 'keep') sources.set('calendar-ics', r);
  }
  const oauthOn = featureOn('oauth', c.existing?.features);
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
}

async function agentsStep(c: Ctx): Promise<void> {
  const { p, notes } = c;
  const self = selfCommand();
  const home = homedir();
  const claudeSettingsPath = join(home, '.claude', 'settings.json');
  if (existsSync(join(home, '.claude'))) {
    let settings = readJsonFile<ClaudeSettings>(claudeSettingsPath) ?? {};
    if (existsSync(claudeSettingsPath) && !readJsonFile(claudeSettingsPath)) console.log('  ~/.claude/settings.json is not valid JSON. Skipped. Use: dev-inbox setup claude');
    else {
      const changed: string[] = [];
      const stale = ourHookCommands(settings, 'claude').filter((x) => x !== `${self} hook claude`);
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
      const staleCodex = ourHookCommands(codexHooks, 'codex').filter((x) => x !== `${self} hook codex`);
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
}

async function alertsStep(c: Ctx): Promise<void> {
  const { p } = c;
  const alerts: AlertsConfig = { ...c.existing?.alerts, ...c.extra.alerts };
  alerts.desktop = await p.yes('Desktop alerts when something needs you now?', c.existing?.notifications !== false && alerts.desktop !== false);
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
      console.log(`  ${dim('Sent by the background service ("Run in the background"). Read them any time: dev-inbox brief, dev-inbox standup.')}`);
    } else alerts.brief = undefined;
  }
  c.extra.alerts = alerts;
}

async function teamsStep(c: Ctx): Promise<void> {
  const alerts: AlertsConfig = { ...c.existing?.alerts, ...c.extra.alerts };
  const teams = await teamsAlertStep(c.p, Boolean(alerts.teams?.webhook), c.secrets, (t) => console.log(t), dim);
  if (teams === 'off') alerts.teams = { ...alerts.teams, enabled: false };
  else if (teams && teams !== 'keep') alerts.teams = { webhook: teams.webhook };
  c.extra.alerts = alerts;
}

async function healthSection(c: Ctx): Promise<void> {
  const health = await healthStep(c.p, c.extra.health ?? c.existing?.health, c.secrets, (s) => console.log(s), dim, { defaults: { victorialogs: c.defaults.victorialogs } });
  c.extra.health = health;
  c.testHealth = !!health && (await c.p.yes('Test the health probes after saving (dev-inbox health test)?', true));
}

async function serviceStep(c: Ctx): Promise<void> {
  const serviceFile = process.platform === 'darwin' ? launchdPath() : process.platform === 'linux' ? systemdPath() : undefined;
  if (!serviceFile) return void console.log(dim('  Not available on this system.'));
  const alerts = c.extra.alerts ?? c.existing?.alerts;
  const install = await c.p.yes(
    existsSync(serviceFile) ? 'Dev Inbox runs in the background already. Update its service file?' : 'Keep Dev Inbox running in the background, so alerts come while the inbox is closed?',
    // With no real sources the inbox shows demo data: no background service by default.
    !existsSync(serviceFile) && c.sources.size > 0 && Boolean(alerts?.desktop !== false || alerts?.brief || c.extra.health),
  );
  if (install) installBackgroundService();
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
