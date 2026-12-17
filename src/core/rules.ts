import type { InboxItem } from './item.js';

export type Bucket = 'now' | 'today' | 'digest';
export const BUCKETS: Bucket[] = ['now', 'today', 'digest'];

export interface RuleContext {
  now: Date;
  /** Waiting longer than this goes to "now". */
  blockingHours: number;
  /** A meeting starting within this many minutes goes to "now". */
  meetingSoonMinutes: number;
  /** A passed pipeline with no deploy after this many minutes is worth a look. */
  deployStuckMinutes: number;
  /** False when no Argo CD source is set up: then "not deployed yet" means nothing. */
  deployTracking?: boolean;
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

/** " · 7 files · CI passed" for review decisions, when the source gave the detail. */
function mrSize(i: InboxItem): string {
  if (!i.mr) return '';
  const parts = [i.mr.files !== undefined ? `${i.mr.files} file${i.mr.files === 1 ? '' : 's'}` : '', i.mr.ci ? `CI ${CI_WORD[i.mr.ci] ?? i.mr.ci}` : ''].filter(Boolean);
  return parts.length ? ` · ${parts.join(' · ')}` : '';
}
const CI_WORD: Record<string, string> = { success: 'passed', failed: 'failed', running: 'running', pending: 'pending', canceled: 'canceled' };

const hoursSince = (iso: string, now: Date) => (now.getTime() - new Date(iso).getTime()) / 3_600_000;
const minutesUntil = (iso: string, now: Date) => (new Date(iso).getTime() - now.getTime()) / 60_000;

function runtime(i: InboxItem): string {
  const s = i.session;
  if (!s) return '?';
  return duration((new Date(s.since).getTime() - new Date(s.startedAt).getTime()) / 3_600_000);
}

export function duration(hours: number): string {
  if (hours < 1 / 60) return `${Math.max(1, Math.round(hours * 3600))}s`;
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)} days`;
}

const BAD_HEALTH = ['Degraded', 'Missing'];
/** "payments-api", or "payments-api (staging)" when there are several Argo CD instances. */
const appName = (a: { name: string; instance?: string }) => (a.instance ? `${a.name} (${a.instance})` : a.name);
const BAD_PHASE = ['Failed', 'Error'];
/** "OPS-70" if the title has a ticket key, else "!21" from the MR ref. */
const shortRef = (i: InboxItem) => /\b[A-Z][A-Z0-9]{1,9}-\d+\b/.exec(i.title)?.[0] ?? (i.ref?.match(/![0-9]+$/)?.[0] ?? i.title);

const where = (i: InboxItem) => i.session?.cwd?.split('/').filter(Boolean).pop() ?? 'unknown dir';
const toolName = (tool: string) => ({ 'claude-code': 'Claude Code', codex: 'Codex' })[tool] ?? tool;
const sinceH = (i: InboxItem, c: RuleContext) => hoursSince(i.session?.since ?? i.createdAt, c.now);

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const isTask = (i: InboxItem) => i.kind === 'task' && !!i.task;
const urgentTask = (i: InboxItem) => i.task?.priority === 'P1' || i.task?.severity === 'critical';
const dueToday = (i: InboxItem, c: RuleContext) => !!i.task?.due && sameDay(new Date(i.task.due), c.now);

/** "due 17:00", "due Fri 19 Dec", "due Fri 19 Dec 10:00": a date-only task has no time. */
export function dueText(i: InboxItem, now: Date): string {
  const t = i.task;
  if (!t?.due) return '';
  const d = new Date(t.due);
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  if (sameDay(d, now)) return t.dueDateOnly ? 'due today' : `due ${clock(t.due)}`;
  return t.dueDateOnly ? `due ${day}` : `due ${day} ${clock(t.due)}`;
}

/** " · P2 · high · goal: ship the refund fix": what the card adds after its reason. */
function taskTail(i: InboxItem): string {
  const t = i.task!;
  return [` · ${t.priority}`, t.severity ? ` · ${t.severity}` : '', t.goal ? ` · goal: ${t.goal}` : ''].join('');
}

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
    id: 'task-overdue',
    bucket: 'now',
    // A date-only task is due at the end of its day: it is overdue from the next morning.
    when: (i, c) => isTask(i) && !!i.task!.due && new Date(i.task!.due) < c.now,
    reason: (i, c) => `Your task is overdue by ${duration(-minutesUntil(i.task!.due!, c.now) / 60)}${taskTail(i)}`,
  },
  {
    id: 'task-due-soon',
    bucket: 'now',
    when: (i, c) => isTask(i) && !!i.task!.due && ((!i.task!.dueDateOnly && minutesUntil(i.task!.due, c.now) <= 60) || (urgentTask(i) && dueToday(i, c))),
    reason: (i, c) => `Your task is ${dueText(i, c.now)}${taskTail(i)}`,
  },
  {
    id: 'agent-needs-permission',
    bucket: 'now',
    when: (i) => i.kind === 'agent' && i.session?.state === 'waiting' && i.session.waitingFor === 'permission',
    reason: (i, c) => `${toolName(i.session!.tool)} in ${where(i)} needs your permission (${duration(sinceH(i, c))})`,
  },
  {
    id: 'agent-failed',
    bucket: 'now',
    when: (i, c) => i.kind === 'agent' && i.session?.state === 'failed' && sinceH(i, c) <= 4,
    reason: (i, c) => `${toolName(i.session!.tool)} in ${where(i)} stopped with an error (${duration(sinceH(i, c))} ago)`,
  },
  {
    id: 'job-failed',
    bucket: 'now',
    when: (i, c) => i.kind === 'job' && i.session?.state === 'failed' && i.session.exitCode !== 130 && sinceH(i, c) <= 1,
    reason: (i) => `\`${i.session!.command}\` failed (exit ${i.session!.exitCode ?? '?'}) after ${runtime(i)}`,
  },
  {
    id: 'deploy-pipeline-failed',
    bucket: 'now',
    when: (i) => i.kind === 'deploy' && i.deploy?.pipeline?.status === 'failed',
    reason: (i) => `Pipeline on ${i.deploy!.branch} failed after you merged ${shortRef(i)}`,
  },
  {
    id: 'health-problem',
    bucket: 'now',
    when: (i) => i.kind === 'health' && i.health?.state === 'problem',
    reason: (i) => `${i.health!.target} after your deploy: ${i.health!.headline}`,
  },
  {
    id: 'deploy-unhealthy',
    bucket: 'now',
    when: (i) => i.kind === 'deploy' && !!i.deploy?.app && (BAD_HEALTH.includes(i.deploy.app.health) || BAD_PHASE.includes(i.deploy.app.phase ?? '')),
    reason: (i) => {
      const a = i.deploy!.app!;
      return BAD_PHASE.includes(a.phase ?? '') ? `Sync of ${appName(a)} failed for your change` : `${appName(a)} is ${a.health} after your deploy`;
    },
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
    reason: (i, c) => `${i.waiting!.who} has been waiting ${duration(hoursSince(i.waiting!.since, c.now))} for your ${i.waiting!.for}${mrSize(i)}`,
  },
  {
    id: 'urgent-assigned',
    bucket: 'now',
    when: (i) => i.kind === 'issue' && !!i.mine && ['Highest', 'Blocker', 'Critical'].includes(i.priority ?? ''),
    reason: (i) => `${i.priority} priority, assigned to you${i.project && i.project !== i.ref?.split('-')[0] ? ` · ${i.project}` : ''}`,
  },
  {
    id: 'agent-mr-review',
    bucket: 'today',
    when: (i) => i.kind === 'review' && !!i.mr?.agent && !i.mr.draft && i.mr.ci !== 'failed',
    reason: (i) => `${i.mr!.agent} MR to review${mrSize(i)}`,
  },
  {
    id: 'waiting-on-me',
    bucket: 'today',
    when: (i) => !!i.waiting,
    reason: (i, c) => `${i.waiting!.who} is waiting for your ${i.waiting!.for} (${duration(hoursSince(i.waiting!.since, c.now))})${mrSize(i)}`,
  },
  {
    id: 'agent-waiting',
    bucket: 'today',
    when: (i, c) => i.kind === 'agent' && (i.session?.state === 'waiting' || (i.session?.state === 'done' && sinceH(i, c) <= 2)),
    reason: (i, c) =>
      i.session!.state === 'done'
        ? `${toolName(i.session!.tool)} finished in ${where(i)}, your turn (${duration(sinceH(i, c))} ago)`
        : `${toolName(i.session!.tool)} in ${where(i)} is waiting for you (${duration(sinceH(i, c))})`,
  },
  {
    id: 'job-interrupted',
    bucket: 'digest',
    when: (i) => i.kind === 'job' && i.session?.state === 'failed' && i.session.exitCode === 130,
    reason: (i) => `\`${i.session!.command}\` was interrupted (Ctrl+C) after ${runtime(i)}`,
  },
  {
    id: 'job-failed-earlier',
    bucket: 'today',
    when: (i) => i.kind === 'job' && i.session?.state === 'failed',
    reason: (i, c) => `\`${i.session!.command}\` failed (exit ${i.session!.exitCode ?? '?'}) ${duration(sinceH(i, c))} ago`,
  },
  {
    id: 'job-done',
    bucket: 'digest',
    when: (i) => i.kind === 'job' && i.session?.state === 'done',
    reason: (i) => `\`${i.session!.command}\` finished in ${runtime(i)}`,
  },
  {
    id: 'agent-idle',
    bucket: 'digest',
    when: (i) => i.kind === 'agent',
    reason: (i, c) => `${toolName(i.session!.tool)} in ${where(i)} finished ${duration(sinceH(i, c))} ago`,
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
    id: 'my-agent-mr',
    bucket: 'today',
    when: (i) => i.kind === 'mr' && !!i.mine && !!i.mr?.agent && (i.mr.reviewers?.length ?? 0) === 0 && !i.mr.draft,
    reason: (i) => `${i.mr!.agent} opened this for you: check it, then ask a reviewer${mrSize(i)}`,
  },
  {
    id: 'my-mr-waiting-review',
    bucket: 'today',
    when: (i, c) =>
      i.kind === 'mr' && !!i.mine && (i.mr?.reviewers?.length ?? 0) > 0 && ['not_approved', 'requested_changes', 'approvals_syncing'].includes(i.status ?? '') && hoursSince(i.createdAt, c.now) >= c.blockingHours,
    reason: (i, c) => `Waiting ${duration(hoursSince(i.createdAt, c.now))} for review by ${i.mr!.reviewers!.join(', ')}`,
  },
  {
    id: 'my-mr-no-reviewer',
    bucket: 'today',
    when: (i, c) => i.kind === 'mr' && !!i.mine && i.status === 'no-reviewer' && hoursSince(i.createdAt, c.now) >= 24,
    reason: (i, c) => `Your MR has had no reviewer for ${duration(hoursSince(i.createdAt, c.now))}`,
  },
  {
    id: 'deploy-stuck',
    bucket: 'today',
    when: (i, c) =>
      i.kind === 'deploy' &&
      c.deployTracking !== false &&
      !i.deploy?.app &&
      i.deploy?.pipeline?.status === 'success' &&
      !!i.deploy.pipeline.finishedAt &&
      -minutesUntil(i.deploy.pipeline.finishedAt, c.now) >= c.deployStuckMinutes,
    reason: (i, c) => `Not deployed ${duration(-minutesUntil(i.deploy!.pipeline!.finishedAt!, c.now) / 60)} after the pipeline passed`,
  },
  {
    id: 'health-unknown',
    bucket: 'today',
    when: (i) => i.kind === 'health' && i.health?.state === 'unknown',
    reason: (i) => `Could not check ${i.health!.target} after your deploy: check needed`,
  },
  {
    id: 'health-watching',
    bucket: 'digest',
    when: (i) => i.kind === 'health' && i.health?.state === 'watching',
    reason: (i) => `Watching ${i.health!.target} after your deploy${i.health!.samples ? `: ${i.health!.headline}` : ''}`,
  },
  {
    id: 'health-ok',
    bucket: 'digest',
    when: (i) => i.kind === 'health' && i.health?.state === 'ok',
    reason: (i) => `${i.health!.target} healthy after your deploy: ${i.health!.headline}`,
  },
  {
    id: 'deploy-healthy',
    bucket: 'digest',
    when: (i) => i.kind === 'deploy' && i.deploy?.app?.health === 'Healthy' && i.deploy.app.sync === 'Synced',
    reason: (i) => `Deployed and healthy on ${appName(i.deploy!.app!)}`,
  },
  {
    id: 'deploy-in-progress',
    bucket: 'digest',
    when: (i) => i.kind === 'deploy',
    reason: (i, c) =>
      i.deploy?.app
        ? `Deploying to ${appName(i.deploy.app)} (${i.deploy.app.health})`
        : !i.deploy?.pipeline
          ? `Merged into ${i.deploy?.branch ?? 'target'}, no pipeline yet`
          : i.deploy.pipeline.status === 'success'
            ? c.deployTracking === false
              ? `Pipeline passed on ${i.deploy.branch}`
              : 'Pipeline passed, waiting for Argo CD'
            : `Pipeline ${i.deploy.pipeline.status} on ${i.deploy.branch}`,
  },
  {
    id: 'app-unhealthy',
    bucket: 'digest',
    when: (i) => i.kind === 'app' && !!i.app && (BAD_HEALTH.includes(i.app.health) || i.app.sync === 'OutOfSync'),
    reason: (i) => `${appName(i.app!)} is ${i.app!.health}, ${i.app!.sync}`,
  },
  {
    id: 'task-today',
    bucket: 'today',
    when: (i, c) => isTask(i) && (dueToday(i, c) || (!i.task!.due && (urgentTask(i) || i.task!.priority === 'P2' || i.task!.severity === 'high'))),
    reason: (i, c) => `Your task${i.task!.due ? `, ${dueText(i, c.now)}` : ''}${taskTail(i)}`,
  },
  {
    id: 'task-open',
    bucket: 'digest',
    when: (i) => isTask(i),
    reason: (i, c) => `Your task${i.task!.due ? `, ${dueText(i, c.now)}` : ''}${taskTail(i)}`,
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
    // project is the board ("Spring board") when the source knows it, else the ticket prefix.
    reason: (i) => `Assigned to you, ${i.status ?? 'open'}${i.project && i.project !== i.ref?.split('-')[0] ? ` · ${i.project}` : ''}`,
  },
  {
    id: 'unread-mail-important',
    bucket: 'today',
    when: (i) => i.kind === 'mention' && !!i.labels?.includes('mail') && i.priority === 'high',
    reason: (i) => `Important unread mail from ${i.author ?? 'someone'}`,
  },
  {
    id: 'unread-mail',
    bucket: 'digest',
    when: (i) => i.kind === 'mention' && !!i.labels?.includes('mail'),
    reason: (i) => `Unread mail from ${i.author ?? 'someone'}`,
  },
  {
    id: 'team-board',
    bucket: 'digest',
    when: (i) => !!i.labels?.includes('board') && !i.mine,
    reason: (i) => `On the board${i.project ? ` (${i.project})` : ''}: ${i.status ?? 'open'}${i.author ? ` · ${i.author}` : ''}`,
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
