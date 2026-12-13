import { issueKeys, type InboxItem, type ItemKind } from '../core/item.js';
import { getPath, renderDeep } from '../core/path.js';
import type { SourceAdapter, SourceConfig } from './types.js';

/**
 * A source defined only in config: which MCP tools to call and how their JSON maps to items.
 * This is how any MCP server (calendar, chat, mail, an internal tool) becomes a source without code.
 *
 * Args may use {now}, {todayStart}, {todayEnd} (local day, ISO-8601 in UTC), and {todayStartLocal},
 * {todayEndLocal} (local wall time without offset, e.g. 2026-12-09T00:00:00).
 * Map values are templates over one result item: "{summary}", "{start.dateTime}", "{attendees[].email}".
 */
export interface DeclarativeCall {
  tool: string;
  args?: Record<string, unknown>;
  /** Path to the array of results in the tool's JSON. Empty: the result itself is the array. */
  items?: string;
  kind: ItemKind;
  mine?: boolean;
  map: {
    id: string;
    title: string;
    createdAt: string;
    url?: string;
    author?: string;
    project?: string;
    status?: string;
    priority?: string;
    ref?: string;
    meeting?: { start: string; end: string; attendees?: string; agenda?: string };
  };
  /** Skip result items whose rendered `status` is in this list, e.g. ["cancelled"]. */
  skipStatus?: string[];
  /** Skip, without a warning, result items that lack this path, e.g. "start.dateTime" for all-day events. */
  skipWithout?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : v == null || v === '' ? undefined : String(v));

function dayBounds(now: Date) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  return { now: now.toISOString(), todayStart: start.toISOString(), todayEnd: end.toISOString(), todayStartLocal: local(start), todayEndLocal: local(end) };
}

export function createDeclarativeAdapter(config: SourceConfig): SourceAdapter {
  const calls = (config.options?.calls ?? []) as DeclarativeCall[];
  if (!Array.isArray(calls) || calls.length === 0) throw new Error(`${config.id}: declarative source needs options.calls`);

  return {
    id: config.id,
    type: 'declarative',
    async poll(ctx) {
      const vars = dayBounds(ctx.now);
      const results = await Promise.all(calls.map((c) => ctx.call<unknown>(c.tool, renderDeep(c.args ?? {}, vars) as Record<string, unknown>)));
      const items: InboxItem[] = [];
      calls.forEach((call, ci) => {
        const result = results[ci];
        if (result === undefined) return;
        const list = getPath(result, call.items ?? '');
        if (!Array.isArray(list)) {
          ctx.warn(`${call.tool}: no array at "${call.items ?? ''}"`);
          return;
        }
        for (const raw of list) {
          if (call.skipWithout && getPath(raw, call.skipWithout) == null) continue;
          const m = renderDeep(call.map, raw) as Record<string, unknown>;
          const id = str(m.id);
          const title = str(m.title);
          const createdAt = str(m.createdAt);
          if (!id || !title || !createdAt) {
            ctx.warn(`${call.tool}: item without id, title or createdAt skipped`);
            continue;
          }
          const status = str(m.status);
          if (status && call.skipStatus?.includes(status)) continue;
          const mt = m.meeting as Record<string, unknown> | undefined;
          const attendees = mt?.attendees;
          const meeting =
            mt && str(mt.start) && str(mt.end)
              ? {
                  start: str(mt.start)!,
                  end: str(mt.end)!,
                  attendees: Array.isArray(attendees) ? attendees.map(String) : attendees ? [String(attendees)] : [],
                  agenda: str(mt.agenda),
                }
              : undefined;
          items.push({
            id: `${config.id}:${call.tool}:${id}`,
            source: config.id,
            kind: call.kind,
            title,
            createdAt,
            url: str(m.url),
            author: str(m.author),
            project: str(m.project),
            status,
            priority: str(m.priority),
            ref: str(m.ref),
            mine: call.mine,
            meeting,
            keys: issueKeys(title, meeting?.agenda),
          });
        }
      });
      return items;
    },
  };
}
