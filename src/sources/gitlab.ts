import { issueKeys, type InboxItem } from '../core/item.js';
import type { GlMergeRequest, GlPipeline, GlTodo, GlUser } from '../synthetic/gitlabData.js';
import type { PollContext, SourceAdapter, SourceConfig } from './types.js';

/**
 * GitLab through the official GitLab MCP server's tool names. One poll is two rounds of calls:
 * `get_user`, then todos, my MRs, review requests and my pipelines in parallel. Code decides
 * every call; no model pages through GitLab (lesson from Bootscope: turns decide cost).
 */
export function createGitlabAdapter(config: SourceConfig): SourceAdapter {
  const id = config.id;
  return {
    id,
    type: 'gitlab',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      const me = await ctx.call<GlUser>('get_user', {});
      if (!me) return [];
      const [todos, mine, assigned, reviews, pipelines] = await Promise.all([
        ctx.call<GlTodo[]>('list_todos', { state: 'pending' }),
        ctx.call<GlMergeRequest[]>('list_merge_requests', { scope: 'created_by_me', state: 'opened' }),
        ctx.call<GlMergeRequest[]>('list_merge_requests', { scope: 'assigned_to_me', state: 'opened' }),
        ctx.call<GlMergeRequest[]>('list_merge_requests', { scope: 'review_requested', state: 'opened' }),
        ctx.call<GlPipeline[]>('list_pipelines', { username: me.username }),
      ]);
      const myMrs = [...new Map([...(mine ?? []), ...(assigned ?? [])].map((m) => [m.id, m])).values()];
      return [
        ...(todos ?? []).map((t) => fromTodo(id, t, me)),
        ...myMrs.map((m) => fromMyMergeRequest(id, m)),
        ...(reviews ?? []).filter((m) => m.author.username !== me.username).map((m) => fromReview(id, m)),
        ...latestFailedPipelines(pipelines ?? []).map((p) => fromPipeline(id, p, me)),
      ];
    },
  };
}

const mrProject = (m: GlMergeRequest) => m.references.full.split('!')[0] ?? '';
const branchKey = (project: string, ref: string) => `branch:${project}@${ref}`;

function mrKeys(m: GlMergeRequest): string[] {
  return [`mr:${m.references.full}`, branchKey(mrProject(m), m.source_branch), ...issueKeys(m.title, m.source_branch.toUpperCase())];
}

export function fromTodo(source: string, t: GlTodo, me: GlUser): InboxItem {
  const project = t.project.path_with_namespace;
  const isMr = t.target_type === 'MergeRequest';
  const ref = `${project}${isMr ? '!' : '#'}${t.target.iid}`;
  const base = {
    id: `${source}:todo:${t.id}`,
    source,
    title: t.target.title,
    url: t.target_url,
    project,
    author: t.author.username,
    createdAt: t.created_at,
    ref,
    keys: [isMr ? `mr:${ref}` : `issue:${ref}`, ...issueKeys(t.target.title)],
  };
  switch (t.action_name) {
    case 'review_requested':
      return { ...base, kind: 'review', waiting: { who: t.author.username, since: t.created_at, for: 'review' } };
    case 'approval_required':
      return { ...base, kind: 'approval', waiting: { who: t.author.username, since: t.created_at, for: 'approval' } };
    case 'directly_addressed':
      return { ...base, kind: 'mention', status: 'direct', waiting: { who: t.author.username, since: t.created_at, for: 'answer' } };
    case 'mentioned':
      return { ...base, kind: 'mention', status: 'mention' };
    case 'assigned':
      return { ...base, kind: isMr ? 'mr' : 'issue', mine: true, status: 'assigned' };
    case 'build_failed':
      // Pipelines are the source of truth for CI (the latest run may be green); the to-do only joins the card.
      return { ...base, kind: 'pipeline', status: 'build_failed to-do', mine: t.author.username === me.username };
    default:
      return { ...base, kind: 'other', status: t.action_name };
  }
}

export function fromMyMergeRequest(source: string, m: GlMergeRequest): InboxItem {
  const status = m.reviewers.length === 0 ? 'no-reviewer' : m.detailed_merge_status;
  return {
    id: `${source}:mr:${m.id}`,
    source,
    kind: 'mr',
    title: m.title,
    url: m.web_url,
    project: mrProject(m),
    author: m.author.username,
    createdAt: m.created_at,
    mine: true,
    status,
    ref: m.references.full,
    keys: mrKeys(m),
  };
}

export function fromReview(source: string, m: GlMergeRequest): InboxItem {
  return {
    id: `${source}:review:${m.id}`,
    source,
    kind: 'review',
    title: m.title,
    url: m.web_url,
    project: mrProject(m),
    author: m.author.username,
    createdAt: m.updated_at,
    // updated_at is an upper bound for when the review was requested; the to-do, if any, is more exact.
    waiting: { who: m.author.username, since: m.updated_at, for: 'review' },
    ref: m.references.full,
    keys: mrKeys(m),
  };
}

const pipelineProject = (p: GlPipeline) => p.web_url.split('/-/')[0]?.split('/').slice(3).join('/') ?? '';

/** Only the latest pipeline per branch counts: red then green means nothing to do. */
export function latestFailedPipelines(pipelines: GlPipeline[]): GlPipeline[] {
  const latest = new Map<string, GlPipeline>();
  for (const p of pipelines) {
    const key = `${p.project_id}@${p.ref}`;
    const seen = latest.get(key);
    if (!seen || p.created_at > seen.created_at) latest.set(key, p);
  }
  return [...latest.values()].filter((p) => p.status === 'failed');
}

export function fromPipeline(source: string, p: GlPipeline, me: GlUser): InboxItem {
  const project = pipelineProject(p);
  return {
    id: `${source}:pipeline:${p.id}`,
    source,
    kind: 'pipeline',
    title: `Pipeline failed on ${p.ref}`,
    url: p.web_url,
    project,
    author: p.user.username,
    createdAt: p.created_at,
    mine: p.user.username === me.username,
    status: 'failed',
    ref: p.ref,
    keys: [branchKey(project, p.ref), ...issueKeys(p.ref.toUpperCase())],
  };
}
