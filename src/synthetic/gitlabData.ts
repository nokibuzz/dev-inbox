import { pick, seededRandom } from './random.js';

/**
 * SYNTHETIC GitLab data, shaped like GitLab REST responses (todos, merge requests, pipelines).
 * No real projects, people or URLs. Scripted scenarios cover each tier-0 rule; seeded noise sits on top.
 * Jira keys in titles and branches match the synthetic Jira data, so correlation can be shown.
 */
export const SYNTHETIC_ME = 'dev.user';

const HOST = 'https://gitlab.example.com';
const PEOPLE = ['ana.k', 'marko.p', 'jelena.s', 'nikola.v'] as const;
const PROJECT_PATHS = ['acme/payments-api', 'acme/web-app', 'acme/infra', 'platform/auth-service'] as const;
type ProjectPath = (typeof PROJECT_PATHS)[number];

export interface GlUser { username: string; name: string }
export interface GlProject { id: number; path_with_namespace: string }
export interface GlTodo {
  id: number;
  action_name: string;
  target_type: 'MergeRequest' | 'Issue';
  target: { iid: number; title: string; web_url: string };
  target_url: string;
  author: GlUser;
  project: GlProject;
  state: 'pending' | 'done';
  created_at: string;
}
export interface GlMergeRequest {
  id: number;
  iid: number;
  title: string;
  web_url: string;
  state: 'opened' | 'merged';
  author: GlUser;
  assignees: GlUser[];
  reviewers: GlUser[];
  source_branch: string;
  project_id: number;
  references: { full: string };
  /** GitLab's detailed_merge_status: mergeable, conflict, not_approved, ci_must_pass, ... */
  detailed_merge_status: string;
  target_branch: string;
  sha: string;
  merge_commit_sha: string | null;
  squash_commit_sha: string | null;
  merged_at: string | null;
  created_at: string;
  updated_at: string;
  draft?: boolean;
}
export interface GlPipeline {
  id: number;
  project_id: number;
  status: 'success' | 'failed' | 'running';
  ref: string;
  sha: string;
  updated_at: string;
  web_url: string;
  user: GlUser;
  created_at: string;
}

export interface SyntheticGitlab {
  me: GlUser;
  projects: GlProject[];
  todos: GlTodo[];
  mergeRequests: GlMergeRequest[];
  pipelines: GlPipeline[];
}

export interface SyntheticOptions {
  seed: number;
  /** Fixed "now" so timestamps do not drift between runs. */
  now: Date;
}

