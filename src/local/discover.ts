import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import type { SessionState } from '../core/item.js';
import type { SessionUpdate } from '../store/sqlite.js';
import type { SessionRow } from './sessions.js';

/**
 * Zero-setup agent status. Claude Code (2.1.139+) prints every active session with
 * `claude agents --json`, interactive and background. Dev Inbox reads it every few seconds, so
 * agent status works without hooks, and sessions that ended without a SessionEnd hook disappear.
 * Hooks stay useful: they are instant and carry more detail (what the permission is for, location).
 */

/** One row of `claude agents --json`. Interactive rows carry `status`; background rows also `state`. */
export interface ClaudeAgentRow {
  sessionId?: string;
  id?: string;
  pid?: number;
  cwd?: string;
  kind?: string;
  name?: string;
  startedAt?: number;
  status?: string;
  state?: string;
  waitingFor?: string;
}

export interface Discovered {
  id: string;
  /** Mapped state. `idle` means "at the prompt": nothing new to report. */
  state: SessionState | 'idle';
  waitingFor?: 'permission' | 'input';
  detail?: string;
  update: SessionUpdate;
}

export function parseClaudeAgents(json: string): ClaudeAgentRow[] {
  const rows: unknown = JSON.parse(json);
  if (!Array.isArray(rows)) throw new Error('claude agents --json did not print an array');
  return rows.filter((r): r is ClaudeAgentRow => typeof r === 'object' && r !== null);
}

export function mapClaudeAgent(row: ClaudeAgentRow): Discovered | undefined {
  const sid = row.sessionId ?? row.id;
  if (!sid) return undefined;
  const id = `claude-code:${sid}`;
  const s = (row.state ?? row.status ?? '').toLowerCase();
  let state: Discovered['state'];
  let waitingFor: Discovered['waitingFor'];
  let detail: string | undefined;
  if (s === 'busy' || s === 'working') state = 'working';
  else if (s === 'waiting' || s === 'blocked' || s === 'needs input') {
    state = 'waiting';
    waitingFor = /permission|sandbox/i.test(row.waitingFor ?? '') ? 'permission' : 'input';
    detail = row.waitingFor ? `Waiting: ${row.waitingFor}` : undefined;
  } else if (s === 'failed') state = 'failed';
  else if (s === 'done' || s === 'completed') state = 'done';
  else state = 'idle'; // idle, stopped, unknown
  const title = row.name?.trim() || (row.cwd ? basename(row.cwd) : 'Claude Code');
  return {
    id,
    state,
    waitingFor,
    detail,
    update: {
      id,
      kind: 'agent',
      tool: 'claude-code',
      title,
      cwd: row.cwd,
      pid: typeof row.pid === 'number' ? row.pid : undefined,
      state: state === 'idle' ? 'done' : state,
      waitingFor,
      detail,
    },
  };
}

export interface SyncStore {
  sessions(): SessionRow[];
  upsertSession(u: SessionUpdate, now: Date): void;
  endSession(id: string): void;
}

export interface SyncResult {
  ok: boolean;
  found: number;
  changed: number;
  ended: number;
  error?: string;
}

/** A hook write this recent wins over the roster: the roster can lag a moment behind. */
const HOOK_GRACE_MS = 10_000;
/** A new session may report through a hook before it reaches the roster. */
const NEW_SESSION_GRACE_MS = 60_000;

/**
 * Applies the roster to the local store. Pure apart from the store, so it is easy to test.
 * - A session that is not in the roster any more ended: it is removed (fixes ghost sessions).
 * - A session we never saw is added only when it is doing something. An idle one is not news.
 * - "idle" ends a stored "working" (the Stop hook did not run or is not installed).
 */
export function applyRoster(store: SyncStore, found: Discovered[], now: Date): Omit<SyncResult, 'ok' | 'found'> {
  const stored = new Map(store.sessions().filter((s) => s.tool === 'claude-code').map((s) => [s.id, s]));
  const seen = new Set(found.map((d) => d.id));
  let changed = 0;
  let ended = 0;
  for (const d of found) {
    const prev = stored.get(d.id);
    const fresh = prev && now.getTime() - new Date(prev.updatedAt).getTime() < HOOK_GRACE_MS;
    if (!prev) {
      if (d.state === 'idle') continue;
      store.upsertSession(d.update, now);
      changed++;
      continue;
    }
    if (fresh) continue;
    if (d.state === 'idle') {
      if (prev.state !== 'working') continue;
      store.upsertSession({ ...d.update, title: prev.title, state: 'done', detail: prev.detail }, now);
      changed++;
      continue;
    }
    if (prev.state === d.state && (d.state !== 'waiting' || prev.waitingFor === d.waitingFor)) continue;
    // Keep the richer hook text when the state matches what the hook said.
    store.upsertSession({ ...d.update, title: prev.title, detail: d.detail ?? (prev.state === d.state ? prev.detail : undefined) }, now);
    changed++;
  }
  for (const [id, s] of stored) {
    if (seen.has(id)) continue;
    if (now.getTime() - new Date(s.updatedAt).getTime() < NEW_SESSION_GRACE_MS) continue;
    store.endSession(id);
    ended++;
  }
  return { changed, ended };
}

export type Runner = (cmd: string, args: string[], timeoutMs: number) => Promise<string>;

export const execRunner: Runner = (cmd, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });

export async function readRoster(run: Runner = execRunner, cmd = process.env.DEV_INBOX_CLAUDE_BIN ?? 'claude'): Promise<Discovered[]> {
  const out = await run(cmd, ['agents', '--json'], 5000);
  return parseClaudeAgents(out)
    .map(mapClaudeAgent)
    .filter((d): d is Discovered => d !== undefined);
}

let lastRun = 0;
let lastResult: SyncResult | undefined;
let inFlight: Promise<SyncResult> | undefined;

/**
 * Reads the roster and applies it, at most once per `everyMs`. Never throws: a missing or old
 * `claude` binary only means no discovery, and hooks keep working.
 */
export async function syncClaudeAgents(store: SyncStore, now: Date, opts: { everyMs?: number; run?: Runner } = {}): Promise<SyncResult> {
  const every = opts.everyMs ?? 5000;
  if (inFlight) return inFlight;
  if (lastResult && Date.now() - lastRun < every) return lastResult;
  lastRun = Date.now();
  inFlight = (async () => {
    try {
      const found = await readRoster(opts.run);
      const r = applyRoster(store, found, now);
      return { ok: true, found: found.length, ...r };
    } catch (err) {
      return { ok: false, found: 0, changed: 0, ended: 0, error: err instanceof Error ? err.message.split('\n')[0] : String(err) };
    }
  })();
  try {
    lastResult = await inFlight;
    return lastResult;
  } finally {
    inFlight = undefined;
  }
}

/** For tests. */
export function resetDiscovery(): void {
  lastRun = 0;
  lastResult = undefined;
  inFlight = undefined;
}
