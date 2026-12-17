import type { InboxItem } from '../core/item.js';
import { DEFAULT_APPROVAL_STATUSES } from './jira.js';
import type { PollContext, SourceAdapter, SourceConfig } from './types.js';

/**
 * Jira Cloud over its REST API with a personal API token (no MCP server, no Rovo admin setting).
 * One poll: who am I (/rest/api/3/myself), each board's configuration (filter, columns), then JQL
 * searches with token pagination (/rest/api/3/search/jql): "assigned to me" and approvals in the board
 * scope, plus the open board items of the team. Board scope uses the board's own filter, so the
 * deprecated offset routes are not needed.
 */
export interface JiraBoardRef {
  /** A board id (older configs). A `url` says more and wins. */
  id?: number;
  /** Your name for it, shown on its cards as their category ("Spring board", "Incidents"). Default: Jira's name. */
  name?: string;
  /** The page you copied from Jira: a board, a dashboard, a saved filter or a JQL search. */
  url?: string;
}

/** What a pasted Jira page reads: a board's issues, a dashboard's filters, a saved filter, or a JQL search. */
export type JiraView = { kind: 'board'; id: number } | { kind: 'dashboard'; id: number } | { kind: 'filter'; id: number } | { kind: 'jql'; jql: string };

/**
 * A Jira page URL to what it shows. Boards: …/boards/128 or RapidBoard.jspa?rapidView=128. Dashboards:
 * …/jira/dashboards/123 or Dashboard.jspa?selectPageId=123. Filters: …?filter=10042. Searches: …?jql=….
 */
export function parseJiraUrl(input: string): { site?: string; view?: JiraView; error?: string } {
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`);
  } catch {
    return { error: 'not a URL' };
  }
  const site = `${u.protocol}//${u.host}`;
  const q = u.searchParams;
  const num = (v: string | null | undefined) => (v && /^\d+$/.test(v) ? Number(v) : undefined);
  const board = num(/\/boards\/(\d+)/.exec(u.pathname)?.[1]) ?? num(q.get('rapidView'));
  if (board) return { site, view: { kind: 'board', id: board } };
  const dashboard = num(/\/dashboards\/(\d+)/.exec(u.pathname)?.[1]) ?? num(q.get('selectPageId'));
  if (dashboard) return { site, view: { kind: 'dashboard', id: dashboard } };
  const filter = num(q.get('filter')) ?? num(/\/filters\/(\d+)/.exec(u.pathname)?.[1]);
  if (filter) return { site, view: { kind: 'filter', id: filter } };
  const jql = q.get('jql')?.trim();
  if (jql) return { site, view: { kind: 'jql', jql: withoutOrder(jql) } };
  if (/dashboard/i.test(u.pathname)) return { site, error: 'this is the default dashboard: open the dashboard you mean and copy its link (it ends in /dashboards/<number>)' };
  return { site, error: 'not a board, dashboard, filter or JQL search link' };
}

/** The view of a configured entry: its URL, else the old board id. */
export function viewOf(ref: JiraBoardRef): JiraView | undefined {
  if (ref.url) return parseJiraUrl(ref.url).view;
  return Number.isInteger(Number(ref.id)) && Number(ref.id) > 0 ? { kind: 'board', id: Number(ref.id) } : undefined;
}

const withoutOrder = (jql: string) => jql.replace(/\s+ORDER\s+BY\s[\s\S]*$/i, '').trim();

/**
 * Filters and searches behind a dashboard's gadgets. Gadgets keep them in item properties, as
 * "filter-10042", { filterId: 10042 } or "jql-project = PAY": everything that looks like one is taken.
 */
export function gadgetScopes(value: unknown, out: { filters: Set<number>; jql: Set<string> } = { filters: new Set(), jql: new Set() }, key = '') {
  if (typeof value === 'string') {
    const f = /^filter-(\d+)$/.exec(value.trim());
    if (f) out.filters.add(Number(f[1]));
    else if (/^jql-/.test(value.trim())) out.jql.add(withoutOrder(value.trim().slice(4)));
    else if (/filter/i.test(key) && /^\d+$/.test(value.trim())) out.filters.add(Number(value.trim()));
    else if (/^jql$/i.test(key) && value.trim()) out.jql.add(withoutOrder(value.trim()));
    else if (value.trim().startsWith('{')) {
      try {
        gadgetScopes(JSON.parse(value), out);
      } catch {
        // not JSON
      }
    }
  } else if (typeof value === 'number' && /filter/i.test(key) && value > 0) out.filters.add(value);
  else if (Array.isArray(value)) for (const v of value) gadgetScopes(v, out, key);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) gadgetScopes(v, out, k);
  return out;
}

