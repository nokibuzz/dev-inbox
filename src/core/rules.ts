import type { InboxItem } from './item.js';

export type Bucket = 'now' | 'today' | 'digest';
export const BUCKETS: Bucket[] = ['now', 'today', 'digest'];

export interface RuleContext {
  now: Date;
  /** Waiting longer than this goes to "now". */
  blockingHours: number;
  /** A meeting starting within this many minutes goes to "now". */
  meetingSoonMinutes: number;
}

export interface Verdict {
  bucket: Bucket;
  /** One sentence the user sees. Every item gets one: trust comes from the reason. */
  reason: string;
  ruleId: string;
  /** Position of the rule in the list; lower wins inside a bucket. */
  rank: number;
}

export interface Rule {
  id: string;
  bucket: Bucket;
  when: (item: InboxItem, ctx: RuleContext) => boolean;
  reason: (item: InboxItem, ctx: RuleContext) => string;
}

const hoursSince = (iso: string, now: Date) => (now.getTime() - new Date(iso).getTime()) / 3_600_000;
const minutesUntil = (iso: string, now: Date) => (new Date(iso).getTime() - now.getTime()) / 60_000;

export function duration(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)} days`;
}

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * Tier-0 rules, first match wins. Order is the product: "who waits on me" and "what of mine broke" first.
 * Later milestones append user rules (from the `n` key) before the default.
 */
export const DEFAULT_RULES: Rule[] = [
  {
    id: 'meeting-soon',
    bucket: 'now',
    when: (i, c) => i.kind === 'meeting' && !!i.meeting && minutesUntil(i.meeting.start, c.now) >= 0 && minutesUntil(i.meeting.start, c.now) <= c.meetingSoonMinutes,
    reason: (i, c) => `Starts in ${Math.round(minutesUntil(i.meeting!.start, c.now))} min`,
  },
  {
    id: 'my-ci-failed',
    bucket: 'now',
    when: (i) => i.kind === 'pipeline' && !!i.mine && i.status === 'failed',
    reason: (i) => `Your pipeline failed on ${i.ref ?? 'your branch'}`,
  },
  {
    id: 'blocking-someone',
    bucket: 'now',
    when: (i, c) => !!i.waiting && hoursSince(i.waiting.since, c.now) >= c.blockingHours,
    reason: (i, c) => `${i.waiting!.who} has been waiting ${duration(hoursSince(i.waiting!.since, c.now))} for your ${i.waiting!.for}`,
  },
  {
    id: 'urgent-assigned',
    bucket: 'now',
    when: (i) => i.kind === 'issue' && !!i.mine && ['Highest', 'Blocker', 'Critical'].includes(i.priority ?? ''),
    reason: (i) => `${i.priority} priority, assigned to you`,
  },
  {
    id: 'waiting-on-me',
    bucket: 'today',
    when: (i) => !!i.waiting,
    reason: (i, c) => `${i.waiting!.who} is waiting for your ${i.waiting!.for} (${duration(hoursSince(i.waiting!.since, c.now))})`,
  },
  {
    id: 'my-mr-conflict',
    bucket: 'today',
    when: (i) => i.kind === 'mr' && !!i.mine && i.status === 'conflict',
    reason: () => 'Your MR has merge conflicts',
  },
  {
    id: 'my-mr-ready',
    bucket: 'today',
    when: (i) => i.kind === 'mr' && !!i.mine && i.status === 'mergeable',
    reason: () => 'Approved and ready to merge',
  },
  {
    id: 'my-mr-no-reviewer',
    bucket: 'today',
    when: (i, c) => i.kind === 'mr' && !!i.mine && i.status === 'no-reviewer' && hoursSince(i.createdAt, c.now) >= 24,
    reason: (i, c) => `Your MR has had no reviewer for ${duration(hoursSince(i.createdAt, c.now))}`,
  },
  {
    id: 'meeting-today',
    bucket: 'today',
    when: (i, c) => i.kind === 'meeting' && !!i.meeting && minutesUntil(i.meeting.end, c.now) > 0,
    reason: (i) => `At ${clock(i.meeting!.start)}`,
  },
  {
    id: 'assigned-active',
    bucket: 'today',
    when: (i, c) => i.kind === 'issue' && !!i.mine && hoursSince(i.createdAt, c.now) <= 48 && i.status !== 'Done',
    reason: (i) => `Assigned to you, ${i.status ?? 'open'}`,
  },
  {
    id: 'default',
    bucket: 'digest',
    when: () => true,
    reason: (i) => (i.status === 'direct' ? `${i.author} wrote to you` : i.kind === 'mention' ? `${i.author ?? 'Someone'} mentioned you` : 'For later'),
  },
];

export function classify(item: InboxItem, ctx: RuleContext, rules: Rule[] = DEFAULT_RULES): Verdict {
  for (const [rank, rule] of rules.entries()) {
    if (rule.when(item, ctx)) return { bucket: rule.bucket, reason: rule.reason(item, ctx), ruleId: rule.id, rank };
  }
  throw new Error('rules must end with a catch-all');
}
