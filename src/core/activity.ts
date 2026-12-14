import { formatChanges } from '../local/changes.js';
import type { SessionRow } from '../local/sessions.js';
import type { Snapshot, SnapshotCard } from '../store/snapshot.js';
import type { Card } from './triage.js';

/**
 * The activity log (wave 4): what happened, recorded when Dev Inbox saw it. Tier 0: the timeline,
 * the standup and the daily briefs are built from these rows and the saved snapshot, no model.
 * Rows are small (a title and one line of detail) and are kept 30 days.
 */
export type ActivityKind = 'agent' | 'job' | 'merged' | 'deployed' | 'deploy-problem' | 'done' | 'reviewed' | 'meeting' | 'health';

export interface Activity {
  /** One row per thing: a new sighting of the same key replaces (sessions) or is ignored (the rest). */
  key: string;
  at: string;
  kind: ActivityKind;
  title: string;
  detail?: string;
  ref?: string;
  url?: string;
  project?: string;
}

export interface ActivitySink {
  record(a: Activity, replace?: boolean): void;
}

const day = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const project = (cwd?: string) => cwd?.split('/').filter(Boolean).pop();

/**
 * Finished agent turns and jobs. One row per agent session per day (an agent stops after every
 * turn: one row each would bury the day), updated with the latest outcome and uncommitted changes.
 */
export function sessionActivity(sessions: SessionRow[]): Activity[] {
  return sessions
    .filter((s) => s.state === 'done' || s.state === 'failed')
    .map((s) => {
      const where = project(s.cwd);
      const changes = s.changes ? formatChanges(s.changes) : undefined;
      if (s.kind === 'job') {
        return {
          key: `session:${s.id}`,
          at: s.since,
          kind: 'job' as const,
          title: `\`${s.command ?? s.title}\` ${s.state === 'failed' ? `failed${s.exitCode !== undefined ? ` (exit ${s.exitCode})` : ''}` : 'finished'}`,
          project: where,
        };
      }
      return {
        key: `session:${s.id}:${day(s.since)}`,
        at: s.since,
        kind: 'agent' as const,
        title: `${s.tool === 'codex' ? 'Codex' : 'Claude Code'}${where ? ` in ${where}` : ''} ${s.state === 'failed' ? 'failed' : 'finished'}${s.title && s.title !== where ? `: ${s.title}` : ''}`,
        detail: changes ?? s.detail,
        project: where,
      };
    });
}

/** Merges, deploy outcomes and today's meetings, from a triaged view. Each is recorded once. */
export function inboxActivity(cards: Card[], meetings: Card['items'][number]['item'][]): Activity[] {
  const out: Activity[] = [];
  for (const card of cards) {
    for (const { item } of card.items) {
      if (item.kind === 'deploy' && item.deploy?.mergedAt) {
        out.push({ key: `merged:${item.ref ?? item.id}`, at: item.deploy.mergedAt, kind: 'merged', title: `Merged ${item.title}`, ref: item.ref, url: item.url, project: item.project });
      }
    }
    const rule = card.verdict.ruleId;
    if (rule === 'deploy-healthy') out.push({ key: `deployed:${card.id}`, at: card.lead.createdAt, kind: 'deployed', title: card.title, detail: card.verdict.reason, ref: card.lead.ref, url: card.lead.url });
    if (rule === 'deploy-unhealthy' || rule === 'deploy-pipeline-failed')
      out.push({ key: `deploy-problem:${card.id}:${rule}`, at: card.lead.createdAt, kind: 'deploy-problem', title: card.title, detail: card.verdict.reason, ref: card.lead.ref, url: card.lead.url });
  }
  for (const m of meetings) {
    if (m.meeting) out.push({ key: `meeting:${m.id}`, at: m.meeting.start, kind: 'meeting', title: m.title, detail: `${clock(m.meeting.start)}–${clock(m.meeting.end)}` });
  }
  return out;
}

/** Records merges, deploy outcomes and meetings from a view, hidden cards included (done ≠ did not happen). */
export function recordView(sink: ActivitySink, view: { buckets: Record<'now' | 'today' | 'digest', Card[]>; meetings: Array<{ item: Card['items'][number]['item'] }>; hidden?: Array<{ card: Card }> }): void {
  const cards = [...view.buckets.now, ...view.buckets.today, ...view.buckets.digest, ...(view.hidden ?? []).map((h) => h.card)];
  for (const a of inboxActivity(cards, view.meetings.map((m) => m.item))) sink.record(a);
}

