import type { ServerConfig } from './mcp/connect.js';
import type { HealthConfig } from './health/monitor.js';
import type { AiConfig } from './ai/claude.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CustomAction } from './actions.js';
import type { AlertsConfig } from './alerts.js';
import type { Automation } from './automations.js';
import type { ThemeConfig } from './ui/theme.js';
import { featureEnv, featureOn, type FeatureFlags } from './features.js';
import { hasTokens } from './mcp/oauth.js';
import type { Identity } from './core/people.js';
import type { DeclarativeCall } from './sources/declarative.js';
import type { SourceConfig } from './sources/types.js';

export interface AppConfig {
  pollSeconds: number;
  /** True while any source is synthetic; the UI labels the data. */
  synthetic: boolean;
  /** No config with sources yet and no demo asked for: nothing to poll, only local agents and tasks. */
  unconfigured?: boolean;
  sources: SourceConfig[];
  rules?: { blockingHours?: number; meetingSoonMinutes?: number; deployStuckMinutes?: number };
  /** Name the same person across tools, e.g. { "name": "Marko P", "aliases": ["marko.p", "mpetrovic"] }. */
  people?: Identity[];
  /** SQLite state file. Default: ~/.dev-inbox/state.db, or state-synthetic.db for synthetic data. */
  statePath?: string;
  /** Desktop notification when a card enters "needs you now". Default true. */
  notifications?: boolean;
  /** Desktop alerts: on or off, which buckets alert, daily briefs. See src/alerts.ts. */
  alerts?: AlertsConfig;
  /** Post-deploy health checks: watch Grafana and Sentry after my deploys. See src/health/monitor.ts. */
  health?: HealthConfig;
  /** Models for the "ai" feature (off by default). See src/ai/claude.ts. */
  ai?: AiConfig;
  /** Your commands to run when a card appears; see src/automations.ts. Opt-in. */
  automations?: Automation[];
  /** Length of a focus block in minutes. Default 50. */
  focusMinutes?: number;
  /** Sources left out at load time, with the reason (e.g. a missing token). The feature is off, not broken. */
  disabled?: { id: string; reason: string }[];
  /** The config file that was loaded, if any. */
  path?: string;
  /** Feature flags, e.g. { "oauth": false }. See src/features.ts. */
  features?: FeatureFlags;
  /** "default", "ocean", "solarized", "dracula", "mono", or { "base": "ocean", "now": "#ff5555" }. */
  theme?: ThemeConfig;
  /** Rebind keys: { "n": "move-down", "j": null, "G": "action:Grafana" }. See src/ui/keys.ts. */
  keys?: Record<string, string | null>;
  /** Your commands in the command palette (`:`). See src/actions.ts. */
  actions?: CustomAction[];
}

/**
 * Google Calendar MCP `list_events` (https://calendarmcp.googleapis.com/mcp/v1) through the declarative adapter:
 * the whole calendar source is config. Times are local and without offset, as the tool expects.
 */
export const GOOGLE_CALENDAR_CALLS: DeclarativeCall[] = [
  {
    tool: 'list_events',
    args: { calendarId: 'primary', startTime: '{todayStartLocal}', endTime: '{todayEndLocal}', orderBy: 'startTime', pageSize: 50 },
    items: 'events',
    kind: 'meeting',
    map: {
      id: '{id}',
      title: '{summary}',
      url: '{htmlLink}',
      createdAt: '{start.dateTime}',
      status: '{status}',
      meeting: { start: '{start.dateTime}', end: '{end.dateTime}', attendees: '{attendees[].email}', agenda: '{description}' },
    },
    skipStatus: ['cancelled'],
    // All-day events (holidays, out of office) have start.date and no time: not a meeting to prepare for.
    skipWithout: 'start.dateTime',
  },
];

