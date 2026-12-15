import { describe, expect, it } from 'vitest';
import { dueBrief } from '../src/alerts.js';
import {
  doneActivity,
  eveningSummary,
  formatTimeline,
  inboxActivity,
  morningBrief,
  previousWorkday,
  sessionActivity,
  standupText,
  type Activity,
} from '../src/core/activity.js';
import { triage } from '../src/core/triage.js';
import type { Snapshot } from '../src/store/snapshot.js';
import { SqliteStore } from '../src/store/sqlite.js';
import { briefHandler } from '../src/commands/daemonHandlers.js';
import type { AppConfig } from '../src/config.js';

// All data is SYNTHETIC. Tests run with TZ=Europe/Belgrade (UTC+1 in December).
const at = (s: string) => new Date(s);

const snapshot: Snapshot = {
  at: '2026-12-14T08:00:00Z',
  synthetic: false,
  counts: { now: 2, today: 3, digest: 1, hidden: 0, items: 9 },
  cards: [
    { id: 'c1', bucket: 'now', kind: 'pipeline', reason: 'Your pipeline failed on fix/retry', rule: 'my-ci-failed', title: 'PAY-102: Retry Kafka producer', linked: [] },
    { id: 'c2', bucket: 'today', kind: 'review', reason: 'Ana K is waiting for your review (2h)', rule: 'waiting-on-me', title: 'AUTH-33: Rate limit', linked: [], mr: { files: 2, minutes: 11 } },
    { id: 'c3', bucket: 'today', kind: 'review', reason: 'Codex MR to review', rule: 'agent-mr-review', title: 'WEB-220: Retry banner', linked: [], mr: { files: 1, minutes: 8, agent: 'Codex' } },
    { id: 'c4', bucket: 'today', kind: 'mr', reason: 'Waiting 31h for review by marko.p', rule: 'my-mr-waiting-review', title: 'PAY-111: Null currency', linked: [] },
  ],
  meetings: [{ start: '2026-12-14T10:00:00Z', end: '2026-12-14T10:45:00Z', title: 'Design review', related: [] }],
  errors: [],
};

