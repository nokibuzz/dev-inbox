import { cardCategory } from '../core/category.js';
import { reviewMinutes } from '../core/review.js';
import type { Bucket } from '../core/rules.js';
import type { Card } from '../core/triage.js';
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
  /** Where it comes from: your Jira board's name, "Jira · other", GitLab, Teams… */
  category?: string;
  /** Other items in the card: "ISSUE jira PAY-102 (In Progress)". */
  linked: string[];
  /** For review decisions: size, CI, which agent made it, and a rough review time. */
  mr?: { files?: number; ci?: string; agent?: string; minutes: number };
}

export interface Snapshot {
  at: string;
  synthetic: boolean;
  counts: Record<Bucket, number> & { hidden: number; items: number };
  cards: SnapshotCard[];
  meetings: Array<{ start: string; end: string; title: string; related: string[] }>;
  errors: string[];
}

function mrOf(c: Card): { mr?: SnapshotCard['mr'] } {
  const item = c.items.map(({ item }) => item).find((i) => i.mr);
  if (!item?.mr) return {};
  return { mr: { files: item.mr.files, ci: item.mr.ci, agent: item.mr.agent, minutes: reviewMinutes(item) } };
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
      category: cardCategory(c),
      linked: c.items.slice(1).map(({ item }) => `${item.kind} ${item.source} ${item.ref ?? ''}${item.status ? ` (${item.status})` : ''}`.trim()),
      ...mrOf(c),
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