export interface JiraRestOptions {
  /** https://your-company.atlassian.net: used for browse links. */
  siteUrl: string;
  /** Your name for this Jira when you have more than one ("Incident Jira"); shown with the boards. */
  label?: string;
  boards?: JiraBoardRef[];
  approvalStatuses?: string[];
  /** "boards" (default with boards): only issues in the boards; "all": every issue assigned to me. */
  assignedScope?: 'boards' | 'all';
  /** Team items shown per board (not assigned to me). 0 turns the board list off. Default 25. */
  boardMax?: number;
  /** Results per query, all pages together. Default 50. */
  maxResults?: number;
}

interface Me {
  accountId: string;
  displayName?: string;
}
interface BoardConfig {
  id: number;
  name: string;
  type?: string;
  filter?: { id: string };
  subQuery?: { query?: string };
  columnConfig?: { columns: Array<{ name: string; statuses: Array<{ id: string }> }> };
}
export interface RestIssue {
  key: string;
  fields: {
    summary?: string;
    status?: { id?: string; name: string; statusCategory?: { key: string } };
    priority?: { name: string } | null;
    reporter?: { accountId: string; displayName?: string } | null;
    assignee?: { accountId: string; displayName?: string } | null;
    updated: string;
  };
}
interface SearchPage {
  issues?: RestIssue[];
  nextPageToken?: string;
  isLast?: boolean;
}

const withProject = (project: string | undefined) => (project ? { project } : {});
const FIELDS = 'summary,status,priority,reporter,assignee,updated';
const quoted = (xs: string[]) => xs.map((s) => `"${s.replace(/"/g, '\\"')}"`).join(', ');

/** JQL for one board: its saved filter, the open sprint for scrum boards, the sub-filter for Kanban. */
export function boardScope(b: BoardConfig): string | undefined {
  if (!b.filter?.id) return undefined;
  const parts = [`filter = ${Number(b.filter.id)}`];
  if (b.type === 'scrum') parts.push('sprint in openSprints()');
  if (b.subQuery?.query) parts.push(`(${b.subQuery.query})`);
  return parts.join(' AND ');
}

export function jiraRestJql(scopes: string[], approvalStatuses: string[]) {
  const scope = scopes.length ? `(${scopes.map((s) => `(${s})`).join(' OR ')}) AND ` : '';
  const list = quoted(approvalStatuses);
  return {
    assigned: `${scope}assignee = currentUser() AND statusCategory != Done AND status not in (${list}) ORDER BY updated DESC`,
    approvals: `${scope}assignee = currentUser() AND status in (${list}) ORDER BY updated ASC`,
    board: (s: string) => `${s} AND statusCategory != Done AND (assignee != currentUser() OR assignee is EMPTY) ORDER BY updated DESC`,
  };
}

async function search(ctx: PollContext, jql: string, max: number): Promise<RestIssue[] | undefined> {
  const out: RestIssue[] = [];
  let token: string | undefined;
  for (let page = 0; page < 5 && out.length < max; page++) {
    const r = await ctx.call<SearchPage>('GET /rest/api/3/search/jql', { jql, fields: FIELDS, maxResults: Math.min(50, max - out.length), nextPageToken: token });
    if (!r) return page === 0 ? undefined : out;
    out.push(...(r.issues ?? []));
    token = r.nextPageToken;
    if (!token || r.isLast) break;
  }
  return out;
}

/** One place to read issues from: a board, a dashboard, a filter or a search, with its category name. */
export interface JiraScope {
  /** Stable part of item ids: the board id (as before 0.5), or filter-N, dashboard-N, jql-N. */
  key: string;
  name: string;
  jql: string;
  board?: BoardConfig;
}

/** Category of cards that are on none of your named boards (assigned to you elsewhere). */
export const OTHER_CATEGORY = 'Jira · other';

const DASHBOARD_TTL_MS = 60 * 60_000;

