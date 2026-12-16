import type { InboxItem, SourceStats } from '../core/item.js';
import { connect, type McpConnection } from '../mcp/connect.js';
import { createAdapter } from './registry.js';
import type { CallOptions, SourceAdapter, SourceConfig } from './types.js';

export interface ConnectedSource {
  adapter: SourceAdapter;
  conn: McpConnection;
  /** Needed to reconnect. Absent in tests that build a source by hand. */
  config?: SourceConfig;
  /** Why the connection is down, if it is. The next poll after `reconnectAt` connects again. */
  down?: string;
  reconnectAt?: number;
  failures?: number;
  /** Items of the last poll without errors, kept while the source fails, so cards do not vanish. */
  lastGood?: { items: InboxItem[]; at: Date };
}

export interface PollResult {
  items: InboxItem[];
  stats: SourceStats[];
}

const RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;
/** Errors that mean the connection itself is gone (server exited, network down), not one bad call. */
const CONNECTION_LOST = /not connected|connection closed|closed|ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|socket hang up|fetch failed|terminated/i;

const deadConnection = (why: string): McpConnection => ({
  client: undefined as never,
  callJson: () => Promise.reject(new Error(`Not connected: ${why}`)),
  close: async () => {},
});

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function markDown(s: ConnectedSource, why: string): void {
  s.down = why;
  s.failures = (s.failures ?? 0) + 1;
  s.reconnectAt = Date.now() + Math.min(RETRY_MS * 2 ** (s.failures - 1), MAX_RETRY_MS);
}

/**
 * Connects every enabled source. A source that cannot connect still comes back, marked down:
 * the poll loop connects it again with backoff (VPN off at start, laptop just woke up).
 */
export async function connectSources(configs: SourceConfig[]): Promise<{ sources: ConnectedSource[]; errors: string[] }> {
  const errors: string[] = [];
  const enabled = configs.filter((c) => c.enabled !== false);
  const settled = await Promise.allSettled(enabled.map(async (c) => connect(c.id, c.server)));
  const sources: ConnectedSource[] = [];
  settled.forEach((r, i) => {
    const config = enabled[i]!;
    let adapter: SourceAdapter;
    try {
      adapter = createAdapter(config);
    } catch (err) {
      errors.push(`${config.id}: ${message(err)}`);
      if (r.status === 'fulfilled') void r.value.close().catch(() => {});
      return;
    }
    if (r.status === 'fulfilled') sources.push({ adapter, conn: r.value, config });
    else {
      const why = message(r.reason);
      errors.push(`${config.id}: ${why}`);
      const s: ConnectedSource = { adapter, conn: deadConnection(why), config };
      markDown(s, why);
      sources.push(s);
    }
  });
  return { sources, errors };
}

async function reconnect(s: ConnectedSource): Promise<void> {
  if (!s.down || !s.config || Date.now() < (s.reconnectAt ?? 0)) return;
  try {
    const conn = await connect(s.config.id, s.config.server);
    await s.conn.close().catch(() => {});
    s.conn = conn;
    s.down = undefined;
    s.failures = 0;
  } catch (err) {
    markDown(s, message(err));
  }
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

export async function pollSource(s: ConnectedSource, now: Date): Promise<{ items: InboxItem[]; stats: SourceStats }> {
  const { adapter } = s;
  const started = Date.now();
  const stats: SourceStats = { source: adapter.id, toolCalls: 0, bytes: 0, ms: 0, items: 0, errors: [] };
  await reconnect(s);
  let failed = 0;
  let items: InboxItem[];
  if (s.down) {
    failed++;
    stats.errors.push(`not connected (${s.down}); next try in ${Math.max(1, Math.round(((s.reconnectAt ?? 0) - Date.now()) / 1000))}s`);
    items = [];
  } else {
    items = await adapter
      .poll({
        now,
        warn: (m) => stats.errors.push(m),
        note: (m) => {
          stats.notes ??= [];
          if (!stats.notes.includes(m)) stats.notes.push(m);
        },
        async call<T>(tool: string, args: Record<string, unknown> = {}, opts: CallOptions = {}) {
          stats.toolCalls++;
          try {
            const { value, bytes } = await s.conn.callJson<T>(tool, args);
            stats.bytes += bytes;
            return value;
          } catch (err) {
            const why = message(err);
            if (opts.optional && !CONNECTION_LOST.test(why)) {
              // Not an error: kept as a note (doctor and --once show notes; the status line does not).
              stats.notes ??= [];
              if (!stats.notes.some((e) => e.startsWith(`${tool}:`))) stats.notes.push(`${tool}: ${why}`);
              return undefined;
            }
            failed++;
            stats.errors.push(why);
            if (CONNECTION_LOST.test(why) && !s.down) markDown(s, why);
            return undefined;
          }
        },
      })
      .catch((err: unknown) => {
        failed++;
        stats.errors.push(`adapter: ${message(err)}`);
        return [] as InboxItem[];
      });
  }
  if (failed === 0) s.lastGood = { items, at: now };
  else if (s.lastGood) {
    // A failed call must not look like "everything was resolved": keep the last good cards, marked stale.
    items = s.lastGood.items;
    stats.stale = true;
    stats.errors.push(`showing data from ${hhmm(s.lastGood.at)}`);
  }
  stats.items = items.length;
  stats.ms = Date.now() - started;
  return { items, stats };
}

/** One poll of every source, in parallel. A failing source never blocks the others. */
export async function pollAll(sources: ConnectedSource[], now: Date): Promise<PollResult> {
  const results = await Promise.all(sources.map((s) => pollSource(s, now)));
  return { items: results.flatMap((r) => r.items), stats: results.map((r) => r.stats) };
}