function syntheticServer(kind: 'gitlab' | 'jira' | 'calendar' | 'argocd' | 'grafana' | 'sentry') {
  // Works from src/ (tsx: .ts + tsx loader in execArgv) and from dist/ (.js).
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  const serverPath = fileURLToPath(new URL(`./synthetic/server${ext}`, import.meta.url));
  const env: Record<string, string> = { DEV_INBOX_SEED: process.env.DEV_INBOX_SEED ?? '42' };
  if (process.env.DEV_INBOX_NOW) env.DEV_INBOX_NOW = process.env.DEV_INBOX_NOW;
  return { transport: 'stdio' as const, command: process.execPath, args: [...process.execArgv, serverPath, kind], env };
}

/** Default: four SYNTHETIC MCP servers over stdio (GitLab, Jira, calendar, Argo CD). */
export function defaultConfig(): AppConfig {
  return {
    pollSeconds: 60,
    synthetic: true,
    sources: [
      { id: 'gitlab', type: 'gitlab', server: syntheticServer('gitlab') },
      { id: 'jira', type: 'jira', server: syntheticServer('jira') },
      { id: 'calendar', type: 'declarative', server: syntheticServer('calendar'), options: { calls: GOOGLE_CALENDAR_CALLS } },
      { id: 'argocd', type: 'argocd', server: syntheticServer('argocd'), options: { uiUrl: 'https://argocd.example.com' } },
    ],
    health: SYNTHETIC_HEALTH(),
  };
}

/** Post-deploy health for the demo: SYNTHETIC Grafana and Sentry servers, one Spring Boot style service. */
export function SYNTHETIC_HEALTH(): HealthConfig {
  return {
    servers: { grafana: syntheticServer('grafana'), sentry: syntheticServer('sentry') },
    services: [
      {
        name: 'payments-worker',
        match: 'payments-worker',
        prometheus: {
          datasourceUid: 'prom-main',
          errorRate: '(sum(rate(http_server_requests_seconds_count{application="payments-worker",status=~"5.."}[5m])) or vector(0)) / sum(rate(http_server_requests_seconds_count{application="payments-worker"}[5m]))',
          latency: 'histogram_quantile(0.95, sum by (le) (rate(http_server_requests_seconds_bucket{application="payments-worker"}[5m])))',
          units: { errorRate: 'ratio', latency: 'seconds' },
        },
        loki: { datasourceUid: 'loki-main', query: '{app="payments-worker"} |~ "(?i)error|exception"' },
        sentry: { organizationSlug: 'acme', projectSlug: 'payments-worker' },
      },
    ],
  };
}

/**
 * JSON config: --config file, else ~/.dev-inbox/config.json (written by `dev-inbox init`), else synthetic.
 * Its `sources` replace the synthetic ones. Secrets: `${ENV_VAR}` placeholders, read from the environment
 * or ~/.dev-inbox/secrets.env, never literal tokens. A source whose secret is missing is disabled, not fatal.
 */
export async function loadConfig(path?: string, opts: { demo?: boolean; noDemo?: boolean } = {}): Promise<AppConfig> {
  const base = defaultConfig();
  if (opts.demo) return base;
  const file = path ?? (existsSync(configPath()) ? configPath() : undefined);
  if (!file) return opts.noDemo ? unconfigured(base) : base;
  const c = await fromFile(file, base);
  // A settings-only file (no sources yet) is not set up either: no demo unless asked for.
  return opts.noDemo && c.synthetic ? { ...c, synthetic: false, unconfigured: true, sources: [], health: undefined } : c;
}

/** Not set up, and no demo: no sources, no demo health servers. Local agents and tasks still work. */
const unconfigured = (base: AppConfig): AppConfig => ({ ...base, synthetic: false, unconfigured: true, sources: [], health: undefined });

/** Alert settings; the older `notifications: false` still turns desktop alerts off. */
export function alertsOf(config: AppConfig): AlertsConfig {
  const alerts = config.alerts ?? {};
  let teams = alerts.teams;
  if (teams?.webhook) {
    try {
      teams = { ...teams, webhook: expandEnv(teams.webhook) as string };
    } catch {
      // TEAMS_WEBHOOK_URL not set: Teams alerts are off; doctor says why.
      teams = { ...teams, webhook: undefined };
    }
  }
  return { ...alerts, teams, desktop: config.notifications === false ? false : (alerts.desktop ?? true), synthetic: config.synthetic || undefined };
}