export function createJiraRestAdapter(config: SourceConfig): SourceAdapter {
  const id = config.id;
  const opts = (config.options ?? {}) as unknown as JiraRestOptions;
  const site = (opts.siteUrl ?? '').replace(/\/+$/, '');
  const approvalStatuses = opts.approvalStatuses?.length ? opts.approvalStatuses : DEFAULT_APPROVAL_STATUSES;
  const max = opts.maxResults ?? 50;
  const boardMax = opts.boardMax ?? 25;
  const refs = opts.boards ?? [];
  /** Dashboards change rarely and cost several calls: their filters are read once an hour. */
  const dashboards = new Map<number, { at: number; name: string; jql?: string }>();
  // Your name wins over Jira's. The Jira's own label comes first only when the name does not say it already.
  const named = (own: string | undefined, jiraName: string) => {
    const name = own ?? jiraName;
    return opts.label && !name.toLowerCase().startsWith(opts.label.toLowerCase()) ? `${opts.label} · ${name}` : name;
  };

  async function dashboardScope(ctx: PollContext, dash: number): Promise<{ name: string; jql?: string } | undefined> {
    const hit = dashboards.get(dash);
    if (hit && ctx.now.getTime() - hit.at < DASHBOARD_TTL_MS) return hit;
    const [info, list] = await Promise.all([
      ctx.call<{ id: string; name?: string }>(`GET /rest/api/3/dashboard/${dash}`),
      ctx.call<{ gadgets?: Array<{ id: number; title?: string }> }>(`GET /rest/api/3/dashboard/${dash}/gadget`),
    ]);
    if (!info || !list) return undefined;
    const found = { filters: new Set<number>(), jql: new Set<string>() };
    await Promise.all(
      (list.gadgets ?? []).slice(0, 20).map(async (g) => {
        const keys = await ctx.call<{ keys?: Array<{ key: string }> }>(`GET /rest/api/3/dashboard/${dash}/items/${g.id}/properties`, {}, { optional: true });
        const values = await Promise.all((keys?.keys ?? []).slice(0, 10).map((k) => ctx.call<{ value?: unknown }>(`GET /rest/api/3/dashboard/${dash}/items/${g.id}/properties/${encodeURIComponent(k.key)}`, {}, { optional: true })));
        for (const v of values) gadgetScopes(v?.value, found);
      }),
    );
    const parts = [...[...found.filters].map((f) => `filter = ${f}`), ...found.jql];
    const out = { at: ctx.now.getTime(), name: info.name ?? `Dashboard ${dash}`, jql: parts.length ? parts.map((x) => `(${x})`).join(' OR ') : undefined };
    dashboards.set(dash, out);
    return out;
  }

  /** Every configured page as a JQL scope. One that cannot be read is left out (an error), never widened. */
  async function scopes(ctx: PollContext, notes: string[]): Promise<JiraScope[]> {
    const out = await Promise.all(
      refs.map(async (ref, n): Promise<JiraScope | undefined> => {
        const view = viewOf(ref);
        if (!view) {
          ctx.warn(`"${ref.name ?? ref.url ?? ref.id}" is not a board, dashboard, filter or JQL link: left out`);
          return undefined;
        }
        if (view.kind === 'board') {
          const b = await ctx.call<BoardConfig>(`GET /rest/agile/1.0/board/${view.id}/configuration`);
          const jql = b && boardScope(b);
          if (b) notes[n] = `board ${b.id} "${b.name}" ok`;
          return b && jql ? { key: String(view.id), name: named(ref.name, b.name), jql, board: b } : undefined;
        }
        if (view.kind === 'filter') {
          const f = ref.name ? undefined : await ctx.call<{ name?: string }>(`GET /rest/api/3/filter/${view.id}`, {}, { optional: true });
          notes[n] = `filter ${view.id} "${ref.name ?? f?.name ?? view.id}" ok`;
          return { key: `filter-${view.id}`, name: named(ref.name, f?.name ?? `Filter ${view.id}`), jql: `filter = ${view.id}` };
        }
        if (view.kind === 'jql') return { key: `jql-${n + 1}`, name: named(ref.name, 'JQL search'), jql: view.jql };
        const d = await dashboardScope(ctx, view.id);
        if (!d) return undefined;
        if (!d.jql) {
          ctx.warn(`dashboard ${view.id} "${d.name}": no filter found in its gadgets. Paste the link of the board or filter it shows instead.`);
          return undefined;
        }
        notes[n] = `dashboard ${view.id} "${d.name}" ok`;
        return { key: `dashboard-${view.id}`, name: named(ref.name, d.name), jql: d.jql };
      }),
    );
    return out.filter((x): x is JiraScope => !!x);
  }

  return {
    id,
    type: 'jira-rest',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      const notes: string[] = [];
      const [me, all] = await Promise.all([ctx.call<Me>('GET /rest/api/3/myself'), scopes(ctx, notes)]);
      if (!me) return [];
      ctx.note?.(`signed in as ${me.displayName ?? me.accountId}`);
      for (const n of notes) if (n) ctx.note?.(n);
      const useBoards = (opts.assignedScope ?? (refs.length ? 'boards' : 'all')) === 'boards';
      // Nothing configured could be read: no cards rather than every issue of the site.
      if (useBoards && refs.length && !all.length) return [];
      const jql = jiraRestJql(useBoards ? all.map((x) => x.jql) : [], approvalStatuses);
      const column = new Map<string, string>();
      for (const x of all) for (const c of x.board?.columnConfig?.columns ?? []) for (const st of c.statuses) if (!column.has(st.id)) column.set(st.id, c.name);
      // With two or more scopes, "assigned to me" runs per scope, so each card says where it is.
      const perScope = useBoards && all.length > 1 && all.length <= 6;
      const [assignedAll, approvals, ...lists] = await Promise.all([
        perScope ? Promise.resolve(undefined) : search(ctx, jql.assigned, max),
        search(ctx, jql.approvals, max),
        ...(perScope ? all.map((x) => search(ctx, jiraRestJql([x.jql], approvalStatuses).assigned, max)) : []),
        ...(boardMax > 0 ? all.map((x) => search(ctx, jql.board(x.jql), boardMax)) : []),
      ]);
      const assignedLists = perScope ? lists.slice(0, all.length) : [];
      const scopeLists = perScope ? lists.slice(all.length) : lists;
      const category = new Map<string, string>();
      assignedLists.forEach((l, n) => {
        for (const i of l ?? []) if (!category.has(i.key)) category.set(i.key, all[n]!.name);
      });
      scopeLists.forEach((l, n) => {
        for (const i of l ?? []) if (!category.has(i.key)) category.set(i.key, all[n]!.name);
      });
      const assigned = perScope ? (assignedLists.every((l) => l === undefined) ? undefined : [...new Map(assignedLists.flatMap((l) => l ?? []).map((i) => [i.key, i])).values()]) : assignedAll;
      // Which named board is an approval (or, with "all", an assigned issue) on? One small search per scope.
      const unknown = [...new Set([...(approvals ?? []), ...(assigned ?? [])].map((i) => i.key).filter((k) => !category.has(k)))];
      if (unknown.length && all.length === 1 && useBoards) for (const k of unknown) category.set(k, all[0]!.name);
      else if (unknown.length && all.length) {
        const found = await Promise.all(all.map((x) => search(ctx, `(${x.jql}) AND key in (${unknown.slice(0, 50).join(', ')})`, Math.min(50, unknown.length))));
        found.forEach((l, n) => {
          for (const i of l ?? []) if (!category.has(i.key)) category.set(i.key, all[n]!.name);
        });
      }
      const other = opts.label ? `${opts.label} · other` : OTHER_CATEGORY;
      ctx.note?.(`assigned to me: ${assigned?.length ?? '?'} · approvals: ${approvals?.length ?? '?'}${scopeLists.length ? ` · board items: ${scopeLists.map((l) => l?.length ?? '?').join('+')}` : ''}`);
      const common = (i: RestIssue) => ({
        source: id,
        title: i.fields.summary ?? i.key,
        url: site ? `${site}/browse/${i.key}` : undefined,
        project: i.key.split('-')[0],
        category: category.get(i.key) ?? other,
        author: i.fields.reporter?.displayName,
        createdAt: i.fields.updated,
        status: (i.fields.status?.id && column.get(i.fields.status.id)) || i.fields.status?.name,
        priority: i.fields.priority?.name,
        ref: i.key,
        keys: [`issue:${i.key}`],
      });
      const items: InboxItem[] = [
        ...(assigned ?? []).map((i): InboxItem => ({
          ...common(i),
          id: `${id}:assigned:${i.key}`,
          kind: 'issue',
          mine: true,
          labels: ['assigned'],
          ...withProject(category.get(i.key) ?? opts.label),
        })),
        ...(approvals ?? []).map((i): InboxItem => ({
          ...common(i),
          id: `${id}:approval:${i.key}`,
          kind: 'approval',
          labels: ['assigned', 'approval'],
          ...(!i.fields.reporter || i.fields.reporter.accountId === me.accountId
            ? { mine: true }
            : { waiting: { who: i.fields.reporter.displayName ?? 'Someone', since: i.fields.updated, for: 'approval' as const } }),
        })),
      ];
      scopeLists.forEach((list, n) => {
        const x = all[n]!;
        for (const i of list ?? []) items.push({ ...common(i), id: `${id}:board:${x.key}:${i.key}`, kind: 'issue', project: x.name, category: x.name, author: i.fields.assignee?.displayName ?? 'unassigned', labels: ['board'] });
      });
      return items;
    },
  };
}
