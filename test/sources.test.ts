import { afterEach, describe, expect, it } from 'vitest';
import { triage } from '../src/core/triage.js';
import { createDeclarativeAdapter } from '../src/sources/declarative.js';
import { latestFailedPipelines } from '../src/sources/gitlab.js';
import { defaultJql } from '../src/sources/jira.js';
import { createAdapter } from '../src/sources/registry.js';
import { pollAll, pollSource, type ConnectedSource } from '../src/sources/runner.js';
import type { PollContext } from '../src/sources/types.js';
import { generateGitlab, type GlPipeline } from '../src/synthetic/gitlabData.js';
import { generateJira, runJql } from '../src/synthetic/jiraData.js';
import { NOW, syntheticSources } from './fixtures.js';

let sources: ConnectedSource[] = [];
afterEach(async () => {
  await Promise.all(sources.map((s) => s.conn.close()));
  sources = [];
});

describe('synthetic data', () => {
  it('is deterministic for a seed and clock, and uses example hosts only', () => {
    expect(generateGitlab({ seed: 42, now: NOW })).toEqual(generateGitlab({ seed: 42, now: NOW }));
    expect(generateGitlab({ seed: 7, now: NOW })).not.toEqual(generateGitlab({ seed: 42, now: NOW }));
    expect(JSON.stringify(generateGitlab({ seed: 42, now: NOW }))).not.toMatch(/https:\/\/(?!gitlab\.example\.com)/);
  });

  it('answers the JQL subset and rejects the rest loudly', () => {
    const issues = generateJira(NOW);
    expect(runJql(issues, 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC').map((i) => i.key)).not.toContain('PAY-90');
    const jql = defaultJql();
    expect(runJql(issues, jql.approvals).map((i) => i.key)).toEqual(['WEB-215', 'PAY-110']);
    // Approvals are not double-counted as plain assigned work.
    expect(runJql(issues, jql.assigned).map((i) => i.key)).not.toContain('WEB-215');
    expect(defaultJql(['Ready for "QA"', 'Approval']).approvals).toContain('status in ("Ready for \\"QA\\"", "Approval")');
    expect(() => runJql(issues, 'labels = backend')).toThrow(/unsupported JQL/);
  });
});

describe('gitlab adapter', () => {
  const pipeline = (id: number, status: GlPipeline['status'], created: string): GlPipeline => ({
    id,
    project_id: 1,
    status,
    ref: 'me/x',
    web_url: `https://gitlab.example.com/a/b/-/pipelines/${id}`,
    user: { username: 'me', name: 'me' },
    created_at: created,
  });
  it('reports a branch only when its latest pipeline failed', () => {
    expect(latestFailedPipelines([pipeline(1, 'failed', '2026-01-01T10:00Z'), pipeline(2, 'success', '2026-01-01T11:00Z')])).toEqual([]);
    expect(latestFailedPipelines([pipeline(1, 'success', '2026-01-01T10:00Z'), pipeline(2, 'failed', '2026-01-01T11:00Z')]).map((p) => p.id)).toEqual([2]);
  });
});

describe('declarative adapter', () => {
  const fakeCtx = (result: unknown): PollContext & { warnings: string[]; calls: unknown[] } => {
    const warnings: string[] = [];
    const calls: unknown[] = [];
    return {
      now: NOW,
      warnings,
      calls,
      warn: (m) => warnings.push(m),
      call: async <T,>(tool: string, args?: Record<string, unknown>) => {
        calls.push({ tool, args });
        return result as T;
      },
    };
  };
  const adapter = createDeclarativeAdapter({
    id: 'chat',
    type: 'declarative',
    server: { transport: 'http', url: 'http://unused' },
    options: {
      calls: [
        {
          tool: 'list_messages',
          args: { since: '{todayStart}' },
          items: 'data.messages',
          kind: 'mention',
          map: { id: '{id}', title: '{from.name}: {text}', createdAt: '{sent}', url: '{link}', author: '{from.name}', status: '{state}' },
          skipStatus: ['read'],
        },
      ],
    },
  });

  it('maps any MCP result to items with config only, and finds keys in the text', async () => {
    const ctx = fakeCtx({
      data: {
        messages: [
          { id: 'm1', from: { name: 'Ana' }, text: 'can you look at PAY-108?', sent: NOW.toISOString(), link: 'https://chat.example.com/m1', state: 'unread' },
          { id: 'm2', from: { name: 'Marko' }, text: 'old', sent: NOW.toISOString(), state: 'read' },
          { from: { name: 'broken' } },
        ],
      },
    });
    const items = await adapter.poll(ctx);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'chat:list_messages:m1', title: 'Ana: can you look at PAY-108?', author: 'Ana', keys: ['issue:PAY-108'] });
    expect(ctx.warnings).toEqual(['list_messages: item without id, title or createdAt skipped']);
    const since = (ctx.calls[0] as { args: { since: string } }).args.since;
    expect(new Date(since).getTime()).toBeLessThanOrEqual(NOW.getTime());
  });

  it('warns when the configured path holds no array', async () => {
    const ctx = fakeCtx({ nope: true });
    expect(await adapter.poll(ctx)).toEqual([]);
    expect(ctx.warnings[0]).toMatch(/no array at "data.messages"/);
  });

  it('rejects unknown types and empty specs at startup', () => {
    expect(() => createAdapter({ id: 'x', type: 'teams', server: { transport: 'http', url: 'http://x' } })).toThrow(/unknown source type "teams"/);
    expect(() => createDeclarativeAdapter({ id: 'x', type: 'declarative', server: { transport: 'http', url: 'http://x' } })).toThrow(/needs options.calls/);
  });
});

