import type { Activity } from '../core/activity.js';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionState, SourceStats } from '../core/item.js';
import type { SessionRow } from '../local/sessions.js';
import type { Snapshot } from './snapshot.js';
import type { CardState, StateStore } from './state.js';

export interface Focus {
  startedAt: string;
  until: string;
}

/** Fields a session update may set. Omitted fields keep their stored value. */
export type SessionUpdate = Pick<SessionRow, 'id' | 'kind' | 'tool'> &
  Partial<Omit<SessionRow, 'id' | 'kind' | 'tool' | 'since' | 'updatedAt' | 'startedAt'>> & { state: SessionState };

/**
 * SQLite storage through Node's built-in `node:sqlite`: no native dependency, so `npx` stays simple.
 * Holds card state and a small poll log (tool calls, bytes, latency per source) for evals.
 */
export class SqliteStore implements StateStore {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') {
      // Private: the file holds command lines and agent messages.
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
      else if (process.platform !== 'win32') {
        try {
          chmodSync(path, 0o600); // older versions created it 0644
        } catch {
          // Not ours to change.
        }
      }
    }
    this.db = new DatabaseSync(path);
    // First: hooks from several agents open the file at once, and even the schema statements below
    // need the lock. Without the timeout set first, a concurrent hook fails with "database is locked".
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS card_state (
        card_id TEXT PRIMARY KEY, keys TEXT NOT NULL, action TEXT NOT NULL,
        until TEXT, fingerprint TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS polls (
        at TEXT NOT NULL, source TEXT NOT NULL, tool_calls INTEGER, bytes INTEGER,
        ms INTEGER, items INTEGER, errors INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, tool TEXT NOT NULL, title TEXT NOT NULL,
        state TEXT NOT NULL, waiting_for TEXT, cwd TEXT, detail TEXT, command TEXT,
        exit_code INTEGER, pid INTEGER, started_at TEXT NOT NULL, since TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activity (
        key TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        detail TEXT, ref TEXT, url TEXT, project TEXT);
      CREATE INDEX IF NOT EXISTS activity_at ON activity (at);
    `);
    // Added after the first release: old files get the column, new ones already have it.
    for (const col of ['location TEXT', 'changes TEXT']) {
      try {
        this.db.exec(`ALTER TABLE sessions ADD COLUMN ${col}`);
      } catch {
        // Column exists.
      }
    }
    for (const col of ['until_event TEXT', 'rule_id TEXT']) {
      try {
        this.db.exec(`ALTER TABLE card_state ADD COLUMN ${col}`);
      } catch {
        // Column exists.
      }
    }
  }

  /** Inserts or updates a session. `since` moves only when the state changes, so waits are measured right. */
  upsertSession(u: SessionUpdate, now: Date): void {
    const at = now.toISOString();
    const prev = this.db.prepare('SELECT state, since, started_at FROM sessions WHERE id = ?').get(u.id);
    const since = prev && prev.state === u.state ? String(prev.since) : at;
    this.db
      .prepare(
        `INSERT INTO sessions (id, kind, tool, title, state, waiting_for, cwd, detail, command, exit_code, pid, started_at, since, updated_at, location)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           tool = excluded.tool, state = excluded.state, waiting_for = excluded.waiting_for,
           title = COALESCE(NULLIF(excluded.title, ''), sessions.title),
           cwd = COALESCE(excluded.cwd, sessions.cwd), detail = excluded.detail,
           command = COALESCE(excluded.command, sessions.command), exit_code = excluded.exit_code,
           pid = COALESCE(excluded.pid, sessions.pid), since = excluded.since, updated_at = excluded.updated_at,
           location = COALESCE(excluded.location, sessions.location)`,
      )
      .run(
        u.id,
        u.kind,
        u.tool,
        u.title ?? '',
        u.state,
        u.state === 'waiting' ? (u.waitingFor ?? 'input') : null,
        u.cwd ?? null,
        u.detail ?? null,
        u.command ?? null,
        u.exitCode ?? null,
        u.pid ?? null,
        prev ? String(prev.started_at) : at,
        since,
        at,
        u.location ? JSON.stringify(u.location) : null,
      );
  }

  endSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  sessions(): SessionRow[] {
    return this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC')
      .all()
      .map((r) => ({
        id: String(r.id),
        kind: r.kind === 'job' ? 'job' : 'agent',
        tool: String(r.tool),
        title: String(r.title),
        state: String(r.state) as SessionState,
        waitingFor: r.waiting_for == null ? undefined : (String(r.waiting_for) as 'permission' | 'input'),
        cwd: r.cwd == null ? undefined : String(r.cwd),
        detail: r.detail == null ? undefined : String(r.detail),
        command: r.command == null ? undefined : String(r.command),
        exitCode: r.exit_code == null ? undefined : Number(r.exit_code),
        pid: r.pid == null ? undefined : Number(r.pid),
        startedAt: String(r.started_at),
        since: String(r.since),
        updatedAt: String(r.updated_at),
        location: r.location == null ? undefined : (JSON.parse(String(r.location)) as SessionRow['location']),
        changes: r.changes == null ? undefined : (JSON.parse(String(r.changes)) as SessionRow['changes']),
      }));
  }

  setChanges(id: string, changes: NonNullable<SessionRow['changes']>): void {
    this.db.prepare('UPDATE sessions SET changes = ? WHERE id = ?').run(JSON.stringify(changes), id);
  }

  /** Drops sessions that stopped reporting long ago. */
  pruneSessions(now: Date, days = 2): void {
    this.db.prepare('DELETE FROM sessions WHERE updated_at < ?').run(new Date(now.getTime() - days * 86_400_000).toISOString());
  }

  private getKv<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
    return row ? (JSON.parse(String(row.value)) as T) : undefined;
  }

  private setKv(key: string, value: unknown): void {
    if (value === undefined) this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
    else this.db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
  }

  /** The last triaged view, for `status`, the MCP server and anything else that must not poll. */
  saveSnapshot(s: Snapshot): void {
    this.setKv('snapshot', s);
  }
  snapshot(): Snapshot | undefined {
    return this.getKv<Snapshot>('snapshot');
  }

  /** A small JSON value by key (daemon lock, health watches). `undefined` deletes it. */
  get<T>(key: string): T | undefined {
    return this.getKv<T>(key);
  }
  put(key: string, value: unknown): void {
    this.setKv(key, value);
  }

  /**
   * True only for the first caller with this key: two open inboxes (a tmux popup and a window) must not
   * send the same desktop notification twice. Keys older than a day are dropped.
   */
  /** The activity log (wave 4). `replace` updates a row that is still changing (an agent's day). */
  record(a: Activity, replace = false): void {
    // Times are compared as text: store them in UTC ("+01:00" from a calendar would shift the day edges).
    const at = Number.isNaN(Date.parse(a.at)) ? a.at : new Date(a.at).toISOString();
    this.db
      .prepare(`INSERT OR ${replace ? 'REPLACE' : 'IGNORE'} INTO activity (key, at, kind, title, detail, ref, url, project) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(a.key, at, a.kind, a.title, a.detail ?? null, a.ref ?? null, a.url ?? null, a.project ?? null);
    if (Math.random() < 0.02) this.db.prepare('DELETE FROM activity WHERE at < ?').run(new Date(Date.now() - 30 * 86_400_000).toISOString());
  }
  activity(from: Date, to = new Date('9999-12-31T00:00:00Z')): Activity[] {
    // ISO strings compare as text in SQLite: the end must stay a 4-digit year (new Date(8.64e15) gives "+275760-…").
    return this.db
      .prepare('SELECT key, at, kind, title, detail, ref, url, project FROM activity WHERE at >= ? AND at < ? ORDER BY at')
      .all(from.toISOString(), to.toISOString())
      .map((r) => ({
        key: String(r.key),
        at: String(r.at),
        kind: String(r.kind) as Activity['kind'],
        title: String(r.title),
        ...(r.detail != null ? { detail: String(r.detail) } : {}),
        ...(r.ref != null ? { ref: String(r.ref) } : {}),
        ...(r.url != null ? { url: String(r.url) } : {}),
        ...(r.project != null ? { project: String(r.project) } : {}),
      }));
  }

  /** Runs fn under SQLite's write lock: read-then-write steps (the daemon lock) are atomic across processes. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  claimOnce(key: string, now: Date): boolean {
    const k = `once:${key}`;
    const r = this.db.prepare('INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)').run(k, JSON.stringify(now.toISOString()));
    if (Math.random() < 0.05) this.db.prepare("DELETE FROM kv WHERE key LIKE 'once:%' AND value < ?").run(JSON.stringify(new Date(now.getTime() - 86_400_000).toISOString()));
    return Number(r.changes) === 1;
  }

  /** Small one-time markers, e.g. "the guide was shown". */
  flag(name: string): boolean {
    return this.getKv<boolean>(`flag:${name}`) === true;
  }
  setFlag(name: string, value: boolean): void {
    this.setKv(`flag:${name}`, value || undefined);
  }

  focus(): Focus | undefined {
    return this.getKv<Focus>('focus');
  }
  setFocus(f: Focus | undefined): void {
    this.setKv('focus', f);
  }

  list(): CardState[] {
    return this.db.prepare('SELECT card_id, keys, action, until, fingerprint, at, until_event, rule_id FROM card_state').all().map((r) => ({
      cardId: String(r.card_id),
      keys: JSON.parse(String(r.keys)) as string[],
      action: r.action === 'snoozed' ? 'snoozed' : 'done',
      until: r.until == null ? undefined : String(r.until),
      fingerprint: String(r.fingerprint),
      at: String(r.at),
      untilEvent: r.until_event === 'status' || r.until_event === 'now' ? r.until_event : undefined,
      ruleId: r.rule_id == null ? undefined : String(r.rule_id),
    }));
  }

  set(s: CardState): void {
    this.db
      .prepare('INSERT OR REPLACE INTO card_state (card_id, keys, action, until, fingerprint, at, until_event, rule_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(s.cardId, JSON.stringify(s.keys), s.action, s.until ?? null, s.fingerprint, s.at, s.untilEvent ?? null, s.ruleId ?? null);
  }

  clear(cardId: string): void {
    this.db.prepare('DELETE FROM card_state WHERE card_id = ?').run(cardId);
  }

  /** Forgets state older than `days`, so the table does not grow forever. */
  prune(now: Date, days = 14): void {
    this.db.prepare('DELETE FROM card_state WHERE at < ?').run(new Date(now.getTime() - days * 86_400_000).toISOString());
  }

  recordPoll(at: Date, stats: SourceStats[]): void {
    const insert = this.db.prepare('INSERT INTO polls (at, source, tool_calls, bytes, ms, items, errors) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const s of stats) insert.run(at.toISOString(), s.source, s.toolCalls, s.bytes, s.ms, s.items, s.errors.length);
  }

  close(): void {
    this.db.close();
  }
}