/** Deterministic fake commit SHA from a label, so GitLab and Argo CD data agree without shared state. */
export function fakeSha(label: string): string {
  let h = 2166136261;
  let out = '';
  for (let round = 0; out.length < 40; round++) {
    for (const ch of `${label}#${round}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, 40);
}

const user = (username: string): GlUser => ({ username, name: username.replace('.', ' ') });
const slug = (title: string) =>
  title.toLowerCase().replace(/[^a-z0-9]+/g, '-').split('-').filter(Boolean).slice(0, 4).join('-');

export function generateGitlab({ seed, now }: SyntheticOptions): SyntheticGitlab {
  const rand = seededRandom(seed);
  const me = user(SYNTHETIC_ME);
  const projects = PROJECT_PATHS.map((p, i) => ({ id: 100 + i, path_with_namespace: p }));
  const project = (p: ProjectPath) => projects.find((x) => x.path_with_namespace === p)!;
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

  const mergeRequests: GlMergeRequest[] = [];
  const mr = (iid: number, p: ProjectPath, title: string, author: string, reviewers: string[], status: string, minutesAgo: number) => {
    const a = user(author);
    const m: GlMergeRequest = {
      id: 5000 + iid,
      iid,
      title,
      web_url: `${HOST}/${p}/-/merge_requests/${iid}`,
      state: 'opened',
      author: a,
      assignees: [a],
      reviewers: reviewers.map(user),
      source_branch: `${author}/${slug(title)}`,
      project_id: project(p).id,
      references: { full: `${p}!${iid}` },
      detailed_merge_status: status,
      target_branch: 'main',
      sha: fakeSha(`head-${p}-${iid}`),
      merge_commit_sha: null,
      squash_commit_sha: null,
      merged_at: null,
      created_at: ago(minutesAgo + 60),
      updated_at: ago(minutesAgo),
    };
    mergeRequests.push(m);
    return m;
  };

  // Scripted scenarios: one per rule the demo should show.
  const blockedReview = mr(10, 'acme/payments-api', 'PAY-101: Add idempotency key to refund endpoint', 'marko.p', [SYNTHETIC_ME], 'not_approved', 26 * 60);
  const freshReview = mr(11, 'platform/auth-service', 'AUTH-33: Add rate limit to login endpoint', 'ana.k', [SYNTHETIC_ME], 'not_approved', 110);
  const myFailing = mr(12, 'acme/payments-api', 'PAY-102: Retry Kafka producer on transient errors', SYNTHETIC_ME, ['ana.k'], 'ci_must_pass', 40);
  const myConflict = mr(13, 'acme/web-app', 'WEB-210: Fix flaky checkout e2e test', SYNTHETIC_ME, ['marko.p'], 'conflict', 5 * 60);
  const myReady = mr(14, 'acme/infra', 'OPS-77: Migrate settlement job to new scheduler', SYNTHETIC_ME, ['jelena.s'], 'mergeable', 90);
  const someoneElse = mr(15, 'acme/payments-api', 'Bump Spring Boot to latest patch', 'jelena.s', ['nikola.v'], 'not_approved', 8 * 60);
  const approval = mr(16, 'acme/web-app', 'WEB-215: Expose p99 latency in Grafana dashboard', 'ana.k', ['jelena.s'], 'not_approved', 30 * 60);
  mr(17, 'platform/auth-service', 'AUTH-36: Script to rotate signing keys', SYNTHETIC_ME, [], 'not_approved', 28 * 60);
  // Agent-made work (wave 3): a teammate's Codex MR for me to review, and my own Claude Code MR.
  const agentReview = mr(22, 'acme/web-app', 'WEB-220: Show a retry banner when checkout times out', 'ana.k', [SYNTHETIC_ME], 'not_approved', 45);
  agentReview.source_branch = 'codex/web-220-retry-banner';
  const myAgentMr = mr(23, 'acme/payments-api', 'PAY-111: Handle a null currency in the settlement report', SYNTHETIC_ME, ['marko.p'], 'not_approved', 30 * 60);
  myAgentMr.source_branch = 'claude/pay-111-null-currency';

  // Deploy follow-through: my merged MRs. Argo CD data (argocdData.ts) uses the same SHAs.
  const merged = (iid: number, p: ProjectPath, title: string, minutesAgo: number, squash = false) => {
    const m = mr(iid, p, title, SYNTHETIC_ME, ['ana.k'], 'mergeable', minutesAgo);
    m.state = 'merged';
    m.merged_at = ago(minutesAgo);
    // Squash merges leave merge_commit_sha empty in some setups; the adapter must fall back.
    if (squash) m.squash_commit_sha = fakeSha(`merge-${p}-${iid}`);
    else m.merge_commit_sha = fakeSha(`merge-${p}-${iid}`);
    return m;
  };
  const degraded = merged(18, 'acme/payments-api', 'PAY-99: Cache exchange rates for 60 seconds', 50);
  const healthy = merged(19, 'acme/web-app', 'WEB-200: Lazy-load dashboard charts', 3 * 60, true);
  const stuck = merged(20, 'platform/auth-service', 'AUTH-30: Upgrade the JWT library', 75);
  const mainRed = merged(21, 'acme/infra', 'OPS-70: Tighten network policy for workers', 25);

  const todos: GlTodo[] = [];
  const todo = (action: string, target: GlMergeRequest | { p: ProjectPath; iid: number; title: string }, author: string, minutesAgo: number) => {
    const isMr = 'references' in target;
    const p = isMr ? projects.find((x) => x.id === target.project_id)! : project(target.p);
    const web_url = isMr ? target.web_url : `${HOST}/${target.p}/-/issues/${target.iid}`;
    todos.push({
      id: 9000 + todos.length,
      action_name: action,
      target_type: isMr ? 'MergeRequest' : 'Issue',
      target: { iid: target.iid, title: target.title, web_url },
      target_url: web_url,
      author: user(author),
      project: p,
      state: 'pending',
      created_at: ago(minutesAgo),
    });
  };
  todo('review_requested', blockedReview, 'marko.p', 26 * 60);
  todo('review_requested', freshReview, 'ana.k', 110);
  todo('build_failed', myFailing, SYNTHETIC_ME, 40);
  todo('approval_required', approval, 'ana.k', 30 * 60);
  todo('mentioned', someoneElse, 'jelena.s', 7 * 60);
  todo('directly_addressed', { p: 'acme/web-app', iid: 201, title: 'Docs: local setup is missing the Docker step' }, 'nikola.v', 3 * 60);
  // Noise: mentions that belong in the digest.
  const noiseTitles = ['Upgrade Node in CI image', 'Clean up unused feature flags', 'Document on-call runbook', 'Tune connection pool size'];
  for (const [i, title] of noiseTitles.entries()) {
    todo('mentioned', { p: pick(rand, PROJECT_PATHS), iid: 300 + i, title }, pick(rand, PEOPLE), 24 * 60 + Math.floor(rand() * 48 * 60));
  }

  const pipelines: GlPipeline[] = [];
  const pipeline = (
    m: GlMergeRequest | { project_id: number; source_branch: string },
    status: GlPipeline['status'],
    username: string,
    minutesAgo: number,
    onTarget = false,
  ) => {
    const id = 70000 + pipelines.length;
    const p = projects.find((x) => x.id === m.project_id)!;
    const isMr = 'iid' in m;
    const sha = isMr ? (onTarget ? (m.merge_commit_sha ?? m.squash_commit_sha ?? m.sha) : m.sha) : fakeSha(`main-${id}`);
    pipelines.push({
      id,
      project_id: p.id,
      status,
      ref: onTarget && isMr ? m.target_branch : m.source_branch,
      sha,
      web_url: `${HOST}/${p.path_with_namespace}/-/pipelines/${id}`,
      user: user(username),
      created_at: ago(minutesAgo + 12),
      updated_at: ago(minutesAgo),
    });
  };
  // Pipelines on main after my merges (finished `minutesAgo`).
  pipeline(degraded, 'success', SYNTHETIC_ME, 38, true);
  pipeline(healthy, 'success', SYNTHETIC_ME, 2.7 * 60, true);
  pipeline(stuck, 'success', SYNTHETIC_ME, 62, true);
  pipeline(mainRed, 'failed', SYNTHETIC_ME, 12, true);
  pipeline(myFailing, 'failed', SYNTHETIC_ME, 90);
  pipeline(myFailing, 'failed', SYNTHETIC_ME, 40); // latest is red: report
  pipeline(myConflict, 'failed', SYNTHETIC_ME, 6 * 60);
  pipeline(myConflict, 'success', SYNTHETIC_ME, 5 * 60); // red, then green: stay quiet
  pipeline(myReady, 'success', SYNTHETIC_ME, 95);
  pipeline({ project_id: project('acme/payments-api').id, source_branch: 'main' }, 'failed', 'nikola.v', 3 * 60);
  for (let i = 0; i < 4; i++) pipeline(pick(rand, mergeRequests), pick(rand, ['success', 'running'] as const), pick(rand, PEOPLE), Math.floor(rand() * 600));
  // Post-deploy health (wave 5): deployed 6 minutes ago, Argo CD says Healthy, the metrics disagree.
  // Added last so the seeded random picks above stay the same.
  const batched = merged(24, 'acme/payments-api', 'PAY-112: Batch settlement writes', 20);
  pipeline(batched, 'success', SYNTHETIC_ME, 9, true);

  return { me, projects, todos, mergeRequests, pipelines };
}
