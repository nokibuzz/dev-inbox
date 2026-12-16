import { issueKeys, refKey, shaKey, type InboxItem, type MrInfo } from '../core/item.js';
import type { GlMergeRequest, GlPipeline, GlTodo, GlUser } from '../synthetic/gitlabData.js';
import type { PollContext, SourceAdapter, SourceConfig } from './types.js';

/**
 * GitLab through the official GitLab MCP server's tool names. One poll is three rounds of calls:
 * `get_user`; then todos, my MRs, review requests, my pipelines and my recent merges in parallel;
 * then the target-branch pipeline of each recent merge. Code decides every call; no model pages
 * through GitLab (lesson from Bootscope: turns decide cost).
 */
export interface GitlabOptions {
  /** How far back merged MRs are followed to their deploy. */
  followHours?: number;
  /** At most this many merges are followed per poll, to bound tool calls. */
  followMax?: number;
  /** At most this many open MRs get a detail call (size, CI) per poll. */
  detailMax?: number;
  /** Extra branch prefixes or bot usernames that mark agent-made MRs, e.g. { "devbot/": "Devbot" }. */
  agents?: Record<string, string>;
}

/** The single-MR response: the list response plus size and the head pipeline. */
export type GlMergeRequestDetail = GlMergeRequest & { changes_count?: string | null; head_pipeline?: { status: string } | null };

/** Branch prefixes that coding agents use by default. The match is on the start of the branch name. */
const AGENT_BRANCHES: Record<string, string> = {
  'claude/': 'Claude Code',
  'codex/': 'Codex',
  'cursor/': 'Cursor',
  'copilot/': 'Copilot',
  'devin/': 'Devin',
  'jules/': 'Jules',
};
const AGENT_AUTHOR = /(\[bot\]$|^(claude|codex|copilot|devin|cursor)[-_]?(bot|agent)?$)/i;

export function agentOf(m: Pick<GlMergeRequest, 'source_branch' | 'author'>, extra: Record<string, string> = {}): string | undefined {
  for (const [prefix, name] of Object.entries({ ...AGENT_BRANCHES, ...extra })) if (m.source_branch.toLowerCase().startsWith(prefix.toLowerCase())) return name;
  if (extra[m.author.username]) return extra[m.author.username];
  if (AGENT_AUTHOR.test(m.author.username)) return m.author.name || m.author.username;
  return undefined;
}

function mrInfo(m: GlMergeRequest, d?: GlMergeRequestDetail, agents?: Record<string, string>): MrInfo {
  const files = d?.changes_count ? Number.parseInt(d.changes_count, 10) : undefined;
  return {
    files: Number.isFinite(files) ? files : undefined,
    ci: d?.head_pipeline?.status ?? undefined,
    draft: m.draft ?? /^(draft|wip)\b/i.test(m.title),
    agent: agentOf(m, agents),
    reviewers: m.reviewers.map((r) => r.username),
    sourceBranch: m.source_branch,
  };
}



export function createGitlabAdapter(config: SourceConfig): SourceAdapter {
  const id = config.id;
  const opts = (config.options ?? {}) as GitlabOptions;
  const followHours = opts.followHours ?? 24;
  const followMax = opts.followMax ?? 5;
  return {
    id,
    type: 'gitlab',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      const me = await ctx.call<GlUser>('get_user', {});
      if (!me) return [];
      const since = new Date(ctx.now.getTime() - followHours * 3_600_000).toISOString();
      const [todos, mine, assigned, reviews, pipelines, merged] = await Promise.all([
        ctx.call<GlTodo[]>('list_todos', { state: 'pending' }),
        ctx.call<GlMergeRequest[]>('list_merge_requests', { scope: 'created_by_me', state: 'opened' }),
        ctx.call<GlMergeRequest[]>('list_merge_requests', { scope: 'assigned_to_me', state: 'opened' }),
        ctx.call<GlMergeRequest[]>('list_merge_requests', { scope: 'review_requested', state: 'opened' }),
        ctx.call<GlPipeline[]>('list_pipelines', { username: me.username }),
        ctx.call<GlMergeRequest[]>('list_merge_requests', { scope: 'created_by_me', state: 'merged', updated_after: since }),
      ]);
      const recent = (merged ?? [])
        .filter((m) => m.merged_at && m.merged_at >= since && mergeSha(m))
        .sort((a, b) => b.merged_at!.localeCompare(a.merged_at!))
        .slice(0, followMax);
      const targetPipelines = await Promise.all(
        recent.map((m) => ctx.call<GlPipeline[]>('list_pipelines', { project_id: m.project_id, ref: m.target_branch, sha: mergeSha(m) })),
      );
      const myMrs = [...new Map([...(mine ?? []), ...(assigned ?? [])].map((m) => [m.id, m])).values()];
      const toReview = (reviews ?? []).filter((m) => m.author.username !== me.username);
      // Size and CI for review decisions: one optional call per open MR, bounded. Servers without the tool
      // still give complete cards, only without the size.
      const details = new Map<number, GlMergeRequestDetail>();
      const wanted = [...toReview, ...myMrs].slice(0, opts.detailMax ?? 12);
      const got = await Promise.all(wanted.map((m) => ctx.call<GlMergeRequestDetail>('get_merge_request', { project_id: m.project_id, merge_request_iid: m.iid }, { optional: true })));
      wanted.forEach((m, i) => got[i] && details.set(m.id, got[i]!));
      const myItems = myMrs.map((m) => fromMyMergeRequest(id, m, details.get(m.id), opts.agents));
      const reviewItems = toReview.map((m) => fromReview(id, m, details.get(m.id), opts.agents));
      const mrByRef = new Map([...myItems, ...reviewItems].filter((i) => i.mr && i.ref).map((i) => [i.ref!, i.mr!]));
      return [
        ...(todos ?? []).map((t) => fromTodo(id, t, me, mrByRef)),
        ...myItems,
        ...reviewItems,
        ...latestFailedPipelines(pipelines ?? []).map((p) => fromPipeline(id, p, me)),
        ...recent.map((m, i) => fromMerged(id, m, latest(targetPipelines[i] ?? []))),
      ];
    },
  };
}

