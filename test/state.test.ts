import { describe, expect, it } from 'vitest';
import { linkDeploys } from '../src/core/deploys.js';
import { shaKey } from '../src/core/item.js';
import { personKey, resolvePeople } from '../src/core/people.js';
import { classify, DEFAULT_RULES } from '../src/core/rules.js';
import { triage } from '../src/core/triage.js';
import { appShas } from '../src/sources/argocd.js';
import { fromPipeline, mergeSha } from '../src/sources/gitlab.js';
import { SqliteStore } from '../src/store/sqlite.js';
import { applyState, fingerprint, MemoryStore, snoozeUntil, stateFor } from '../src/store/state.js';
import { generateArgocd } from '../src/synthetic/argocdData.js';
import { generateGitlab } from '../src/synthetic/gitlabData.js';
import { hoursAgo, item, NOW } from './fixtures.js';

const ctx = { now: NOW, blockingHours: 24, meetingSoonMinutes: 15, deployStuckMinutes: 30 };
const SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const deploy = (extra: Partial<NonNullable<Parameters<typeof item>[0]['deploy']>> = {}) =>
  item({ id: 'd', kind: 'deploy', mine: true, title: 'PAY-9: x', ref: 'a/b!9', keys: [shaKey(SHA)], deploy: { sha: SHA, branch: 'main', mergedAt: hoursAgo(1), ...extra } });
const app = (health: string, shas: string[], sync = 'Synced') =>
  item({ id: `app-${health}`, kind: 'app', keys: shas.map(shaKey), app: { name: 'pay-prod', health, sync, shas } });

describe('deploy follow-through', () => {
  it('matches a merge to an app by sync revision or SHA-like image tag', () => {
    const [linked] = linkDeploys([deploy(), app('Degraded', ['abcdef12'])]);
    expect(linked?.deploy?.app?.name).toBe('pay-prod');
    expect(linkDeploys([deploy(), app('Degraded', ['0000000'])])[0]?.deploy?.app).toBeUndefined();
  });

  it('drops healthy apps unrelated to my changes, keeps linked and unhealthy ones', () => {
    const out = linkDeploys([deploy(), app('Healthy', ['abcdef1']), { ...app('Healthy', ['1111111']), id: 'other' }, app('Degraded', ['2222222'])]);
    expect(out.map((i) => i.id)).toEqual(['d', 'app-Healthy', 'app-Degraded']);
  });

  it('reads image tags and revisions as SHAs, ignoring version tags', () => {
    const [payments] = generateArgocd(NOW);
    expect(appShas(payments!)).toHaveLength(2);
    expect(appShas({ ...payments!, status: { ...payments!.status, summary: { images: ['x/y:1.4.2', 'x/z@sha256:abc', 'x/w:deadbeef'] } } })).toContain('deadbeef');
    expect(appShas({ ...payments!, status: { ...payments!.status, summary: { images: ['x/y:1.4.2'] } } })).not.toContain('1.4.2');
  });

  it('falls back to the squash commit, then the head SHA, when there is no merge commit', () => {
    const mrs = generateGitlab({ seed: 42, now: NOW }).mergeRequests;
    const squash = mrs.find((m) => m.iid === 19)!;
    expect(squash.merge_commit_sha).toBeNull();
    expect(mergeSha(squash)).toBe(squash.squash_commit_sha);
    expect(mergeSha({ ...squash, squash_commit_sha: null })).toBe(squash.sha);
    expect(mergeSha({ ...squash, squash_commit_sha: null, merged_at: null })).toBeNull();
  });

  it('never merges two changes just because both ran on main', () => {
    const me = { username: 'me', name: 'me' };
    const p = (id: number, sha: string) =>
      fromPipeline('gitlab', { id, project_id: 1, status: 'failed', ref: 'main', sha, web_url: `https://gitlab.example.com/a/b/-/pipelines/${id}`, user: me, created_at: hoursAgo(1), updated_at: hoursAgo(1) }, me);
    expect(triage([p(1, 'aaaaaaa1'), p(2, 'bbbbbbb2')], NOW).counts.cards).toBe(2);
    expect(p(1, 'aaaaaaa1').keys).toEqual([shaKey('aaaaaaa1')]);
  });

  it('classifies each stage', () => {
    const v = (i: ReturnType<typeof deploy>) => classify(i, ctx, DEFAULT_RULES);
    expect(v(deploy({ pipeline: { status: 'failed' } }))).toMatchObject({ bucket: 'now', reason: 'Pipeline on main failed after you merged PAY-9' });
    expect(v(deploy({ pipeline: { status: 'success' }, app: { name: 'p', health: 'Degraded', sync: 'Synced', shas: [] } })).ruleId).toBe('deploy-unhealthy');
    expect(v(deploy({ pipeline: { status: 'success' }, app: { name: 'p', health: 'Healthy', sync: 'Synced', phase: 'Failed', shas: [] } })).reason).toBe('Sync of p failed for your change');
    expect(v(deploy({ pipeline: { status: 'success', finishedAt: hoursAgo(1) } })).ruleId).toBe('deploy-stuck');
    expect(v(deploy({ pipeline: { status: 'success', finishedAt: hoursAgo(0.2) } }))).toMatchObject({ bucket: 'digest', reason: 'Pipeline passed, waiting for Argo CD' });
    expect(v(deploy({ pipeline: { status: 'success' }, app: { name: 'p', health: 'Healthy', sync: 'Synced', shas: [] } })).ruleId).toBe('deploy-healthy');
    expect(v(deploy({ pipeline: { status: 'running' } })).reason).toBe('Pipeline running on main');
  });
});

