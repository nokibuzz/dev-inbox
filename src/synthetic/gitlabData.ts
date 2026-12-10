import { pick, seededRandom } from './random.js';

/**
 * SYNTHETIC GitLab data, shaped like GitLab REST responses (todos, merge requests, pipelines).
 * No real projects, people or URLs. Hosts are `gitlab.example.com`.
 */
export const SYNTHETIC_ME = 'dev.user';

const HOST = 'https://gitlab.example.com';
const PROJECTS = ['acme/payments-api', 'acme/web-app', 'acme/infra', 'platform/auth-service'] as const;
const PEOPLE = ['ana.k', 'marko.p', 'jelena.s', 'nikola.v'] as const;
const MR_TITLES = [
  'Add idempotency key to refund endpoint',
  'Bump Spring Boot to latest patch',
  'Fix flaky checkout e2e test',
  'Retry Kafka producer on transient errors',
  'Remove legacy feature flag for wallet v1',
  'Add rate limit to login endpoint',
  'Migrate settlement job to new scheduler',
  'Expose p99 latency in Grafana dashboard',
] as const;
const ISSUE_TITLES = [
  'Refunds over 10k fail with 500',
  'Docs: local setup is missing Docker step',
  'Investigate memory growth in auth-service',
  'Customer reports duplicated notification email',
] as const;
const TODO_ACTIONS = [
  'review_requested',
  'review_requested',
  'assigned',
  'mentioned',
  'directly_addressed',
  'build_failed',
  'approval_required',
] as const;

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
  updated_at: string;
}
export interface GlPipeline {
  id: number;
  project_id: number;
  status: 'success' | 'failed' | 'running';
  ref: string;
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

const user = (username: string): GlUser => ({ username, name: username.replace('.', ' ') });

export function generateGitlab({ seed, now }: SyntheticOptions): SyntheticGitlab {
  const rand = seededRandom(seed);
  const me = user(SYNTHETIC_ME);
  const projects = PROJECTS.map((p, i) => ({ id: 100 + i, path_with_namespace: p }));
  const minutesAgo = (max: number) => new Date(now.getTime() - Math.floor(rand() * max) * 60_000).toISOString();

  const mergeRequests: GlMergeRequest[] = MR_TITLES.map((title, i) => {
    const project = pick(rand, projects);
    const iid = 10 + i;
    const mine = rand() < 0.3;
    const author = mine ? me : user(pick(rand, PEOPLE));
    const reviewers = !mine && rand() < 0.6 ? [me] : [user(pick(rand, PEOPLE))];
    return {
      id: 5000 + i,
      iid,
      title,
      web_url: `${HOST}/${project.path_with_namespace}/-/merge_requests/${iid}`,
      state: 'opened',
      author,
      assignees: [author],
      reviewers,
      source_branch: `${author.username}/${title.toLowerCase().split(' ').slice(0, 3).join('-')}`,
      project_id: project.id,
      references: { full: `${project.path_with_namespace}!${iid}` },
      updated_at: minutesAgo(3 * 24 * 60),
    };
  });

  const todos: GlTodo[] = [];
  for (let i = 0; i < 14; i++) {
    const action = pick(rand, TODO_ACTIONS);
    const onMr = action !== 'assigned' || rand() < 0.3;
    let target: GlTodo['target'];
    let project: GlProject;
    if (onMr) {
      const mr = pick(rand, mergeRequests);
      project = projects.find((p) => p.id === mr.project_id)!;
      target = { iid: mr.iid, title: mr.title, web_url: mr.web_url };
    } else {
      project = pick(rand, projects);
      const iid = 200 + i;
      target = {
        iid,
        title: pick(rand, ISSUE_TITLES),
        web_url: `${HOST}/${project.path_with_namespace}/-/issues/${iid}`,
      };
    }
    todos.push({
      id: 9000 + i,
      action_name: action,
      target_type: onMr ? 'MergeRequest' : 'Issue',
      target,
      target_url: target.web_url,
      author: action === 'build_failed' ? me : user(pick(rand, PEOPLE)),
      project,
      state: 'pending',
      created_at: minutesAgo(2 * 24 * 60),
    });
  }

  const pipelines: GlPipeline[] = [];
  for (let i = 0; i < 12; i++) {
    const project = pick(rand, projects);
    const mr = pick(rand, mergeRequests);
    const id = 70000 + i;
    pipelines.push({
      id,
      project_id: project.id,
      status: pick(rand, ['success', 'success', 'failed', 'running'] as const),
      ref: rand() < 0.3 ? 'main' : mr.source_branch,
      web_url: `${HOST}/${project.path_with_namespace}/-/pipelines/${id}`,
      user: rand() < 0.5 ? me : user(pick(rand, PEOPLE)),
      created_at: minutesAgo(24 * 60),
    });
  }

  return { me, projects, todos, mergeRequests, pipelines };
}
