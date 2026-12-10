import type { InboxItem, SourceStats } from '../core/item.js';
import { connect, type McpConnection } from '../mcp/connect.js';
import { createAdapter } from './registry.js';
import type { SourceAdapter, SourceConfig } from './types.js';

export interface ConnectedSource {
  adapter: SourceAdapter;
  conn: McpConnection;
}

export interface PollResult {
  items: InboxItem[];
  stats: SourceStats[];
}

export async function connectSources(configs: SourceConfig[]): Promise<{ sources: ConnectedSource[]; errors: string[] }> {
  const errors: string[] = [];
  const settled = await Promise.allSettled(
    configs
      .filter((c) => c.enabled !== false)
      .map(async (c) => ({ adapter: createAdapter(c), conn: await connect(c.id, c.server) })),
  );
  const sources: ConnectedSource[] = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') sources.push(r.value);
    else errors.push(`${configs[i]?.id ?? '?'}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
  });
  return { sources, errors };
}

export async function pollSource({ adapter, conn }: ConnectedSource, now: Date): Promise<{ items: InboxItem[]; stats: SourceStats }> {
  const started = Date.now();
  const stats: SourceStats = { source: adapter.id, toolCalls: 0, bytes: 0, ms: 0, items: 0, errors: [] };
  const items = await adapter
    .poll({
      now,
      warn: (m) => stats.errors.push(m),
      async call<T>(tool: string, args: Record<string, unknown> = {}) {
        stats.toolCalls++;
        try {
          const { value, bytes } = await conn.callJson<T>(tool, args);
          stats.bytes += bytes;
          return value;
        } catch (err) {
          stats.errors.push(err instanceof Error ? err.message : String(err));
          return undefined;
        }
      },
    })
    .catch((err: unknown) => {
      stats.errors.push(`adapter: ${err instanceof Error ? err.message : String(err)}`);
      return [] as InboxItem[];
    });
  stats.items = items.length;
  stats.ms = Date.now() - started;
  return { items, stats };
}

/** One poll of every source, in parallel. A failing source never blocks the others. */
export async function pollAll(sources: ConnectedSource[], now: Date): Promise<PollResult> {
  const results = await Promise.all(sources.map((s) => pollSource(s, now)));
  return { items: results.flatMap((r) => r.items), stats: results.map((r) => r.stats) };
}
