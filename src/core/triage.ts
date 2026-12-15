import { linkDeploys } from './deploys.js';
import type { InboxItem } from './item.js';
import { resolvePeople, type Identity } from './people.js';
import { BUCKETS, classify, DEFAULT_RULES, type Bucket, type Rule, type RuleContext, type Verdict } from './rules.js';

export interface Card {
  id: string;
  /** The item that decided the bucket; its title and reason lead the card. */
  lead: InboxItem;
  verdict: Verdict;
  /** Every item in the card, lead first. Duplicates across sources end up here, not in the list. */
  items: Array<{ item: InboxItem; verdict: Verdict }>;
  keys: string[];
  /** Best human title: the MR or ticket the card is about, even when a pipeline leads it. */
  title: string;
}

export interface Meeting {
  item: InboxItem;
  verdict: Verdict;
  /** Cards whose keys appear in the meeting's title or agenda (meeting prep). */
  related: Card[];
}

export interface Triage {
  buckets: Record<Bucket, Card[]>;
  meetings: Meeting[];
  /** Raw items in, cards out: how much noise grouping removed. */
  counts: { items: number; cards: number };
}

export const DEFAULT_RULE_CONTEXT = { blockingHours: 24, meetingSoonMinutes: 15, deployStuckMinutes: 30 } as const;

export interface TriageOptions extends Partial<Omit<RuleContext, 'now'>> {
  people?: Identity[];
}

/** Which item names the card, in order of preference. The MR title usually carries the ticket key. */
const TITLE_KINDS: InboxItem['kind'][] = ['mr', 'review', 'approval', 'deploy', 'issue'];
const bucketRank = (b: Bucket) => BUCKETS.indexOf(b);
const waitedMs = (i: InboxItem, now: Date) => (i.waiting ? now.getTime() - new Date(i.waiting.since).getTime() : 0);

function better(a: { item: InboxItem; verdict: Verdict }, b: { item: InboxItem; verdict: Verdict }, now: Date): number {
  return (
    bucketRank(a.verdict.bucket) - bucketRank(b.verdict.bucket) ||
    a.verdict.rank - b.verdict.rank ||
    waitedMs(b.item, now) - waitedMs(a.item, now) ||
    (Date.parse(b.item.createdAt ?? '') || 0) - (Date.parse(a.item.createdAt ?? '') || 0)
  );
}

/**
 * Tier 0, no model: classify every item, merge items that share a correlation key into one card
 * (union-find), and pick the most urgent item as the card's lead. Meetings are kept apart and linked.
 */
export function triage(items: InboxItem[], now: Date, rules: Rule[] = DEFAULT_RULES, opts: TriageOptions = {}): Triage {
  const { people, ...ruleOpts } = opts;
  const ctx: RuleContext = { ...DEFAULT_RULE_CONTEXT, ...ruleOpts, now };
  const deduped = [...new Map(items.map((i) => [i.id, i])).values()];
  const unique = linkDeploys(resolvePeople(deduped, people));
  const judged = unique.map((item) => ({ item, verdict: classify(item, ctx, rules) }));
  const work = judged.filter((j) => j.item.kind !== 'meeting');

  const parent = work.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const owner = new Map<string, number>();
  work.forEach((j, i) => {
    for (const key of j.item.keys) {
      const seen = owner.get(key);
      if (seen === undefined) owner.set(key, i);
      else parent[find(i)] = find(seen);
    }
  });

  const groups = new Map<number, typeof work>();
  work.forEach((j, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), j]);
  });

  const cards: Card[] = [...groups.values()].map((group) => {
    const sorted = [...group].sort((a, b) => better(a, b, now));
    const lead = sorted[0]!;
    const keys = [...new Set(sorted.flatMap((j) => j.item.keys))].sort();
    const titled = TITLE_KINDS.map((k) => sorted.find((j) => j.item.kind === k)).find(Boolean) ?? lead;
    return { id: keys[0] ?? lead.item.id, lead: lead.item, verdict: lead.verdict, items: sorted, keys, title: titled.item.title };
  });
  cards.sort((a, b) => better({ item: a.lead, verdict: a.verdict }, { item: b.lead, verdict: b.verdict }, now));

  const buckets: Record<Bucket, Card[]> = { now: [], today: [], digest: [] };
  for (const card of cards) buckets[card.verdict.bucket].push(card);

  const meetings = judged
    .filter((j) => j.item.kind === 'meeting' && j.item.meeting)
    .sort((a, b) => a.item.meeting!.start.localeCompare(b.item.meeting!.start))
    .map(({ item, verdict }) => ({
      item,
      verdict,
      related: cards.filter((c) => c.keys.some((k) => item.keys.includes(k))),
    }));

  return { buckets, meetings, counts: { items: unique.length, cards: cards.length } };
}
