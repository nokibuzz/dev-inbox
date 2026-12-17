import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cardCategory, itemCategory } from '../src/core/category.js';
import type { InboxItem } from '../src/core/item.js';
import { menuLines, sectionKey, SECTION_KEYS } from '../src/commands/init.js';
import { readInboxDefaults, TEAMS_PRIVATE_CHAT_HOWTO } from '../src/commands/initRest.js';
import { restConnection, type RestServer } from '../src/rest/http.js';
import { chatIdOf, tenantOf, waitingMessages } from '../src/sources/graph.js';
import { gadgetScopes, OTHER_CATEGORY, parseJiraUrl, viewOf } from '../src/sources/jiraRest.js';
import { createAdapter } from '../src/sources/registry.js';
import { pollSource } from '../src/sources/runner.js';
import type { SourceConfig } from '../src/sources/types.js';

/** 0.5: findings from the team's company laptops. SYNTHETIC data only (example hosts, made-up people). */
const NOW = new Date('2026-12-17T10:00:00Z');

describe('Jira links instead of board ids', () => {
  it('reads boards, dashboards, filters and searches from their links', () => {
    expect(parseJiraUrl('https://acme.example.atlassian.net/jira/software/c/projects/PAY/boards/128')).toEqual({ site: 'https://acme.example.atlassian.net', view: { kind: 'board', id: 128 } });
    expect(parseJiraUrl('acme.example.atlassian.net/secure/RapidBoard.jspa?rapidView=256&quickFilter=1').view).toEqual({ kind: 'board', id: 256 });
    expect(parseJiraUrl('https://acme.example.atlassian.net/jira/dashboards/20077').view).toEqual({ kind: 'dashboard', id: 20077 });
    expect(parseJiraUrl('https://acme.example.atlassian.net/secure/Dashboard.jspa?selectPageId=12').view).toEqual({ kind: 'dashboard', id: 12 });
    expect(parseJiraUrl('https://acme.example.atlassian.net/issues/?filter=10042').view).toEqual({ kind: 'filter', id: 10042 });
    expect(parseJiraUrl('https://acme.example.atlassian.net/issues/?jql=project%20%3D%20PAY%20ORDER%20BY%20created%20DESC').view).toEqual({ kind: 'jql', jql: 'project = PAY' });
    expect(parseJiraUrl('https://acme.example.atlassian.net/jira/dashboards').error).toMatch(/default dashboard/);
    expect(parseJiraUrl('https://acme.example.atlassian.net/wiki/spaces/X').error).toMatch(/not a board/);
    // Old configs keep working: a bare id is a board.
    expect(viewOf({ id: 128 })).toEqual({ kind: 'board', id: 128 });
    expect(viewOf({ id: 1, url: 'https://acme.example.atlassian.net/jira/dashboards/5' })).toEqual({ kind: 'dashboard', id: 5 });
  });

  it('finds the filters and searches behind dashboard gadgets', () => {
    const found = gadgetScopes([{ filterId: 'filter-10001' }, { config: '{"filterId":"10002","num":10}' }, { jql: 'project = OPS ORDER BY rank' }, { statType: 'assignees', id: 'jql-labels = team' }, { title: 'Clock' }]);
    expect([...found.filters].sort()).toEqual([10001, 10002]);
    expect([...found.jql].sort()).toEqual(['labels = team', 'project = OPS']);
  });

  it('a team profile may list links, and the site comes from them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'di-v05-'));
    const file = join(dir, 'p.json');
    writeFileSync(file, JSON.stringify({ inbox: { jira: { label: 'ACME', boards: ['https://acme.example.atlassian.net/jira/software/c/projects/PAY/boards/101', { url: 'https://acme.example.atlassian.net/jira/dashboards/20077', name: 'Payments' }, { id: 7 }, 'https://acme.example.atlassian.net/wiki/x'] } } }));
    const d = readInboxDefaults(file);
    expect(d).toMatchObject({ jira: { label: 'ACME', site: 'https://acme.example.atlassian.net', boards: [{ url: 'https://acme.example.atlassian.net/jira/software/c/projects/PAY/boards/101' }, { url: 'https://acme.example.atlassian.net/jira/dashboards/20077', name: 'Payments' }, { id: 7 }] } });
    expect((d as { jira: { boards: unknown[] } }).jira.boards).toHaveLength(3);
  });
});

