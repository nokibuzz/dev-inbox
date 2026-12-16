import type { InboxItem } from '../core/item.js';
import type { GlMergeRequest, GlPipeline, GlTodo, GlUser } from '../synthetic/gitlabData.js';
import { fromMerged, fromMyMergeRequest, fromReview, fromTodo, mergeSha, mrKeys, type GitlabOptions, type GlMergeRequestDetail } from './gitlab.js';
import type { PollContext, SourceAdapter, SourceConfig } from './types.js';

/**
 * GitLab over its REST API with a personal access token (scope read_api), no MCP server.
 * Three lists by role: "My MRs" (author), "Assigned to me" (assignee) and "Waiting for my review"
 * (reviewer). One MR is one card, with every role as a label. "Waiting for my review" uses the real
 * reviewer assignment and the approvals API: not mine, not a draft, not approved by me yet.
 */
export interface GitlabRestOptions extends GitlabOptions {
  /** Only MRs in these groups (full path, e.g. "acme/payments"), sub-groups included. */
  groups?: string[];
  /** Only MRs in these projects (full path). Combined with groups. */
  projects?: string[];
  /** At most this many approval checks per poll. Default 20. */
  approvalsMax?: number;
}

type Me = GlUser & { id: number };
type RestMr = GlMergeRequest & { author: GlUser & { id?: number }; reviewers: Array<GlUser & { id?: number }>; assignees: Array<GlUser & { id?: number }> };
type Role = 'author' | 'assignee' | 'reviewer';
interface Approvals {
  approved_by?: Array<{ user: { id: number } }>;
}

const enc = (path: string) => encodeURIComponent(path.replace(/^\/+|\/+$/g, ''));

export function mrBases(opts: Pick<GitlabRestOptions, 'groups' | 'projects'>): string[] {
  const bases = [...(opts.groups ?? []).map((g) => `/groups/${enc(g)}/merge_requests`), ...(opts.projects ?? []).map((p) => `/projects/${enc(p)}/merge_requests`)];
  return bases.length ? bases : ['/merge_requests'];
}

async function listAll(ctx: PollContext, base: string, query: Record<string, unknown>, pages = 3): Promise<RestMr[] | undefined> {
  const out: RestMr[] = [];
  for (let page = 1; page <= pages; page++) {
    const r = await ctx.call<RestMr[]>(`GET ${base}`, { ...query, per_page: 100, page });
    if (!r) return page === 1 ? undefined : out;
    out.push(...r);
    if (r.length < 100) break;
  }
  return out;
}

export interface RoleMr {
  mr: RestMr;
  roles: Set<Role>;
}

/** One entry per MR (instance + project + IID), with every role I have on it. */
export function mergeRoles(lists: Array<[Role, RestMr[] | undefined]>): RoleMr[] {
  const byKey = new Map<string, RoleMr>();
  for (const [role, list] of lists)
    for (const mr of list ?? []) {
      const key = `${mr.project_id}!${mr.iid}`;
      const seen = byKey.get(key) ?? { mr, roles: new Set<Role>() };
      seen.roles.add(role);
      byKey.set(key, seen);
    }
  return [...byKey.values()];
}

const isDraft = (m: GlMergeRequest) => m.draft ?? /^(draft|wip)\b/i.test(m.title);