describe('all synthetic sources over MCP', () => {
  it('polls every source in parallel with few calls and no errors', async () => {
    sources = await syntheticSources();
    const { items, stats } = await pollAll(sources, NOW);
    expect(stats.map((s) => [s.source, s.toolCalls, s.errors])).toEqual([
      // get_user, 6 parallel reads, one optional get_merge_request per open MR to review or mine (8),
      // then one target-branch pipeline per recent merge (5).
      ['gitlab', 20, []],
      ['jira', 3, []],
      ['calendar', 1, []],
      ['argocd', 1, []],
    ]);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });

  it('produces the scripted demo: who waits on me, what of mine broke, and today\'s meetings', async () => {
    sources = await syntheticSources();
    const t = triage((await pollAll(sources, NOW)).items, NOW);
    const nowRules = t.buckets.now.map((c) => `${c.verdict.ruleId}:${c.lead.ref}`);
    expect(nowRules).toEqual([
      'deploy-pipeline-failed:acme/infra!21',
      'deploy-unhealthy:acme/payments-api!18',
      'my-ci-failed:dev.user/pay-102-retry-kafka',
      'blocking-someone:acme/web-app!16',
      'blocking-someone:acme/payments-api!10',
      'urgent-assigned:PAY-108',
    ]);
    // The red pipeline, its MR, the build_failed to-do and the Jira ticket are one card.
    const ci = t.buckets.now.find((c) => c.verdict.ruleId === 'my-ci-failed');
    expect(ci?.items.map((i) => i.item.source).sort()).toEqual(['gitlab', 'gitlab', 'gitlab', 'jira']);
    // Deploy follow-through: merge → Argo CD app, matched by the image tag, across two sources.
    const degraded = t.buckets.now.find((c) => c.verdict.ruleId === 'deploy-unhealthy');
    expect(degraded?.verdict.reason).toBe('payments-api-prod is Degraded after your deploy');
    expect(degraded?.items.map((i) => i.item.source).sort()).toEqual(['argocd', 'gitlab']);
    const rules = (b: 'today' | 'digest') => t.buckets[b].map((c) => c.verdict.ruleId);
    expect(rules('today')).toContain('deploy-stuck');
    expect(rules('digest')).toContain('deploy-healthy'); // the squash merge, found through squash_commit_sha
    // Healthy apps that run none of my changes stay out; a drifted one goes to the digest.
    expect(JSON.stringify(t.buckets)).not.toContain('auth-service-prod: Healthy');
    expect(rules('digest')).toContain('app-unhealthy');
    // Names are unified across tools: GitLab's marko.p and Jira's "Marko P" are one person.
    expect(t.buckets.now.map((c) => c.verdict.reason)).toContain('Marko P has been waiting 26h for your review · 5 files · CI passed');
    // Red then green on the same branch stays quiet.
    expect(JSON.stringify(t.buckets)).not.toContain('Pipeline failed on dev.user/web-210');
    // Cancelled meetings are skipped; the design review links to the PAY-101 card.
    expect(t.meetings.map((m) => m.item.title)).not.toContain('Architecture guild');
    expect(t.meetings.find((m) => m.item.title.startsWith('PAY-101'))?.related.map((c) => c.lead.ref)).toEqual(['acme/payments-api!10']);
    expect(t.counts.cards).toBeLessThan(t.counts.items);
  });

  it('records a failing tool and keeps the other sources going', async () => {
    sources = await syntheticSources();
    const broken: ConnectedSource = { ...sources[0]!, conn: { ...sources[0]!.conn, callJson: () => Promise.reject(new Error('401')) } };
    const { stats } = await pollSource(broken, NOW);
    expect(stats.errors[0]).toBe('401');
    const rest = await pollAll(sources.slice(1), NOW);
    expect(rest.items.length).toBeGreaterThan(0);
  });
});