/**
 * Health settings with secrets filled in. A server whose secret is missing is dropped: its probes report
 * "no server" and the check ends as "check needed", never as a made-up "all good".
 */
export function healthOf(config: AppConfig): HealthConfig | undefined {
  const h = config.health;
  if (!h?.services?.length) return undefined;
  const servers: Record<string, ServerConfig> = {};
  for (const [name, server] of Object.entries(h.servers ?? {})) {
    try {
      servers[name] = expandEnv(server) as ServerConfig;
    } catch {
      // Missing secret: leave this server out.
    }
  }
  return { ...h, servers };
}

/** Rule settings for triage, from the config. Deploy tracking needs an Argo CD source. */
export function triageOptionsOf(config: AppConfig) {
  return { ...config.rules, people: config.people, deployTracking: config.sources.some((s) => s.type === 'argocd' || /argo/i.test(s.id)) };
}

/** At least 10 s between polls: a typo like 0 or "5s" must not hammer GitLab or Jira (rate limits). */
export const MIN_POLL_SECONDS = 10;
export function safePollSeconds(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.max(MIN_POLL_SECONDS, n) : 60;
}

async function fromFile(file: string, base: AppConfig): Promise<AppConfig> {
  const { loadSecrets } = await import('./secrets.js');
  loadSecrets();
  const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<AppConfig>;
  // A config without "sources" keeps the synthetic ones and only changes settings (e.g. feature flags).
  if (parsed.pollSeconds !== undefined) parsed.pollSeconds = safePollSeconds(parsed.pollSeconds);
  // Settings only: demo sources with demo health servers (real probes must not judge synthetic deploys).
  if (!parsed.sources) return { ...base, ...parsed, synthetic: true, sources: base.sources, health: base.health, path: file };
  const disabled: { id: string; reason: string }[] = [];
  const sources: SourceConfig[] = [];
  for (const s of parsed.sources ?? []) {
    if (s.enabled === false) {
      disabled.push({ id: s.id, reason: 'disabled in config' });
      continue;
    }
    // Placeholders are expanded only for enabled sources, so a disabled one needs no secrets.
    const oauth = s.server.transport === 'http' && s.server.oauth;
    const microsoft = s.server.transport === 'rest' && s.server.microsoft;
    const missing = missingEnv(s);
    if (oauth && !featureOn('oauth', parsed.features)) disabled.push({ id: s.id, reason: `OAuth feature off (features.oauth or ${featureEnv('oauth')})` });
    else if (missing.length) disabled.push({ id: s.id, reason: `${missing.join(', ')} not set` });
    else if ((oauth || microsoft) && !hasTokens(s.id)) disabled.push({ id: s.id, reason: `not signed in: run dev-inbox login ${s.id}` });
    else sources.push(expandEnv(s) as SourceConfig);
  }
  // Real sources: nothing synthetic carries over (the demo health servers would answer for real deploys).
  return { ...base, synthetic: false, health: undefined, ...parsed, sources, disabled, path: file };
}

export const configPath = () => join(devInboxHome(), 'config.json');

export function missingEnv(value: unknown): string[] {
  const names = new Set<string>();
  JSON.stringify(value ?? null).replace(/\$\{(\w+)\}/g, (_m, name: string) => {
    if (!process.env[name]) names.add(name);
    return '';
  });
  return [...names];
}

export const devInboxHome = () => process.env.DEV_INBOX_HOME ?? join(homedir(), '.dev-inbox');

/** Local sessions (agents, `run` jobs) and focus are real in every mode, so they share one file. */
export const localPath = () => join(devInboxHome(), 'local.db');

/** Synthetic and real state never mix: a demo must not hide real cards, or the other way round. */
export function statePath(config: AppConfig): string {
  if (config.statePath) return config.statePath;
  return join(devInboxHome(), config.synthetic ? 'state-synthetic.db' : 'state.db');
}

export const expandEnvValue = (value: unknown) => expandEnv(value);

function expandEnv(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{(\w+)\}/g, (_m, name: string) => {
      const v = process.env[name];
      if (v === undefined) throw new Error(`config: environment variable ${name} is not set`);
      return v;
    });
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
  return value;
}
