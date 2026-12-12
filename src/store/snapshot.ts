import type { Bucket } from '../core/rules.js';
import type { Visible } from './state.js';

/**
 * A compact, saved copy of the last triaged view. Small on purpose: summaries plus references,
 * never raw source data, so the MCP server can hand it to an agent without blowing its context.
 */
export interface SnapshotCard {
  id: string;
  bucket: Bucket;
  kind: string;
  reason: string;
  rule: string;
  title: string;
  ref?: string;
  url?: string;
  /** Other items in the card: "ISSUE jira PAY-102 (In Progress)". */
  linked: string[];
}

export interface Snapshot {
  at: string;
  synthetic: boolean;
  counts: Record<Bucket, number> & { hidden: number; items: number };
  cards: SnapshotCard[];
  meetings: Array<{ start: string; end: string; title: string; related: string[] }>;
  errors: string[];
}

export function toSnapshot(view: Visible, at: Date, synthetic: boolean, errors: string[] = []): Snapshot {
  const cards: SnapshotCard[] = (['now', 'today', 'digest'] as const).flatMap((bucket) =>
    view.buckets[bucket].map((c) => ({
      id: c.id,
      bucket,
      kind: c.lead.kind,
      reason: c.verdict.reason,
      rule: c.verdict.ruleId,
      title: c.title,
      ref: c.lead.ref,
      url: c.lead.url,
      linked: c.items.slice(1).map(({ item }) => `${item.kind} ${item.source} ${item.ref ?? ''}${item.status ? ` (${item.status})` : ''}`.trim()),
    })),
  );
  return {
    at: at.toISOString(),
    synthetic,
    counts: {
      now: view.buckets.now.length,
      today: view.buckets.today.length,
      digest: view.buckets.digest.length,
      hidden: view.hidden.length,
      items: view.counts.items,
    },
    cards,
    meetings: view.meetings
      .filter((m) => new Date(m.item.meeting!.end) > at)
      .map((m) => ({ start: m.item.meeting!.start, end: m.item.meeting!.end, title: m.item.title, related: m.related.map((c) => c.lead.ref ?? c.title) })),
    errors,
  };
}