describe('daily flow', () => {
  it('keeps one activity row per agent session per day, with the latest changes', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'refunds', cwd: '/w/payments-api', state: 'done' }, at('2026-12-13T09:00:00Z'));
    for (const a of sessionActivity(store.sessions())) store.record(a, true);
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'refunds', cwd: '/w/payments-api', state: 'working' }, at('2026-12-13T09:05:00Z'));
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'refunds', cwd: '/w/payments-api', state: 'done' }, at('2026-12-13T09:30:00Z'));
    store.setChanges('claude-code:a', { for: store.sessions()[0]!.since, repo: true, branch: 'fix/refunds', files: 3, insertions: 40, deletions: 2, untracked: 0 });
    for (const a of sessionActivity(store.sessions())) store.record(a, true);
    const rows = store.activity(at('2026-12-13T00:00:00Z'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'agent', title: 'Claude Code in payments-api finished: refunds', detail: 'fix/refunds · 3 files +40 −2', at: '2026-12-13T09:30:00.000Z' });
    // The end of the default range is a 4-digit year: ISO strings compare as text in SQLite.
    expect(store.activity(at('2026-12-13T00:00:00Z'), at('2026-12-13T09:00:00Z'))).toEqual([]);
  });

  it('records merges, deploy outcomes and meetings from the inbox once, and done reviews as reviewed', () => {
    const merged = {
      id: 'gl:deploy:1',
      source: 'gl',
      kind: 'deploy' as const,
      title: 'PAY-99: Cache rates',
      createdAt: '2026-12-13T09:00:00Z',
      mine: true,
      status: 'success',
      ref: 'acme/payments-api!18',
      keys: ['mr:acme/payments-api!18'],
      deploy: { sha: 'a'.repeat(40), branch: 'main', mergedAt: '2026-12-13T09:00:00Z', pipeline: { status: 'success' as const, finishedAt: '2026-12-13T09:10:00Z' } },
    };
    const view = triage([merged], at('2026-12-13T09:15:00Z'));
    const cards = [...view.buckets.now, ...view.buckets.today, ...view.buckets.digest];
    const rows = inboxActivity(cards, []);
    expect(rows.map((r) => r.kind)).toContain('merged');
    const store = new SqliteStore(':memory:');
    for (const r of [...rows, ...rows]) store.record(r);
    expect(store.activity(at('2026-12-13T00:00:00Z')).filter((r) => r.kind === 'merged')).toHaveLength(1);

    const review = triage(
      [{ id: 'r', source: 'gl', kind: 'review', title: 'AUTH-33', ref: 'platform/auth!11', createdAt: '2026-12-13T08:00:00Z', keys: ['mr:platform/auth!11'], waiting: { who: 'ana.k', since: '2026-12-13T08:00:00Z', for: 'review' } }],
      at('2026-12-13T09:00:00Z'),
    ).buckets.today[0]!;
    expect(doneActivity(review, at('2026-12-13T09:30:00Z'))).toMatchObject({ kind: 'reviewed', title: 'Reviewed platform/auth!11' });
  });

  it('writes the standup from recorded data only', () => {
    const yesterday: Activity[] = [
      { key: 'a', at: '2026-12-11T10:00:00Z', kind: 'agent', title: 'Claude Code in payments-api finished: refunds', detail: 'fix/refunds · 3 files +40 −2' },
      { key: 'b', at: '2026-12-11T12:00:00Z', kind: 'merged', title: 'Merged PAY-99: Cache rates' },
      { key: 'c', at: '2026-12-11T13:00:00Z', kind: 'reviewed', title: 'Reviewed acme/x!4', detail: 'Bump Spring Boot' },
      { key: 'd', at: '2026-12-11T14:00:00Z', kind: 'meeting', title: 'Planning' },
    ];
    expect(standupText({ yesterday, snapshot, now: at('2026-12-14T08:05:00Z') })).toBe(
      [
        'Yesterday',
        '- Claude Code in payments-api finished: refunds (fix/refunds · 3 files +40 −2)',
        '- Merged PAY-99: Cache rates',
        '- Reviewed acme/x!4',
        '',
        'Today',
        '- PAY-102: Retry Kafka producer · Your pipeline failed on fix/retry',
        '- Review 2 MRs (about 19 min)',
        '- 11:00 Design review',
        '',
        'Blockers',
        '- PAY-111: Null currency · Waiting 31h for review by marko.p',
      ].join('\n'),
    );
    expect(standupText({ yesterday: [], now: at('2026-12-14T08:30:00Z') })).toContain('- Nothing recorded');
    // No "Blockers: None" without evidence (found in review).
    expect(standupText({ yesterday: [], now: at('2026-12-14T08:30:00Z') })).toContain('Blockers\n- Unknown: no inbox data yet');
    const failed = { ...snapshot, cards: [], errors: ['gitlab: HTTP 401'] };
    expect(standupText({ yesterday: [], snapshot: failed, now: at('2026-12-14T08:05:00Z') })).toContain('Blockers\n- None found, but could not read: gitlab');
    expect(standupText({ yesterday: [], snapshot, now: at('2026-12-14T08:30:00Z') })).toContain('(inbox data from 09:00: could not refresh)');
  });

  it('looks back to Friday on Monday', () => {
    const { from, to } = previousWorkday(at('2026-12-14T08:30:00Z')); // Monday
    expect(from.getDay()).toBe(5);
    expect(to.getDay()).toBe(1);
  });

  it('builds the morning brief and the evening summary, and sends each once a day', async () => {
    const b = morningBrief({ since: [{ key: 'x', at: '2026-12-13T20:00:00Z', kind: 'deployed', title: 'PAY-99' }], snapshot, now: at('2026-12-14T08:05:00Z') });
    expect(b.body).toBe('2 need you now · 3 today\n2 reviews waiting (about 19 min)\n1 meeting, first at 11:00\nSince yesterday: 1 deploy healthy');
    expect(eveningSummary({ today: [], snapshot, now: at('2026-12-14T17:00:00Z') }).body).toContain('Still open: PAY-102: Retry Kafka producer; PAY-111: Null currency');

    expect(dueBrief({ morning: '09:00' }, at('2026-12-14T08:30:00Z'))).toBe('morning'); // 09:30 local
    expect(dueBrief({ morning: '09:00' }, at('2026-12-14T07:30:00Z'))).toBeUndefined(); // 08:30 local
    expect(dueBrief({ morning: '09:00' }, at('2026-12-13T08:30:00Z'))).toBeUndefined(); // Sunday
    expect(dueBrief({ morning: '09:00', weekends: true }, at('2026-12-13T08:30:00Z'))).toBe('morning');

    const local = new SqliteStore(':memory:');
    const state = new SqliteStore(':memory:');
    state.saveSnapshot(snapshot);
    const handler = briefHandler({ sources: [], synthetic: false, pollSeconds: 60, alerts: { desktop: false, brief: { morning: '09:00' } } } as unknown as AppConfig)!;
    const sent: string[] = [];
    const send = async (alerts: Array<{ title: string; key: string }>) => {
      for (const a of alerts) if (local.claimOnce(a.key, at('2026-12-14T08:10:00Z'))) sent.push(a.title);
      return { alerts: [], sent: [], errors: [] };
    };
    const tick = { at: at('2026-12-14T08:10:00Z'), sessions: [] };
    await handler(tick as never, { local, state, config: {} as AppConfig, send: send as never, log: () => {} });
    await handler(tick as never, { local, state, config: {} as AppConfig, send: send as never, log: () => {} });
    expect(sent).toEqual(['Good morning: your day in Dev Inbox']);
  });

  it('shows the timeline up to now and says when nothing is recorded', () => {
    const rows: Activity[] = [
      { key: 'm', at: '2026-12-14T15:00:00Z', kind: 'meeting', title: 'Later meeting' },
      { key: 'a', at: '2026-12-14T08:00:00Z', kind: 'merged', title: 'Merged PAY-99' },
    ];
    expect(formatTimeline(rows, at('2026-12-14T09:00:00Z'), 'Today')).toBe('Today\n09:00  ⇢ Merged PAY-99');
    expect(formatTimeline([], at('2026-12-14T09:00:00Z'), 'Today')).toContain('nothing recorded yet');
  });
});