describe('Jira categories: your named board, or "other"', () => {
  let server: Server;
  let base = '';
  const seen: string[] = [];
  const issue = (key: string, extra: Record<string, unknown> = {}) => ({ key, fields: { summary: `Synthetic ${key}`, status: { id: '1', name: 'Open' }, priority: { name: 'Medium' }, reporter: { accountId: 'u-ana', displayName: 'Ana Test' }, assignee: null, updated: '2026-12-17T08:00:00Z', ...extra } });
  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      seen.push(`${req.method} ${url.pathname}${url.search}`);
      const send = (body: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const p = url.pathname;
      if (p === '/rest/api/3/myself') return send({ accountId: 'u-me', displayName: 'Synthetic Me' });
      if (p === '/rest/agile/1.0/board/101/configuration') return send({ id: 101, name: 'Team Sprint', type: 'scrum', filter: { id: '11' } });
      if (p === '/rest/api/3/dashboard/20077') return send({ id: '20077', name: 'Payments overview' });
      if (p === '/rest/api/3/dashboard/20077/gadget') return send({ gadgets: [{ id: 1, title: 'Open bugs' }, { id: 2, title: 'Clock' }] });
      if (p === '/rest/api/3/dashboard/20077/items/1/properties') return send({ keys: [{ key: 'config' }] });
      if (p === '/rest/api/3/dashboard/20077/items/1/properties/config') return send({ key: 'config', value: { filterId: 'filter-22' } });
      if (p === '/rest/api/3/dashboard/20077/items/2/properties') return send({ keys: [] });
      if (p === '/rest/api/3/search/jql') {
        const jql = url.searchParams.get('jql') ?? '';
        // Which of the asked keys sit in this scope: PAY-1 on the sprint board (filter 11), PAY-2 and PAY-9 behind the dashboard (filter 22).
        if (jql.includes('key in')) return send({ issues: (jql.includes('filter = 22') ? ['PAY-2', 'PAY-9'] : jql.includes('filter = 11') ? ['PAY-1'] : []).filter((k) => jql.includes(k)).map((k) => issue(k)), isLast: true });
        if (jql.includes('status in')) return send({ issues: [issue('PAY-9')], isLast: true });
        if (jql.includes('assignee = currentUser()') && jql.includes('filter = 11')) return send({ issues: [issue('PAY-1')], isLast: true });
        if (jql.includes('assignee = currentUser()') && jql.includes('filter = 22')) return send({ issues: [issue('PAY-2')], isLast: true });
        if (jql.includes('assignee = currentUser()')) return send({ issues: [issue('PAY-1'), issue('OPS-5')], isLast: true });
        return send({ issues: [], isLast: true });
      }
      send({ errorMessages: ['not found'] }, 404);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const config = (options: Record<string, unknown>): SourceConfig => ({ id: 'jira', type: 'jira-rest', server: { transport: 'rest', baseUrl: base, headers: { Authorization: 'Basic dGVzdA==' } }, options: { siteUrl: 'https://acme.example.atlassian.net', ...options } });
  const poll = async (c: SourceConfig) => {
    seen.length = 0;
    return pollSource({ adapter: createAdapter(c), conn: restConnection(c.server as RestServer, { sleep: async () => {} }), config: c }, NOW);
  };

  it('a board link and a dashboard link: each card says which one it is on', async () => {
    const { items, stats } = await poll(config({ boards: [{ url: 'https://acme.example.atlassian.net/jira/software/c/projects/PAY/boards/101', name: 'Sprint board' }, { url: 'https://acme.example.atlassian.net/jira/dashboards/20077' }] }));
    expect(stats.errors).toEqual([]);
    const cat = (id: string) => items.find((i) => i.id === id)?.category;
    expect(cat('jira:assigned:PAY-1')).toBe('Sprint board');
    // No name of yours: the dashboard's own name.
    expect(cat('jira:assigned:PAY-2')).toBe('Payments overview');
    // The approval is looked up in each scope: it sits behind the dashboard's filter.
    expect(cat('jira:approval:PAY-9')).toBe('Payments overview');
    expect(stats.notes?.join(' · ')).toMatch(/board 101 "Team Sprint" ok · dashboard 20077 "Payments overview" ok/);
    expect(seen.every((s) => s.startsWith('GET /rest/'))).toBe(true);
  });

  it('with "all", an issue on none of your boards is "Jira · other"', async () => {
    const { items } = await poll(config({ assignedScope: 'all', boards: [{ url: 'https://acme.example.atlassian.net/jira/software/c/projects/PAY/boards/101', name: 'Sprint board' }] }));
    expect(items.find((i) => i.id === 'jira:assigned:OPS-5')?.category).toBe(OTHER_CATEGORY);
    expect(items.find((i) => i.id === 'jira:assigned:PAY-1')?.category).toBe('Sprint board');
  });

  it('a dashboard without a filter is an error that says what to paste, never every issue', async () => {
    const { items, stats } = await poll(config({ boards: [{ url: 'https://acme.example.atlassian.net/jira/dashboards/20077' }].map(() => ({ url: 'https://acme.example.atlassian.net/issues/?jql=' })) }));
    expect(items).toEqual([]);
    expect(stats.errors.join(' ')).toMatch(/not a board, dashboard, filter or JQL link/);
  });
});

describe('card categories everywhere', () => {
  const item = (over: Partial<InboxItem>): InboxItem => ({ id: 'x', source: 'gitlab', kind: 'mr', title: 't', createdAt: NOW.toISOString(), keys: [], ...over });
  it('your board name wins; else the tool', () => {
    expect(itemCategory(item({ source: 'jira', kind: 'issue', category: 'Payments sprint' }))).toBe('Payments sprint');
    expect(itemCategory(item({ source: 'jira-2', kind: 'issue' }))).toBe('Jira');
    expect(itemCategory(item({ source: 'microsoft', kind: 'mention', labels: ['mail'] }))).toBe('Outlook');
    expect(itemCategory(item({ source: 'microsoft', kind: 'mention', labels: ['chat'], status: 'watched chat', project: 'Release crew' }))).toBe('Release crew');
    expect(itemCategory(item({ source: 'argocd-2', kind: 'app' }))).toBe('Argo CD');
    // An MR card linked to a Jira issue shows the issue's board.
    const mr = item({});
    const jira = item({ source: 'jira', kind: 'issue', category: 'Payments kanban' });
    expect(cardCategory({ lead: mr, items: [{ item: mr, verdict: {} as never }, { item: jira, verdict: {} as never }] })).toBe('Payments kanban');
  });
});

describe('Teams: watched group chats, alerts to your private chat', () => {
  it('reads the chat id and the tenant from a copied link', () => {
    const link = 'https://teams.microsoft.com/l/chat/19%3Aabc123def%40thread.v2/conversations?context=%7B%22contextType%22%3A%22chat%22%7D&tenantId=00000000-1111-2222-3333-444444444444';
    expect(chatIdOf(link)).toBe('19:abc123def@thread.v2');
    expect(tenantOf(link)).toBe('00000000-1111-2222-3333-444444444444');
    expect(chatIdOf('19:xyz@thread.v2')).toBe('19:xyz@thread.v2');
    expect(chatIdOf('https://example.com/not-teams')).toBeUndefined();
  });

  it('in a watched group chat every new message from others waits on you; elsewhere only mentions', () => {
    const msgs = [
      { id: '1', createdDateTime: '2026-12-17T08:00:00Z', from: { user: { id: 'u-ana', displayName: 'Ana' } }, body: { content: 'deploy at 3?' } },
      { id: '2', createdDateTime: '2026-12-17T08:05:00Z', from: { user: { id: 'u-bo', displayName: 'Bo' } }, body: { content: 'ok' } },
    ];
    expect(waitingMessages(msgs, 'u-me', { chatType: 'group' }, '2026-12-16T00:00:00Z', true, true)).toHaveLength(2);
    expect(waitingMessages(msgs, 'u-me', { chatType: 'group' }, '2026-12-16T00:00:00Z', true, false)).toHaveLength(0);
  });

  it('the wizard sends alerts to the chat with Flow bot, never a group chat', () => {
    const text = TEAMS_PRIVATE_CHAT_HOWTO.join('\n');
    expect(text).toMatch(/Chat with Flow bot/);
    expect(text).toMatch(/not to a group chat/);
  });
});

describe('wizard menu', () => {
  it('names every part, and friendly names lead to them', () => {
    expect(SECTION_KEYS).toEqual(['code', 'jira', 'deploys', 'calendar', 'agents', 'alerts', 'teams', 'health', 'service']);
    expect(sectionKey('gitlab')).toBe('code');
    expect(sectionKey('ARGOCD')).toBe('deploys');
    expect(sectionKey('chat')).toBe('teams');
    expect(sectionKey('nope')).toBeUndefined();
  });

  it('shows each part with its state and what it holds', () => {
    const lines = menuLines(
      [
        { title: 'Jira boards and dashboards', state: 'ok', text: 'Payments: Sprint, Kanban' },
        { title: 'Deploys (Argo CD)', state: 'warn', text: 'Prod · ARGOCD_TOKEN missing' },
        { title: 'Health checks after a deploy', state: 'none', text: 'not set up' },
      ],
      1,
      60,
    );
    expect(lines[0]).toContain('1. ✓ Jira boards and dashboards');
    expect(lines[1]).toMatch(/^› 2\. ✗ Deploys/);
    expect(lines[2]).toContain('3. · Health checks');
    expect(lines.every((l) => l.length <= 60)).toBe(true);
  });
});

describe('doctor after the wizard', () => {
  it('brief: what works and what to fix, the rest as one count', async () => {
    const { formatDoctor } = await import('../src/commands/doctor.js');
    const checks = [
      { name: 'jira', state: 'ok' as const, detail: 'REST · 2 boards' },
      { name: 'gitlab', state: 'fix' as const, detail: 'GITLAB_TOKEN not set' },
      { name: 'argocd', state: 'off' as const, detail: 'not set up' },
      { name: 'health checks', state: 'off' as const, detail: 'off' },
    ];
    const brief = formatDoctor(checks, false, { brief: true });
    expect(brief).toContain('jira');
    expect(brief).toContain('gitlab');
    expect(brief).not.toContain('argocd');
    expect(brief).toContain('2 not set up or off: dev-inbox doctor lists them');
    expect(formatDoctor(checks)).toContain('argocd');
  });
});
