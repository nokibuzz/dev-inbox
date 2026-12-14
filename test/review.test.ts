import { describe, expect, it } from 'vitest';
import { refKey, type InboxItem } from '../src/core/item.js';
import { nudgeText, reviewMinutes, reviewQueue } from '../src/core/review.js';
import { triage } from '../src/core/triage.js';
import { sessionItems } from '../src/local/sessions.js';
import { agentOf } from '../src/sources/gitlab.js';
import { pollSource, type ConnectedSource } from '../src/sources/runner.js';
import { SqliteStore } from '../src/store/sqlite.js';

// All data is SYNTHETIC.
const t = (hhmm: string) => new Date(`2026-12-13T${hhmm}:00Z`);
const iso = (hhmm: string) => t(hhmm).toISOString();
const user = (username: string) => ({ username, name: username });

const review = (id: string, files: number | undefined, since: string, extra: Partial<InboxItem> = {}): InboxItem => ({
  id,
  source: 'gitlab',
  kind: 'review',
  title: `MR ${id}`,
  createdAt: since,
  url: `https://gitlab.example.com/${id}`,
  ref: `acme/x!${id}`,
  keys: [`mr:acme/x!${id}`],
  waiting: { who: 'ana.k', since, for: 'review' },
  mr: { files, ci: 'success' },
  ...extra,
});

describe('review loop', () => {
  it('knows agent-made MRs by branch prefix or bot author', () => {
    expect(agentOf({ source_branch: 'claude/pay-111-null', author: user('dev.user') })).toBe('Claude Code');
    expect(agentOf({ source_branch: 'codex/web-220', author: user('ana.k') })).toBe('Codex');
    expect(agentOf({ source_branch: 'fix/x', author: user('renovate[bot]') })).toBe('renovate[bot]');
    expect(agentOf({ source_branch: 'devbot/x', author: user('ana.k') }, { 'devbot/': 'Devbot' })).toBe('Devbot');
    expect(agentOf({ source_branch: 'ana.k/fix-login', author: user('ana.k') })).toBeUndefined();
  });

  it('says when an agent made the MR to review, with size and CI', () => {
    const v = triage([review('1', 4, iso('09:00'), { mr: { files: 4, ci: 'success', agent: 'Codex' } })], t('10:00'));
    expect(v.buckets.today[0]?.verdict).toMatchObject({ ruleId: 'agent-mr-review', reason: 'Codex MR to review · 4 files · CI passed' });
  });

  it('tells me when my MR waits for a reviewer, and writes the nudge', () => {
    const mine: InboxItem = {
      id: 'gitlab:mr:7',
      source: 'gitlab',
      kind: 'mr',
      mine: true,
      title: 'PAY-111: Handle a null currency',
      status: 'not_approved',
      createdAt: iso('08:00'),
      url: 'https://gitlab.example.com/acme/payments-api/-/merge_requests/23',
      ref: 'acme/payments-api!23',
      keys: ['mr:acme/payments-api!23'],
      mr: { files: 9, reviewers: ['marko.p'] },
    };
    const card = triage([{ ...mine, createdAt: '2026-12-12T08:00:00Z' }], t('10:00')).buckets.today[0]!;
    expect(card.verdict).toMatchObject({ ruleId: 'my-mr-waiting-review', reason: 'Waiting 26h for review by marko.p' });
    expect(nudgeText(card)).toBe(
      '@marko.p, could you take a look at acme/payments-api!23: "PAY-111: Handle a null currency" (9 files) when you have a moment? https://gitlab.example.com/acme/payments-api/-/merge_requests/23',
    );
  });

  it('orders the review queue: small first, then oldest, failing CI last', () => {
    const v = triage(
      [
        review('big', 30, iso('06:00')),
        review('small-new', 2, iso('09:30')),
        review('small-old', 2, iso('07:00')),
        review('red', 1, iso('05:00'), { mr: { files: 1, ci: 'failed' } }),
        review('unknown', undefined, iso('08:00')),
      ],
      t('10:00'),
    );
    const q = reviewQueue([...v.buckets.now, ...v.buckets.today, ...v.buckets.digest]);
    expect(q.map((e) => e.item.id)).toEqual(['small-old', 'small-new', 'unknown', 'big', 'red']);
    expect(reviewMinutes(review('x', 30, iso('06:00')))).toBe(60);
    expect(reviewMinutes(review('x', undefined, iso('06:00')))).toBe(15);
  });

  it('puts a finished local agent and its MR on one card through the branch name', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'pay', cwd: '/w/payments-api', state: 'done' }, t('09:00'));
    store.setChanges('claude-code:a', { for: store.sessions()[0]!.since, repo: true, branch: 'claude/pay-111-null-currency', files: 3, insertions: 10, deletions: 2, untracked: 0 });
    const mr: InboxItem = { ...review('23', 3, iso('09:05')), kind: 'mr', mine: true, waiting: undefined, keys: ['mr:acme/payments-api!23', 'ref:payments-api:claude/pay-111-null-currency'] };
    const v = triage([...sessionItems(store.sessions()), mr], t('09:10'));
    const cards = [...v.buckets.now, ...v.buckets.today, ...v.buckets.digest];
    expect(cards).toHaveLength(1);
    expect(cards[0]!.items.map(({ item }) => item.kind).sort()).toEqual(['agent', 'mr']);
    expect(refKey('acme/payments-api', 'main')).toBeUndefined();
    expect(refKey('acme/payments-api', 'fix')).toBeUndefined();
    // The same bot branch in two projects must not become one card (found in review).
    expect(refKey('acme/payments-api', 'renovate/spring-boot')).toBeUndefined();
    expect(refKey('acme/payments-api', 'feat/retry-kafka')).not.toBe(refKey('acme/checkout-web', 'feat/retry-kafka'));
  });

  it('does not fail the poll when an optional detail tool is missing', async () => {
    const adapter = {
      id: 'gl',
      type: 'test',
      async poll(ctx: Parameters<ConnectedSource['adapter']['poll']>[0]) {
        await ctx.call('get_merge_request', {}, { optional: true });
        const list = await ctx.call<number[]>('list', {});
        return (list ?? []).map((n) => review(String(n), 1, iso('09:00')));
      },
    };
    const conn = {
      client: undefined as never,
      close: async () => {},
      callJson: async <T,>(tool: string) => (tool === 'list' ? { value: [1] as T, bytes: 1 } : Promise.reject(new Error('Tool get_merge_request not found'))),
    };
    const r = await pollSource({ adapter, conn }, t('09:00'));
    expect(r.items).toHaveLength(1);
    expect(r.stats.errors).toEqual([]);
    expect(r.stats.notes).toEqual(['get_merge_request: Tool get_merge_request not found']);
  });
});
