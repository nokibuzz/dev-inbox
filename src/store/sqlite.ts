import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SourceStats } from '../core/item.js';
import type { CardState, StateStore } from './state.js';

/**
 * SQLite storage through Node's built-in `node:sqlite`: no native dependency, so `npx` stays simple.
 * Holds card state and a small poll log (tool calls, bytes, latency per source) for evals.
 */
export class SqliteStore implements StateStore {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS card_state (
        card_id TEXT PRIMARY KEY, keys TEXT NOT NULL, action TEXT NOT NULL,
        until TEXT, fingerprint TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS polls (
        at TEXT NOT NULL, source TEXT NOT NULL, tool_calls INTEGER, bytes INTEGER,
        ms INTEGER, items INTEGER, errors INTEGER);
    `);
  }

  list(): CardState[] {
    return this.db.prepare('SELECT card_id, keys, action, until, fingerprint, at FROM card_state').all().map((r) => ({
      cardId: String(r.card_id),
      keys: JSON.parse(String(r.keys)) as string[],
      action: r.action === 'snoozed' ? 'snoozed' : 'done',
      until: r.until == null ? undefined : String(r.until),
      fingerprint: String(r.fingerprint),
      at: String(r.at),
    }));
  }

  set(s: CardState): void {
    this.db
      .prepare('INSERT OR REPLACE INTO card_state (card_id, keys, action, until, fingerprint, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(s.cardId, JSON.stringify(s.keys), s.action, s.until ?? null, s.fingerprint, s.at);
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