export function createGitlabRestAdapter(config: SourceConfig): SourceAdapter {
  const id = config.id;
  const opts = (config.options ?? {}) as GitlabRestOptions;
  const bases = mrBases(opts);
  const followHours = opts.followHours ?? 24;
  return {
    id,
    type: 'gitlab-rest',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      const me = await ctx.call<Me>('GET /user');
      if (!me) return [];
      ctx.note?.(`signed in as ${me.username}`);
      const since = new Date(ctx.now.getTime() - followHours * 3_600_000).toISOString();
      const scopeAll = bases[0] === '/merge_requests' ? { scope: 'all' } : {};
      const open = { state: 'opened', ...scopeAll };
      const collect = (q: Record<string, unknown>) => Promise.all(bases.map((b) => listAll(ctx, b, q))).then((rs) => (rs.every((r) => r === undefined) ? undefined : rs.flatMap((r) => r ?? [])));
      const [authored, assigned, reviewing, todos, merged] = await Promise.all([
        collect({ ...open, author_id: me.id }),
        collect({ ...open, assignee_id: me.id }),
        collect({ ...open, reviewer_id: me.id }),
        ctx.call<GlTodo[]>('GET /todos', { state: 'pending', per_page: 50 }),
        collect({ state: 'merged', ...scopeAll, author_id: me.id, updated_after: since }),
      ]);
      const all = mergeRoles([['author', authored], ['assignee', assigned], ['reviewer', reviewing]]);
      ctx.note?.(`my MRs: ${authored?.length ?? '?'} · assigned: ${assigned?.length ?? '?'} · review requests: ${reviewing?.length ?? '?'}${opts.groups?.length ? ` · groups: ${opts.groups.join(', ')}` : ''}`);

      // Review candidates: I am a reviewer, not the author, not a draft. Then ask who approved.
      const candidates = all.filter((r) => r.roles.has('reviewer') && r.mr.author.username !== me.username && !isDraft(r.mr)).slice(0, opts.approvalsMax ?? 20);
      const approvals = await Promise.all(candidates.map((r) => ctx.call<Approvals>(`GET /projects/${r.mr.project_id}/merge_requests/${r.mr.iid}/approvals`, {}, { optional: true })));
      const approvalOf = new Map(candidates.map((r, i) => [r, approvals[i]]));

      // Size and CI: one optional detail call per open MR, bounded.
      const wanted = all.slice(0, opts.detailMax ?? 15);
      const details = await Promise.all(wanted.map((r) => ctx.call<GlMergeRequestDetail & { head_pipeline?: (GlPipeline & { status: string }) | null }>(`GET /projects/${r.mr.project_id}/merge_requests/${r.mr.iid}`, {}, { optional: true })));
      const detailOf = new Map(wanted.map((r, i) => [r, details[i]]));

      const items: InboxItem[] = [];
      for (const r of all) {
        const { mr, roles } = r;
        const labels = [...roles].sort();
        const d = detailOf.get(r);
        const mine = roles.has('author') || roles.has('assignee');
        if (candidates.includes(r)) {
          const a = approvalOf.get(r);
          const approvedByMe = a?.approved_by?.some((x) => x.user.id === me.id);
          if (!approvedByMe) {
            const item = fromReview(id, mr, d ?? undefined, opts.agents);
            items.push({ ...item, keys: mrKeys(mr, true), labels, status: a ? 'awaiting your review' : 'review assigned · approval state unknown' });
            continue;
          }
          if (!mine) {
            items.push({ ...fromReview(id, mr, d ?? undefined, opts.agents), kind: 'other', waiting: undefined, keys: mrKeys(mr, true), labels, status: 'approved by you' });
            continue;
          }
        }
        if (mine) {
          items.push({ ...fromMyMergeRequest(id, mr, d ?? undefined, opts.agents), keys: mrKeys(mr, true), labels });
          const p = d?.head_pipeline;
          if (p?.status === 'failed' && roles.has('author'))
            items.push({ id: `${id}:pipeline:${p.id ?? mr.id}`, source: id, kind: 'pipeline', title: `Pipeline failed on ${mr.source_branch}`, url: p.web_url ?? mr.web_url, project: mr.references.full.split('!')[0], author: me.username, createdAt: p.updated_at ?? mr.updated_at, mine: true, status: 'failed', ref: mr.source_branch, keys: mrKeys(mr, true), labels: ['author'] });
        } else if (roles.has('reviewer') && isDraft(mr)) {
          items.push({ ...fromReview(id, mr, d ?? undefined, opts.agents), kind: 'other', waiting: undefined, keys: mrKeys(mr, true), labels, status: 'draft · review later' });
        }
      }

      // Deploy follow-through: my merges of the last hours and the pipeline on their target branch.
      const recent = (merged ?? [])
        .filter((m) => m.merged_at && m.merged_at >= since && mergeSha(m))
        .sort((a, b) => b.merged_at!.localeCompare(a.merged_at!))
        .slice(0, opts.followMax ?? 5);
      const targetPipelines = await Promise.all(recent.map((m) => ctx.call<GlPipeline[]>(`GET /projects/${m.project_id}/pipelines`, { ref: m.target_branch, sha: mergeSha(m), per_page: 5 }, { optional: true })));
      recent.forEach((m, i) => items.push(fromMerged(id, m, [...(targetPipelines[i] ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at))[0])));
      for (const t of todos ?? []) items.push(fromTodo(id, t, me));
      return items;
    },
  };
}
