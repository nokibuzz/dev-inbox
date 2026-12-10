import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Identity } from './core/people.js';
import type { DeclarativeCall } from './sources/declarative.js';
import type { SourceConfig } from './sources/types.js';

export interface AppConfig {
  pollSeconds: number;
  /** True while any source is synthetic; the UI labels the data. */
  synthetic: boolean;
  sources: SourceConfig[];
  rules?: { blockingHours?: number; meetingSoonMinutes?: number; deployStuckMinutes?: number };
  /** Name the same person across tools, e.g. { "name": "Marko P", "aliases": ["marko.p", "mpetrovic"] }. */
  people?: Identity[];
  /** SQLite state file. Default: ~/.dev-inbox/state.db, or state-synthetic.db for synthetic data. */
  statePath?: string;
}

/**
 * Google Calendar `list_events` read through the declarative adapter: the whole calendar source is config.
 * The same spec works against the real Google Calendar MCP server once auth is set up.
 */
export const GOOGLE_CALENDAR_CALLS: DeclarativeCall[] = [
  {
    tool: 'list_events',
    args: { calendarId: 'primary', timeMin: '{todayStart}', timeMax: '{todayEnd}' },
    items: 'items',
    kind: 'meeting',
    map: {
      id: '{id}',
      title: '{summary}',
      url: '{htmlLink}',
      createdAt: '{start.dateTime}',
      status: '{status}',
      meeting: { start: '{start.dateTime}', end: '{end.dateTime}', attendees: '{attendees[].displayName}', agenda: '{description}' },
    },
    skipStatus: ['cancelled'],
  },
];

function syntheticServer(kind: 'gitlab' | 'jira' | 'calendar' | 'argocd') {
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
  };
}

/**
 * Optional JSON config file; see docs/config.example.json. Its `sources` replace the synthetic ones.
 * Secrets: use `${ENV_VAR}` placeholders, expanded from the environment, never literal tokens.
 */
export async function loadConfig(path?: string): Promise<AppConfig> {
  const base = defaultConfig();
  if (!path) return base;
  const file = JSON.parse(await readFile(path, 'utf8')) as Partial<AppConfig>;
  // Placeholders are expanded only for enabled sources, so a disabled one needs no secrets.
  const sources = (file.sources ?? base.sources).filter((s) => s.enabled !== false).map((s) => expandEnv(s) as SourceConfig);
  return { ...base, synthetic: false, ...file, sources };
}

/** Synthetic and real state never mix: a demo must not hide real cards, or the other way round. */
export function statePath(config: AppConfig): string {
  if (config.statePath) return config.statePath;
  const home = process.env.DEV_INBOX_HOME ?? join(homedir(), '.dev-inbox');
  return join(home, config.synthetic ? 'state-synthetic.db' : 'state.db');
}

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
