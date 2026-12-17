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
  id: number;
  /** Your name for the board, shown on its cards ("Spring board", "Incident Management"). Default: Jira's name. */
  name?: string;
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

export function createJiraRestAdapter(config: SourceConfig): SourceAdapter {
  const id = config.id;
  const opts = (config.options ?? {}) as unknown as JiraRestOptions;
  const site = (opts.siteUrl ?? '').replace(/\/+$/, '');
  const approvalStatuses = opts.approvalStatuses?.length ? opts.approvalStatuses : DEFAULT_APPROVAL_STATUSES;
  const max = opts.maxResults ?? 50;
  const boardMax = opts.boardMax ?? 25;
  return {
    id,
    type: 'jira-rest',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      const [me, ...configs] = await Promise.all([
        ctx.call<Me>('GET /rest/api/3/myself'),
        ...(opts.boards ?? []).map((b) => ctx.call<BoardConfig>(`GET /rest/agile/1.0/board/${Number(b.id)}/configuration`)),
      ]);
      if (!me) return [];
      ctx.note?.(`signed in as ${me.displayName ?? me.accountId}`);
      const boards = configs.filter((c): c is BoardConfig => !!c);
      for (const b of boards) ctx.note?.(`board ${b.id} "${b.name}" ok`);
      // A board that cannot be read is an error (recorded by call); its scope is left out, never widened.
      const scopes = boards.map(boardScope).filter((s): s is string => !!s);
      const useBoards = (opts.assignedScope ?? (opts.boards?.length ? 'boards' : 'all')) === 'boards';
      if (useBoards && opts.boards?.length && !scopes.length) return [];
      const jql = jiraRestJql(useBoards ? scopes : [], approvalStatuses);
      const column = new Map<string, string>();
      for (const b of boards) for (const c of b.columnConfig?.columns ?? []) for (const s of c.statuses) if (!column.has(s.id)) column.set(s.id, c.name);
      // Your name for a board wins over Jira's ("Spring board" rather than "PSE sprint board").
      const labelOf = (b: BoardConfig) => {
        const own = opts.boards?.find((r) => Number(r.id) === b.id)?.name;
        return [opts.label, own ?? b.name].filter(Boolean).join(' · ');
      };
      // With two or more boards, "assigned to me" runs per board, so each card says which board it is on.
      const perBoard = useBoards && boards.length > 1 && boards.length <= 6;
      const [assignedAll, approvals, ...lists] = await Promise.all([
        perBoard ? Promise.resolve(undefined) : search(ctx, jql.assigned, max),
        search(ctx, jql.approvals, max),
        ...(perBoard ? boards.map((b) => (boardScope(b) ? search(ctx, jiraRestJql([boardScope(b)!], approvalStatuses).assigned, max) : Promise.resolve([]))) : []),
        ...(boardMax > 0 ? boards.map((b) => (boardScope(b) ? search(ctx, jql.board(boardScope(b)!), boardMax) : Promise.resolve([]))) : []),
      ]);
      const assignedLists = perBoard ? lists.slice(0, boards.length) : [];
      const boardLists = perBoard ? lists.slice(boards.length) : lists;
      const boardOf = new Map<string, string>();
      assignedLists.forEach((l, n) => {
        for (const i of l ?? []) if (!boardOf.has(i.key)) boardOf.set(i.key, labelOf(boards[n]!));
      });
      const assigned = perBoard ? (assignedLists.every((l) => l === undefined) ? undefined : [...new Map(assignedLists.flatMap((l) => l ?? []).map((i) => [i.key, i])).values()]) : assignedAll;
      ctx.note?.(`assigned to me: ${assigned?.length ?? '?'} · approvals: ${approvals?.length ?? '?'}${boardLists.length ? ` · board items: ${boardLists.map((l) => l?.length ?? '?').join('+')}` : ''}`);
      const common = (i: RestIssue) => ({
        source: id,
        title: i.fields.summary ?? i.key,
        url: site ? `${site}/browse/${i.key}` : undefined,
        project: i.key.split('-')[0],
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
          ...withProject(boardOf.get(i.key) ?? (boards.length === 1 ? labelOf(boards[0]!) : opts.label)),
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
      boardLists.forEach((list, n) => {
        const b = boards[n]!;
        for (const i of list ?? []) items.push({ ...common(i), id: `${id}:board:${b.id}:${i.key}`, kind: 'issue', project: labelOf(b), author: i.fields.assignee?.displayName ?? 'unassigned', labels: ['board'] });
      });
      return items;
    },
  };
}
