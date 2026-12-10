import { describe, expect, it } from 'vitest';
import { issueKeys } from '../src/core/item.js';
import { getPath, renderDeep, renderTemplate } from '../src/core/path.js';
import { classify, DEFAULT_RULES } from '../src/core/rules.js';
import { triage } from '../src/core/triage.js';
import { hoursAgo, item, NOW } from './fixtures.js';

const ctx = { now: NOW, blockingHours: 24, meetingSoonMinutes: 15 };

describe('path and templates', () => {
  const data = { a: { b: 1 }, list: [{ n: 'x', p: { e: 'x@e' } }, { n: 'y', p: { e: 'y@e' } }], s: 'hi' };
  it('reads nested paths and maps arrays', () => {
    expect(getPath(data, 'a.b')).toBe(1);
    expect(getPath(data, 'list[].p.e')).toEqual(['x@e', 'y@e']);
    expect(getPath(data, 'missing.x')).toBeUndefined();
    expect(getPath(data, '')).toBe(data);
  });
  it('keeps raw values for whole templates and interpolates the rest', () => {
    expect(renderTemplate('{list[].n}', data)).toEqual(['x', 'y']);
    expect(renderTemplate('{s} there, {list[].n} and {nope}', data)).toBe('hi there, x, y and ');
    expect(renderDeep({ t: '{a.b}', nested: ['{s}'] }, data)).toEqual({ t: 1, nested: ['hi'] });
  });
});

describe('issueKeys', () => {
  it('finds Jira keys in titles and branches', () => {
    expect(issueKeys('PAY-101: fix', 'ANA/WEB-2-X')).toEqual(['issue:PAY-101', 'issue:WEB-2']);
    expect(issueKeys('no keys here, utf-8 too')).toEqual([]);
  });
});

describe('tier-0 rules', () => {
  const verdict = (i: Parameters<typeof classify>[0]) => classify(i, ctx);

  it('puts my red pipeline and a long wait in "now", with a reason', () => {
    expect(verdict(item({ id: 'p', kind: 'pipeline', mine: true, status: 'failed', ref: 'me/x' }))).toMatchObject({
      bucket: 'now',
      ruleId: 'my-ci-failed',
      reason: 'Your pipeline failed on me/x',
    });
    const v = verdict(item({ id: 'r', kind: 'review', waiting: { who: 'ana', since: hoursAgo(30), for: 'review' } }));
    expect(v).toMatchObject({ bucket: 'now', ruleId: 'blocking-someone', reason: 'ana has been waiting 30h for your review' });
  });

  it('puts a fresh wait in "today" and someone else\'s red pipeline in the digest', () => {
    expect(verdict(item({ id: 'r', kind: 'review', waiting: { who: 'ana', since: hoursAgo(2), for: 'review' } })).bucket).toBe('today');
    expect(verdict(item({ id: 'p', kind: 'pipeline', mine: false, status: 'failed' })).bucket).toBe('digest');
  });

  it('flags a meeting only shortly before it starts', () => {
    const meeting = (minutes: number) =>
      item({
        id: `m${minutes}`,
        kind: 'meeting',
        meeting: { start: new Date(NOW.getTime() + minutes * 60_000).toISOString(), end: new Date(NOW.getTime() + (minutes + 30) * 60_000).toISOString(), attendees: [] },
      });
    expect(verdict(meeting(10))).toMatchObject({ bucket: 'now', reason: 'Starts in 10 min' });
    expect(verdict(meeting(90)).bucket).toBe('today');
    expect(verdict(meeting(-60)).bucket).toBe('digest');
  });

  it('ends with a catch-all, so every item gets a verdict', () => {
    expect(DEFAULT_RULES.at(-1)?.id).toBe('default');
    expect(verdict(item({ id: 'x', kind: 'other' })).bucket).toBe('digest');
  });
});

describe('triage', () => {
  it('merges items that share a key, transitively, and leads with the most urgent one', () => {
    const items = [
      item({ id: 'issue', kind: 'issue', mine: true, status: 'In Progress', title: 'PAY-1 ticket', keys: ['issue:PAY-1'] }),
      item({ id: 'mr', kind: 'mr', mine: true, status: 'ci_must_pass', title: 'PAY-1: the MR', keys: ['issue:PAY-1', 'branch:p@me/pay-1'] }),
      item({ id: 'ci', kind: 'pipeline', mine: true, status: 'failed', title: 'Pipeline failed', keys: ['branch:p@me/pay-1'] }),
      item({ id: 'other', kind: 'mention', keys: ['issue:OTHER-9'] }),
    ];
    const t = triage(items, NOW);
    expect(t.counts).toEqual({ items: 4, cards: 2 });
    const [card] = t.buckets.now;
    expect(card?.lead.id).toBe('ci');
    expect(card?.title).toBe('PAY-1: the MR');
    expect(card?.items.map((i) => i.item.id).sort()).toEqual(['ci', 'issue', 'mr']);
  });

  it('keeps meetings out of cards but links them for prep', () => {
    const t = triage(
      [
        item({ id: 'bug', kind: 'issue', mine: true, priority: 'Highest', keys: ['issue:PAY-8'] }),
        item({ id: 'meet', kind: 'meeting', keys: ['issue:PAY-8'], meeting: { start: hoursAgo(-2), end: hoursAgo(-3), attendees: ['a'] } }),
      ],
      NOW,
    );
    expect(t.counts.cards).toBe(1);
    expect(t.meetings[0]?.related.map((c) => c.lead.id)).toEqual(['bug']);
  });

  it('drops duplicate ids', () => {
    expect(triage([item({ id: 'a', kind: 'other' }), item({ id: 'a', kind: 'other' })], NOW).counts.items).toBe(1);
  });
});
