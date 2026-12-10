import type { EventKind, FetchStats, InboxEvent } from '../core/event.js';
import type { McpConnection } from '../mcp/connect.js';
import type { GlMergeRequest, GlPipeline, GlTodo, GlUser } from '../synthetic/gitlabData.js';

const TODO_KINDS: Record<string, EventKind> = {
  review_requested: 'review_requested',
  assigned: 'assigned',
  mentioned: 'mentioned',
  directly_addressed: 'mentioned',
  build_failed: 'build_failed',
  approval_required: 'approval_required',
};

/**
 * One poll of GitLab. All reads are batched in code and run in parallel: the host decides
 * what to fetch, no model pages through results (lesson from Bootscope: turns decide cost).
 * Milestone 1 returns the raw list; dedup and grouping come in milestone 2.
 */
export async function fetchGitlab(conn: McpConnection): Promise<{ events: InboxEvent[]; stats: FetchStats }> {
  const started = Date.now();
  const stats: FetchStats = { source: 'gitlab', toolCalls: 0, bytes: 0, ms: 0, errors: [] };

  const call = async <T>(tool: string, args: Record<string, unknown>): Promise<T | undefined> => {
    stats.toolCalls++;
    try {
      const { value, bytes } = await conn.callJson<T>(tool, args);
      stats.bytes += bytes;
      return value;
    } catch (err) {
      stats.errors.push(err instanceof Error ? err.message : String(err));
      return undefined;
    }
  };

  const me = await call<GlUser>('get_user', {});
  const [todos, reviews, assigned, pipelines] = await Promise.all([
    call<GlTodo[]>('list_todos', { state: 'pending' }),
    call<GlMergeRequest[]>('list_merge_requests', { scope: 'review_requested', state: 'opened' }),
    call<GlMergeRequest[]>('list_merge_requests', { scope: 'assigned_to_me', state: 'opened' }),
    me ? call<GlPipeline[]>('list_pipelines', { username: me.username, status: 'failed' }) : undefined,
  ]);

  const events: InboxEvent[] = [
    ...(todos ?? []).map(fromTodo),
    ...(reviews ?? []).map((mr) => fromMergeRequest(mr, 'review_requested')),
    ...(assigned ?? []).map((mr) => fromMergeRequest(mr, 'assigned')),
    ...(pipelines ?? []).map(fromPipeline),
  ];
  stats.ms = Date.now() - started;
  return { events, stats };
}

export function fromTodo(t: GlTodo): InboxEvent {
  return {
    id: `gitlab:todo:${t.id}`,
    source: 'gitlab',
    kind: TODO_KINDS[t.action_name] ?? 'other',
    title: t.target.title,
    project: t.project.path_with_namespace,
    url: t.target_url,
    author: t.author.username,
    createdAt: t.created_at,
    target: {
      type: t.target_type === 'MergeRequest' ? 'merge_request' : 'issue',
      ref: `${t.project.path_with_namespace}${t.target_type === 'MergeRequest' ? '!' : '#'}${t.target.iid}`,
    },
  };
}

export function fromMergeRequest(mr: GlMergeRequest, kind: EventKind): InboxEvent {
  const project = mr.references.full.split('!')[0] ?? '';
  return {
    id: `gitlab:mr-${kind}:${mr.id}`,
    source: 'gitlab',
    kind,
    title: mr.title,
    project,
    url: mr.web_url,
    author: mr.author.username,
    createdAt: mr.updated_at,
    target: { type: 'merge_request', ref: mr.references.full },
  };
}

export function fromPipeline(p: GlPipeline): InboxEvent {
  const project = p.web_url.split('/-/')[0]?.split('/').slice(3).join('/') ?? '';
  return {
    id: `gitlab:pipeline:${p.id}`,
    source: 'gitlab',
    kind: 'pipeline_failed',
    title: `Pipeline failed on ${p.ref}`,
    project,
    url: p.web_url,
    author: p.user.username,
    createdAt: p.created_at,
    target: { type: 'pipeline', ref: `${project}@${p.ref}` },
  };
}