describe('people', () => {
  it('unifies names across tools and prefers configured names', () => {
    expect(personKey('Marko P')).toBe(personKey('marko.p'));
    expect(personKey('marko.p@example.com')).toBe('markop');
    const items = [
      item({ id: '1', kind: 'review', author: 'marko.p', waiting: { who: 'marko.p', since: hoursAgo(1), for: 'review' } }),
      item({ id: '2', kind: 'approval', author: 'Marko P' }),
      item({ id: '3', kind: 'mention', author: 'jsmith' }),
    ];
    expect(resolvePeople(items).map((i) => i.author)).toEqual(['Marko P', 'Marko P', 'jsmith']);
    expect(resolvePeople(items)[0]?.waiting?.who).toBe('Marko P');
    expect(resolvePeople(items, [{ name: 'John Smith', aliases: ['jsmith'] }])[2]?.author).toBe('John Smith');
  });
});

describe('done and snooze', () => {
  const base = [item({ id: 'ci', kind: 'pipeline', mine: true, status: 'failed', keys: ['branch:a@x'] })];
  const view = (items = base) => triage(items, NOW);

  it('hides a done card until it changes, then brings it back marked', () => {
    const store = new MemoryStore();
    const card = view().buckets.now[0]!;
    store.set(stateFor(card, 'done', NOW));
    const hidden = applyState(view(), store.list(), NOW);
    expect(hidden.buckets.now).toEqual([]);
    expect(hidden.hidden.map((h) => h.why)).toEqual(['done']);

    const changed = [...base, item({ id: 'ci2', kind: 'pipeline', mine: true, status: 'failed', keys: ['branch:a@x'] })];
    const back = applyState(view(changed), store.list(), NOW);
    expect(back.buckets.now).toHaveLength(1);
    expect(back.resurfaced.has(back.buckets.now[0]!.id)).toBe(true);
  });

  it('hides a snoozed card until the time, unless it changes and becomes urgent', () => {
    const store = new MemoryStore();
    const quiet = [item({ id: 'm', kind: 'mention', keys: ['issue:X-1'] })];
    store.set(stateFor(view(quiet).buckets.digest[0]!, 'snoozed', NOW, snoozeUntil('hours', NOW)));
    expect(applyState(view(quiet), store.list(), NOW).hidden[0]?.why).toMatch(/^snoozed until \d\d:\d\d$/);
    expect(applyState(view(quiet), store.list(), new Date(NOW.getTime() + 3 * 3_600_000)).hidden).toEqual([]);
    const urgent = [...quiet, item({ id: 'bug', kind: 'issue', mine: true, priority: 'Highest', keys: ['issue:X-1'] })];
    expect(applyState(view(urgent), store.list(), NOW).buckets.now).toHaveLength(1);
  });

  it('snoozes until tomorrow 09:00 local time', () => {
    const t = snoozeUntil('tomorrow', NOW);
    expect([t.getDate() - NOW.getDate(), t.getHours(), t.getMinutes()]).toEqual([1, 9, 0]);
  });

  it('fingerprints content, not order', () => {
    const items = [item({ id: 'a', kind: 'mr', mine: true, status: 'conflict', keys: ['k'] }), item({ id: 'b', kind: 'issue', keys: ['k'] })];
    expect(fingerprint(triage(items, NOW).buckets.today[0]!)).toBe(fingerprint(triage([...items].reverse(), NOW).buckets.today[0]!));
  });
});

describe('SqliteStore', () => {
  it('round-trips state, clears it, prunes old rows and logs polls', () => {
    const store = new SqliteStore(':memory:');
    const card = triage([item({ id: 'x', kind: 'mention', keys: ['issue:A-1'] })], NOW).buckets.digest[0]!;
    store.set(stateFor(card, 'snoozed', NOW, snoozeUntil('hours', NOW)));
    expect(store.list()).toEqual([stateFor(card, 'snoozed', NOW, snoozeUntil('hours', NOW))]);
    store.prune(new Date(NOW.getTime() + 30 * 86_400_000));
    expect(store.list()).toEqual([]);
    store.set(stateFor(card, 'done', NOW));
    store.clear(card.id);
    expect(store.list()).toEqual([]);
    store.recordPoll(NOW, [{ source: 'gitlab', toolCalls: 11, bytes: 1, ms: 2, items: 3, errors: [] }]);
    store.close();
  });
});