/** What the user marked done in the inbox. A review marked done reads as "Reviewed". */
export function doneActivity(card: Card, now: Date): Activity {
  const review = card.lead.kind === 'review' || card.lead.kind === 'approval';
  return {
    key: `done:${card.id}:${now.toISOString()}`,
    at: now.toISOString(),
    kind: review ? 'reviewed' : 'done',
    title: review ? `Reviewed ${card.lead.ref ?? card.title}` : `Done: ${card.title}`,
    detail: review ? card.title : card.verdict.reason,
    ref: card.lead.ref,
    url: card.lead.url,
  };
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const ICON: Record<ActivityKind, string> = {
  agent: '●',
  job: '▸',
  merged: '⇢',
  deployed: '✓',
  'deploy-problem': '▲',
  done: '✓',
  reviewed: '✓',
  meeting: '◷',
  health: '♥',
};

/** Rows up to `now`, oldest first: meetings later today are not activity yet. */
export function timelineRows(rows: Activity[], now: Date): Activity[] {
  return rows.filter((r) => Date.parse(r.at) <= now.getTime()).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export function formatTimeline(rows: Activity[], now: Date, label: string): string {
  const shown = timelineRows(rows, now);
  if (!shown.length) return `${label}: nothing recorded yet. Dev Inbox records while the inbox or the daemon runs.`;
  return [label, ...shown.map((r) => `${clock(r.at)}  ${ICON[r.kind]} ${r.title}${r.detail ? ` · ${r.detail}` : ''}`)].join('\n');
}

/** The start of the previous working day (Monday looks back to Friday), local time. */
export function previousWorkday(now: Date): { from: Date; to: Date } {
  const to = new Date(now);
  to.setHours(0, 0, 0, 0);
  const from = new Date(to);
  do from.setDate(from.getDate() - 1);
  while (from.getDay() === 0 || from.getDay() === 6);
  // Weekend work counts too: the window runs from that workday's start to today's start.
  return { from, to };
}

export function startOfDay(now: Date): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

const BLOCKER_RULES = new Set(['my-mr-waiting-review', 'my-mr-no-reviewer', 'deploy-unhealthy', 'deploy-pipeline-failed', 'deploy-stuck', 'health-problem']);
const MINE_RULES = new Set(['my-ci-failed', 'my-mr-conflict', 'my-mr-ready', 'my-agent-mr', 'urgent-assigned', 'agent-failed']);
const reviewCard = (c: SnapshotCard) => c.kind === 'review' || (c.kind === 'approval' && !!c.mr);

/**
 * How sure an empty list is: "None" only when the inbox data is there and every source was read.
 * Without data, or with a source that failed, the text says so instead of "all clear".
 */
function emptyText(s: Snapshot | undefined, none: string): string {
  if (!s) return 'Unknown: no inbox data yet (open the inbox once, or run the daemon)';
  const failed = [...new Set(s.errors.map((e) => e.split(':')[0]!.trim()))];
  return failed.length ? `${none} found, but could not read: ${failed.join(', ')}` : none;
}

/** "(inbox data from 08:10)" when the snapshot is not from the last 10 minutes. */
function staleNote(s: Snapshot | undefined, now: Date): string[] {
  return s && now.getTime() - Date.parse(s.at) > 10 * 60_000 ? [`(inbox data from ${clock(s.at)}: could not refresh)`] : [];
}

/** "Yesterday / Today / Blockers", ready to paste in the team channel. Every line comes from recorded data. */
export function standupText(input: { yesterday: Activity[]; snapshot?: Snapshot; now: Date }): string {
  const did = summarizeActivity(input.yesterday);
  const cards = input.snapshot?.cards ?? [];
  const reviews = cards.filter(reviewCard);
  const minutes = reviews.reduce((n, c) => n + (c.mr?.minutes ?? 15), 0);
  const today = [
    ...cards.filter((c) => MINE_RULES.has(c.rule)).map((c) => `${c.title} · ${c.reason}`),
    ...(reviews.length ? [`Review ${reviews.length} MR${reviews.length === 1 ? '' : 's'} (about ${minutes} min)`] : []),
    ...(input.snapshot?.meetings ?? []).filter((m) => sameDay(m.start, input.now)).map((m) => `${clock(m.start)} ${m.title}`),
  ];
  const blockers = cards.filter((c) => BLOCKER_RULES.has(c.rule)).map((c) => `${c.title} · ${c.reason}`);
  const section = (title: string, lines: string[], empty: string) => [title, ...(lines.length ? lines.map((l) => `- ${l}`) : [`- ${empty}`])].join('\n');
  return [
    ...(input.snapshot?.synthetic ? ['(SYNTHETIC demo data)'] : []),
    ...staleNote(input.snapshot, input.now),
    section('Yesterday', did, 'Nothing recorded (Dev Inbox records while the inbox or the daemon runs)'),
    section('Today', today, emptyText(input.snapshot, 'No open items')),
    section('Blockers', blockers, emptyText(input.snapshot, 'None')),
  ].join('\n\n');
}

const sameDay = (iso: string, now: Date) => new Date(iso).toDateString() === now.toDateString();

/** One line per finished thing, meetings left out (the standup is about work). */
export function summarizeActivity(rows: Activity[]): string[] {
  return rows
    .filter((r) => r.kind !== 'meeting')
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((r) => `${r.title}${r.detail && r.kind !== 'reviewed' ? ` (${r.detail})` : ''}`);
}

export interface Brief {
  title: string;
  body: string;
}

/** The morning brief: what waits today and what happened since yesterday evening. */
export function morningBrief(input: { since: Activity[]; snapshot?: Snapshot; now: Date }): Brief {
  const s = input.snapshot;
  const reviews = (s?.cards ?? []).filter(reviewCard);
  const minutes = reviews.reduce((n, c) => n + (c.mr?.minutes ?? 15), 0);
  const meetings = (s?.meetings ?? []).filter((m) => sameDay(m.start, input.now) && Date.parse(m.end) > input.now.getTime());
  const overnight = counts(input.since);
  const lines = [
    s ? `${s.counts.now} need you now · ${s.counts.today} today` : 'No inbox data yet',
    reviews.length ? `${reviews.length} review${reviews.length === 1 ? '' : 's'} waiting (about ${minutes} min)` : '',
    meetings.length ? `${meetings.length} meeting${meetings.length === 1 ? '' : 's'}, first at ${clock(meetings[0]!.start)}` : 'No meetings left today',
    overnight ? `Since yesterday: ${overnight}` : '',
    s?.errors.length ? `Could not read: ${[...new Set(s.errors.map((e) => e.split(':')[0]!.trim()))].join(', ')}` : '',
  ].filter(Boolean);
  return { title: `${s?.synthetic ? '[SYNTHETIC] ' : ''}Good morning: your day in Dev Inbox`, body: lines.join('\n') };
}

/** The end-of-day summary: what got done today and what is still open. */
export function eveningSummary(input: { today: Activity[]; snapshot?: Snapshot; now: Date }): Brief {
  const s = input.snapshot;
  const open = (s?.cards ?? []).filter((c) => c.bucket === 'now' || BLOCKER_RULES.has(c.rule));
  const done = counts(input.today);
  const lines = [
    done ? `Today: ${done}` : 'Today: nothing recorded',
    open.length ? `Still open: ${open.slice(0, 3).map((c) => c.title).join('; ')}${open.length > 3 ? ` and ${open.length - 3} more` : ''}` : emptyText(s, 'Nothing urgent'),
  ];
  return { title: `${s?.synthetic ? '[SYNTHETIC] ' : ''}End of day in Dev Inbox`, body: lines.join('\n') };
}

function counts(rows: Activity[]): string {
  const n = (k: ActivityKind) => rows.filter((r) => r.kind === k).length;
  const parts: Array<[number, string, string]> = [
    [n('agent'), 'agent session', 'agent sessions'],
    [n('merged'), 'MR merged', 'MRs merged'],
    [n('deployed'), 'deploy healthy', 'deploys healthy'],
    [n('deploy-problem'), 'deploy problem', 'deploy problems'],
    [n('reviewed'), 'review done', 'reviews done'],
    [n('done'), 'item done', 'items done'],
    [n('job'), 'job', 'jobs'],
  ];
  return parts
    .filter(([c]) => c > 0)
    .map(([c, one, many]) => `${c} ${c === 1 ? one : many}`)
    .join(', ');
}