const mrProject = (m: GlMergeRequest) => m.references.full.split('!')[0] ?? '';
const branchKey = (project: string, ref: string) => `branch:${project}@${ref}`;
/** Shared branches get many unrelated changes; a key on them would merge unrelated cards. Use the SHA there. */
const SHARED_REF = /^(main|master|develop|development|trunk|release[/-].*|hotfix[/-].*)$/;

/** Words that look like ticket keys in lower-case branch names: node-22, utf-8, release-1… */
const NOT_A_PROJECT = new Set(['NODE', 'UTF', 'ISO', 'SHA', 'RFC', 'CVE', 'PY', 'PYTHON', 'JAVA', 'JDK', 'GO', 'TLS', 'SSL', 'HTTP', 'IPV', 'ES', 'ECMA', 'WIN', 'ARM', 'X86', 'AMD', 'MD', 'BASE', 'RELEASE', 'HOTFIX', 'FEATURE', 'FIX', 'BUMP', 'V', 'VERSION']);
/** Bots name branches after packages and versions, never after tickets. */
const BOT_BRANCH = /^(renovate|dependabot|snyk|greenkeeper)[/-]/i;

/**
 * Ticket keys in a branch name. A key written in capitals (PAY-102-retry) is taken as is. A lower-case one
 * (pay-102-retry) is taken unless its prefix is a common word or a version (node-22, utf-8).
 */
export function branchIssueKeys(branch: string): string[] {
  if (BOT_BRANCH.test(branch)) return [];
  const exact = issueKeys(branch);
  const loose = issueKeys(branch.toUpperCase()).filter((k) => !NOT_A_PROJECT.has(k.slice('issue:'.length).split('-')[0]!));
  return [...new Set([...exact, ...loose])];
}

/** `strict`: only ticket keys written as keys (PAY-102), never guessed from a lower-case branch name. */
export function mrKeys(m: GlMergeRequest, strict = false): string[] {
  const ref = refKey(mrProject(m), m.source_branch);
  const tickets = strict ? issueKeys(m.title, m.source_branch) : [...issueKeys(m.title), ...branchIssueKeys(m.source_branch)];
  return [...new Set([`mr:${m.references.full}`, branchKey(mrProject(m), m.source_branch), ...(ref ? [ref] : []), ...tickets])];
}

export function fromTodo(source: string, t: GlTodo, me: GlUser, mrByRef?: Map<string, MrInfo>): InboxItem {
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
    // A to-do on an MR leads its card more often than the MR itself: give it the MR's size and CI too.
    ...(isMr && mrByRef?.get(ref) ? { mr: mrByRef.get(ref) } : {}),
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

export function fromMyMergeRequest(source: string, m: GlMergeRequest, d?: GlMergeRequestDetail, agents?: Record<string, string>): InboxItem {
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
    mr: mrInfo(m, d, agents),
  };
}

export function fromReview(source: string, m: GlMergeRequest, d?: GlMergeRequestDetail, agents?: Record<string, string>): InboxItem {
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
    mr: mrInfo(m, d, agents),
  };
}

/** The commit that reached the target branch: merge commit, else squash commit, else head (fast-forward). */
export const mergeSha = (m: GlMergeRequest) => m.merge_commit_sha ?? m.squash_commit_sha ?? (m.merged_at ? m.sha : null);

const latest = (ps: GlPipeline[]) => [...ps].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];

export function fromMerged(source: string, m: GlMergeRequest, pipeline: GlPipeline | undefined): InboxItem {
  const sha = mergeSha(m)!;
  return {
    id: `${source}:deploy:${m.id}`,
    source,
    kind: 'deploy',
    title: m.title,
    url: m.web_url,
    project: mrProject(m),
    author: m.author.username,
    createdAt: m.merged_at!,
    mine: true,
    status: pipeline?.status ?? 'merged',
    ref: m.references.full,
    keys: [`mr:${m.references.full}`, shaKey(sha), ...issueKeys(m.title)],
    deploy: {
      sha,
      branch: m.target_branch,
      mergedAt: m.merged_at!,
      pipeline: pipeline
        ? { status: pipeline.status, finishedAt: pipeline.status === 'running' ? undefined : pipeline.updated_at, url: pipeline.web_url }
        : undefined,
    },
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
    keys: [...(SHARED_REF.test(p.ref) ? [] : [branchKey(project, p.ref)]), shaKey(p.sha), ...branchIssueKeys(p.ref)],
  };
}
