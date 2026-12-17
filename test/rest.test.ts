import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendAlerts } from '../src/alerts.js';
import { triage } from '../src/core/triage.js';
import { explainError, redactReport } from '../src/commands/doctor.js';
import { readInboxDefaults } from '../src/commands/initRest.js';
import { restConnection, retryAfterMs, type RestServer } from '../src/rest/http.js';
import { boardScope, jiraRestJql } from '../src/sources/jiraRest.js';
import { mergeRoles, mrBases } from '../src/sources/gitlabRest.js';
import { plainText, waitingMessages } from '../src/sources/graph.js';
import { createAdapter } from '../src/sources/registry.js';
import { pollSource } from '../src/sources/runner.js';
import type { SourceConfig } from '../src/sources/types.js';
import { postTeams, teamsPayload, validWebhook } from '../src/teams.js';

/**
 * REST sources against a local fake server with SYNTHETIC data (example hosts, made-up people).
 * Every request is logged, so tests check what was asked as well as what came back.
 */
const NOW = new Date('2026-12-16T10:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
type Handler = (url: URL, req: IncomingMessage) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined;
let server: Server;
let base = '';
let handler: Handler = () => undefined;
const seen: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push(`${req.method} ${url.pathname}${url.search}`);
    const r = handler(url, req) ?? { status: 404, body: { message: '404 Not found' } };
    res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...r.headers });
    res.end(r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

async function poll(config: SourceConfig) {
  seen.length = 0;
  const conn = restConnection(config.server as RestServer, { sleep: async () => {} });
  return pollSource({ adapter: createAdapter(config), conn, config }, NOW);
}

const issue = (key: string, status: string, statusId: string, extra: Record<string, unknown> = {}) => ({
  key,
  fields: { summary: `Synthetic ${key}`, status: { id: statusId, name: status, statusCategory: { key: 'indeterminate' } }, priority: { name: 'Medium' }, reporter: { accountId: 'u-ana', displayName: 'Ana Test' }, assignee: null, updated: hoursAgo(3), ...extra },
});

describe('Jira REST', () => {
  const config = (): SourceConfig => ({
    id: 'jira',
    type: 'jira-rest',
    server: { transport: 'rest', baseUrl: base, headers: { Authorization: 'Basic dGVzdA==' } },
    options: { siteUrl: 'https://acme.example.atlassian.net', boards: [{ id: 101 }, { id: 202 }], approvalStatuses: ['Awaiting Approval'] },
  });

  it('builds board scope from the board filter, open sprint for scrum and the Kanban sub-filter', () => {
    expect(boardScope({ id: 1, name: 'S', type: 'scrum', filter: { id: '9' } })).toBe('filter = 9 AND sprint in openSprints()');
    expect(boardScope({ id: 2, name: 'K', type: 'kanban', filter: { id: '8' }, subQuery: { query: 'fixVersion is EMPTY' } })).toBe('filter = 8 AND (fixVersion is EMPTY)');
    expect(boardScope({ id: 3, name: 'none' })).toBeUndefined();
    const jql = jiraRestJql(['filter = 9'], ['Awaiting Approval']);
    expect(jql.assigned).toBe('((filter = 9)) AND assignee = currentUser() AND statusCategory != Done AND status not in ("Awaiting Approval") ORDER BY updated DESC');
  });

  it('reads identity, boards, assigned, approvals and board items, with token pagination', async () => {
    let pages = 0;
    handler = (url) => {
      if (url.pathname === '/rest/api/3/myself') return { body: { accountId: 'u-me', displayName: 'Synthetic Me' } };
      const b = /^\/rest\/agile\/1\.0\/board\/(\d+)\/configuration$/.exec(url.pathname);
      if (b) return { body: { id: Number(b[1]), name: b[1] === '101' ? 'Team Sprint' : 'Team Kanban', type: b[1] === '101' ? 'scrum' : 'kanban', filter: { id: b[1] === '101' ? '11' : '22' }, columnConfig: { columns: [{ name: 'In review', statuses: [{ id: '3' }] }] } } };
      if (url.pathname === '/rest/api/3/search/jql') {
        const jql = url.searchParams.get('jql') ?? '';
        if (jql.includes('status not in')) {
          pages++;
          return url.searchParams.get('nextPageToken') ? { body: { issues: [issue('PAY-2', 'Review', '3')], isLast: true } } : { body: { issues: [issue('PAY-1', 'In Progress', '2')], nextPageToken: 'tok-2' } };
        }
        if (jql.includes('status in')) return { body: { issues: [issue('PAY-9', 'Awaiting Approval', '7')], isLast: true } };
        if (jql.includes('filter = 11')) return { body: { issues: [issue('PAY-5', 'Review', '3', { assignee: { accountId: 'u-bo', displayName: 'Bo Test' } })], isLast: true } };
        return { body: { issues: [], isLast: true } };
      }
      return undefined;
    };
    const { items, stats } = await poll(config());
    expect(stats.errors).toEqual([]);
    // Two boards: "assigned to me" runs per board (2 pages each), so a card says which board it is on.
    expect(pages).toBe(4);
    expect(items.map((i) => i.id).sort()).toEqual(['jira:approval:PAY-9', 'jira:assigned:PAY-1', 'jira:assigned:PAY-2', 'jira:board:101:PAY-5']);
    expect(items.find((i) => i.id === 'jira:assigned:PAY-1')?.project).toBe('Team Sprint');
    expect(items.find((i) => i.id === 'jira:assigned:PAY-2')?.status).toBe('In review');
    expect(items.find((i) => i.id === 'jira:approval:PAY-9')?.waiting?.who).toBe('Ana Test');
    expect(items.find((i) => i.id === 'jira:assigned:PAY-1')?.url).toBe('https://acme.example.atlassian.net/browse/PAY-1');
    expect(stats.notes?.join(' · ')).toMatch(/signed in as Synthetic Me · board 101 "Team Sprint" ok · board 202 "Team Kanban" ok/);
    const t = triage(items, NOW);
    expect(t.buckets.digest.some((c) => c.verdict.ruleId === 'team-board')).toBe(true);
    // Read-only and scoped: every call is a GET to the documented routes, the assigned JQL keeps both board filters.
    expect(seen.every((s) => s.startsWith('GET /rest/'))).toBe(true);
    const assignedJql = seen.filter((s) => s.includes('status+not+in') || s.includes('status%20not%20in')).map((s) => decodeURIComponent(s.replace(/\+/g, ' ')));
    expect(assignedJql.some((q) => q.includes('((filter = 11 AND sprint in openSprints()))'))).toBe(true);
    expect(assignedJql.some((q) => q.includes('((filter = 22))'))).toBe(true);
    expect(assignedJql.every((q) => q.includes('filter = '))).toBe(true);
  });

  it('a rejected login is an error with a clear reason, and an unreadable board is never widened', async () => {
    handler = (url) => (url.pathname === '/rest/api/3/myself' ? { status: 401, body: { errorMessages: ['Client must be authenticated'] } } : undefined);
    const a = await poll(config());
    expect(a.items).toEqual([]);
    expect(a.stats.errors[0]).toMatch(/HTTP 401 Unauthorized \(\/rest\/api\/3\/myself\): Client must be authenticated/);
    expect(explainError(a.stats.errors[0]!, 'jira-rest')).toMatch(/Atlassian e-mail or API token/);

    handler = (url) => {
      if (url.pathname === '/rest/api/3/myself') return { body: { accountId: 'u-me' } };
      if (url.pathname.includes('/board/')) return { status: 404, body: { errorMessages: ['Board does not exist or you do not have permission to see it.'] } };
      return { body: { issues: [issue('OTHER-1', 'Open', '1')] } };
    };
    const b = await poll(config());
    expect(b.items).toEqual([]);
    expect(seen.some((s) => s.includes('search/jql'))).toBe(false);
    expect(explainError(b.stats.errors.join(' '), 'jira-rest')).toMatch(/board not found, or your account cannot see it/);
  });

  it('waits and retries on 429, at most twice', async () => {
    let n = 0;
    handler = (url) => {
      if (url.pathname !== '/rest/api/3/myself') return { body: { issues: [] } };
      n++;
      return n < 3 ? { status: 429, headers: { 'retry-after': '1' }, body: {} } : { body: { accountId: 'u-me' } };
    };
    const r = await poll({ ...config(), options: { siteUrl: 'https://acme.example.atlassian.net' } });
    expect(r.stats.errors).toEqual([]);
    expect(n).toBe(3);
    expect(retryAfterMs('120')).toBe(10_000);
    expect(retryAfterMs(null)).toBe(2_000);
  });

  it('an SSO login page instead of JSON says so', async () => {
    handler = () => ({ body: '<html><title>Sign in</title></html>' });
    const r = await poll(config());
    expect(r.stats.errors[0]).toMatch(/not JSON/);
    expect(explainError(r.stats.errors[0]!, 'jira-rest')).toMatch(/sign-in page/);
  });
});

describe('GitLab REST', () => {
  const user = (id: number, username: string) => ({ id, username, name: username });
  const mr = (iid: number, author: ReturnType<typeof user>, o: Record<string, unknown> = {}) => ({
    id: 1000 + iid,
    iid,
    project_id: 7,
    title: `Synthetic change ${iid}`,
    web_url: `https://gitlab.example.com/acme/payments-api/-/merge_requests/${iid}`,
    state: 'opened',
    author,
    assignees: [],
    reviewers: [user(1, 'me')],
    source_branch: `feature/pay-${iid}-thing`,
    target_branch: 'main',
    project_id_: 7,
    references: { full: `acme/payments-api!${iid}` },
    detailed_merge_status: 'not_approved',
    sha: 'abc1234def',
    merge_commit_sha: null,
    squash_commit_sha: null,
    merged_at: null,
    created_at: hoursAgo(30),
    updated_at: hoursAgo(5),
    draft: false,
    ...o,
  });
  const me = user(1, 'me');
  const ana = user(2, 'ana');
  const config = (options: Record<string, unknown> = {}): SourceConfig => ({ id: 'gitlab', type: 'gitlab-rest', server: { transport: 'rest', baseUrl: `${base}/api/v4`, headers: { 'PRIVATE-TOKEN': 'synthetic' } }, options });

  it('lists by role, merges one MR into one card, and asks approvals for real review requests', async () => {
    handler = (url) => {
      const p = url.pathname.replace('/api/v4', '');
      const q = url.searchParams;
      if (p === '/user') return { body: me };
      if (p === '/todos') return { body: [] };
      if (p === '/groups/acme%2Fpayments/merge_requests' || p === '/groups/acme/payments/merge_requests') {
        if (q.get('state') === 'merged') return { body: [] };
        if (q.get('author_id') === '1') return { body: [mr(1, me, { reviewers: [ana] })] };
        if (q.get('assignee_id') === '1') return { body: [mr(1, me, { reviewers: [ana] }), mr(4, ana, { assignees: [me] })] };
        if (q.get('reviewer_id') === '1') return { body: [mr(2, ana), mr(3, ana), mr(5, ana, { draft: true }), mr(4, ana, { assignees: [me] })] };
      }
      const ap = /^\/projects\/7\/merge_requests\/(\d+)\/approvals$/.exec(p);
      if (ap) return ap[1] === '3' ? { body: { approved_by: [{ user: { id: 1 } }] } } : ap[1] === '4' ? { status: 403, body: { message: '403 Forbidden' } } : { body: { approved_by: [] } };
      const d = /^\/projects\/7\/merge_requests\/(\d+)$/.exec(p);
      if (d) return { body: { ...mr(Number(d[1]), ana), changes_count: '4', head_pipeline: d[1] === '1' ? { id: 55, status: 'failed', web_url: 'https://gitlab.example.com/p/55', updated_at: hoursAgo(1) } : { id: 56, status: 'success' } } };
      return undefined;
    };
    const { items, stats } = await poll(config({ groups: ['acme/payments'] }));
    expect(stats.errors).toEqual([]);
    const byRef = (ref: string, kind?: string) => items.filter((i) => i.ref === ref && (!kind || i.kind === kind));
    expect(byRef('acme/payments-api!1', 'mr')).toHaveLength(1);
    expect(byRef('acme/payments-api!1', 'mr')[0]!.labels).toEqual(['assignee', 'author']);
    expect(items.some((i) => i.kind === 'pipeline' && i.mine && i.status === 'failed')).toBe(true);
    expect(byRef('acme/payments-api!2')[0]).toMatchObject({ kind: 'review', status: 'awaiting your review', labels: ['reviewer'] });
    expect(byRef('acme/payments-api!3')[0]).toMatchObject({ kind: 'other', status: 'approved by you' });
    expect(byRef('acme/payments-api!4')[0]).toMatchObject({ kind: 'review', status: 'review assigned · approval state unknown', labels: ['assignee', 'reviewer'] });
    expect(byRef('acme/payments-api!5')[0]).toMatchObject({ kind: 'other', status: 'draft · review later' });
    // Only explicit ticket keys: "feature/pay-2-thing" is lower case, so no PAY-2 link.
    expect(byRef('acme/payments-api!2')[0]!.keys.some((k) => k.startsWith('issue:'))).toBe(false);
    expect(seen.every((s) => s.startsWith('GET /api/v4/'))).toBe(true);
    expect(seen.filter((s) => s.includes('/approvals')).length).toBe(3); // 2, 3, 4: not the draft, not my own
  });

  it('dedupes by project and IID, and builds group and project bases', () => {
    const a = mr(1, me);
    const merged = mergeRoles([['author', [a]], ['reviewer', [a, mr(2, ana)]]]);
    expect(merged.map((m) => [m.mr.iid, [...m.roles]])).toEqual([[1, ['author', 'reviewer']], [2, ['reviewer']]]);
    expect(mrBases({ groups: ['acme/team'], projects: ['acme/web-app'] })).toEqual(['/groups/acme%2Fteam/merge_requests', '/projects/acme%2Fweb-app/merge_requests']);
    expect(mrBases({})).toEqual(['/merge_requests']);
  });

  it('an expired token is explained for GitLab', async () => {
    handler = () => ({ status: 401, body: { message: '401 Unauthorized' } });
    const { stats } = await poll(config());
    expect(explainError(stats.errors[0]!, 'gitlab-rest')).toMatch(/GitLab token wrong, expired or revoked/);
  });
});

describe('Microsoft Graph', () => {
  const msg = (id: string, from: string, at: string, mentions: string[] = [], text = 'hello') => ({ id, createdDateTime: at, messageType: 'message', from: { user: { id: from, displayName: from === 'me' ? 'Me' : 'Ana Test' } }, body: { content: `<p>${text}</p>` }, mentions: mentions.map((m) => ({ mentioned: { user: { id: m } } })) });

  it('counts mentions and 1:1 messages after my last reply only', () => {
    const since = hoursAgo(48);
    const list = [msg('1', 'ana', hoursAgo(5), ['me']), msg('2', 'me', hoursAgo(4)), msg('3', 'ana', hoursAgo(3), ['me']), msg('4', 'ana', hoursAgo(2))];
    expect(waitingMessages(list, 'me', { chatType: 'group' }, since).map((m) => m.id)).toEqual(['3']);
    expect(waitingMessages(list, 'me', { chatType: 'oneOnOne' }, since).map((m) => m.id)).toEqual(['3', '4']);
    expect(plainText('<p>Hi <at id="0">Me</at>, PAY-12&nbsp;ok?</p>')).toBe('Hi @Me, PAY-12 ok?');
  });

  it('reads chats with a checkpoint, unread mail and meetings', async () => {
    let chatReads = 0;
    handler = (url, req) => {
      const p = url.pathname;
      if (p === '/me') return { body: { id: 'me', displayName: 'Me' } };
      if (p === '/me/chats') return { body: { value: [{ id: 'c1', chatType: 'oneOnOne', webUrl: 'https://teams.example.com/c1', lastMessagePreview: { createdDateTime: hoursAgo(1) } }, { id: 'c2', chatType: 'group', topic: 'Team', lastMessagePreview: { createdDateTime: hoursAgo(100) } }] } };
      if (p === '/me/chats/c1/messages') {
        chatReads++;
        return { body: { value: [msg('m1', 'ana', hoursAgo(1), [], 'Can you look at PAY-12?')] } };
      }
      if (p === '/me/mailFolders/inbox/messages') return { body: { value: [{ id: 'x1', subject: 'Release notes', receivedDateTime: hoursAgo(2), importance: 'high', inferenceClassification: 'focused', from: { emailAddress: { name: 'Bo Test' } } }, { id: 'x2', subject: 'Newsletter', receivedDateTime: hoursAgo(2), inferenceClassification: 'other' }] } };
      if (p === '/me/calendarView') return { body: { value: [{ id: 'e1', subject: 'Standup', start: { dateTime: '2026-12-16T10:10:00.0000000' }, end: { dateTime: '2026-12-16T10:25:00.0000000' }, attendees: [] }, { id: 'e2', subject: 'Holiday', isAllDay: true, start: { dateTime: '2026-12-16T00:00:00' }, end: { dateTime: '2026-12-17T00:00:00' } }], prefer: req.headers.prefer } };
      return undefined;
    };
    const config: SourceConfig = { id: 'microsoft', type: 'graph', server: { transport: 'rest', baseUrl: base } };
    const conn = restConnection(config.server as RestServer);
    const source = { adapter: createAdapter(config), conn, config };
    const first = await pollSource(source, NOW);
    expect(first.stats.errors).toEqual([]);
    expect(first.items.map((i) => i.id).sort()).toEqual(['microsoft:chat:c1:m1', 'microsoft:mail:x1', 'microsoft:meeting:e1']);
    const chat = first.items.find((i) => i.kind === 'mention' && i.labels?.includes('chat'))!;
    expect(chat).toMatchObject({ status: 'direct', waiting: { who: 'Ana Test', for: 'answer' }, keys: ['chat:c1:m1', 'issue:PAY-12'] });
    expect(first.items.find((i) => i.kind === 'meeting')?.meeting?.start).toBe('2026-12-16T10:10:00Z');
    const t = triage(first.items, NOW);
    expect(t.meetings[0]?.verdict.ruleId).toBe('meeting-soon');
    expect([...t.buckets.today, ...t.buckets.now].some((c) => c.verdict.ruleId === 'unread-mail-important')).toBe(true);
    await pollSource(source, NOW);
    expect(chatReads).toBe(1); // nothing new in the chat: not read again
  });
});

describe('Teams alerts', () => {
  const url = 'https://prod-00.westeurope.logic.azure.com/workflows/abc/triggers/manual/paths/invoke?sig=synthetic';
  it('accepts only Workflows-like https URLs', () => {
    expect(validWebhook(url)).toBeUndefined();
    expect(validWebhook('http://prod.logic.azure.com/x')).toMatch(/https/);
    expect(validWebhook('https://evil.example.com/x')).toMatch(/unexpected host/);
  });

  it('builds an Adaptive Card, masks secrets and labels tests', () => {
    const p = JSON.stringify(teamsPayload({ title: 'Build failed', body: 'token glpat-abcdefghijklmnop1234', url: 'https://gitlab.example.com/x', priority: 'urgent' }, { test: true }));
    expect(p).toContain('application/vnd.microsoft.card.adaptive');
    expect(p).toContain('TEST · Dev Inbox');
    expect(p).not.toContain('glpat-abcdefghijklmnop1234');
    expect(p).toContain('Action.OpenUrl');
  });

  it('separates accepted, rejected and uncertain, and never sends twice', async () => {
    const ok = await postTeams(url, {}, async () => new Response('', { status: 202 }));
    expect(ok).toMatchObject({ state: 'accepted', status: 202 });
    expect(ok.detail).toMatch(/not confirmed/);
    expect((await postTeams(url, {}, async () => new Response('{"error":{"message":"flow off"}}', { status: 404 }))).state).toBe('rejected');
    expect((await postTeams(url, {}, async () => Promise.reject(new Error('timeout')))).state).toBe('uncertain');

    const claimed = new Set<string>();
    const stored: Record<string, unknown> = {};
    const sink = { claimOnce: (k: string) => (claimed.has(k) ? false : (claimed.add(k), true)), put: (k: string, v: unknown) => (stored[k] = v) };
    let posts = 0;
    const teams = async () => {
      posts++;
      return { state: 'uncertain' as const, detail: 'no answer' };
    };
    const alert = { title: 'Ana waits for your review', body: 'acme/payments-api!2', priority: 'high' as const, tags: ['review', 'now'], key: 'alert:x:1' };
    const r1 = await sendAlerts([alert], { desktop: false, teams: { webhook: url } }, sink, NOW, { teams });
    const r2 = await sendAlerts([alert], { desktop: false, teams: { webhook: url } }, sink, NOW, { teams });
    expect(posts).toBe(1);
    expect(r1.errors[0]).toMatch(/teams: no answer/);
    expect(r2.sent).toEqual([]);
    expect(stored['teams:last']).toMatchObject({ state: 'uncertain' });
    // Demo data never goes to a shared channel.
    await sendAlerts([{ ...alert, key: 'alert:y' }], { desktop: false, synthetic: true, teams: { webhook: url } }, sink, NOW, { teams });
    expect(posts).toBe(1);
  });
});

describe('profile defaults and reports', () => {
  it('reads the inbox section of a team profile and refuses secrets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'di-profile-'));
    const good = join(dir, 'team.viperterm-profile.json');
    writeFileSync(good, JSON.stringify({ name: 'Team · Example', inbox: { jira: { site: 'acme.example.atlassian.net', boards: [101, { id: 202, name: 'Kanban' }, { id: 'x' }] }, gitlab: { url: 'https://gitlab.example.com', groups: ['acme/payments'] }, microsoft: { tenant: 'example.com', clientId: '00000000-0000-0000-0000-000000000000', mail: false } } }));
    expect(readInboxDefaults(good)).toMatchObject({
      profile: 'Team · Example',
      jira: { site: 'acme.example.atlassian.net', boards: [{ id: 101 }, { id: 202, name: 'Kanban' }], approvalStatuses: undefined },
      gitlab: { url: 'https://gitlab.example.com', groups: ['acme/payments'], projects: undefined },
      microsoft: { tenant: 'example.com', clientId: '00000000-0000-0000-0000-000000000000', teams: true, mail: false, calendar: true },
    });
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ inbox: { gitlab: { url: 'https://gitlab.example.com', token: 'x' } } }));
    expect(readInboxDefaults(bad)).toMatchObject({ error: expect.stringMatching(/never in a profile/) });
  });

  it('redacts identities, boards and groups from a copied doctor report', () => {
    const r = redactReport('✓ jira  REST · signed in as Petra Example · board 777 "Team Sprint" ok · 3 items\n✓ gitlab REST · signed in as pexample · my MRs: 2 · groups: acme/payments · 2 items');
    expect(r).not.toMatch(/Petra|pexample|777|Team Sprint|acme\/payments/);
    expect(r).toContain('signed in as <user>');
  });
});
