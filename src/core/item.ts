import type { Changes } from '../local/changes.js';
import type { TerminalLocation } from '../local/location.js';
/**
 * Normalized inbox item. Every source adapter maps its own shapes into this; nothing raw leaks past it.
 * Fields are what the tier-0 rules and the UI need, nothing more (context discipline for later model tiers).
 */
export type ItemKind =
  | 'review'
  | 'approval'
  | 'mention'
  | 'issue'
  | 'mr'
  | 'pipeline'
  | 'meeting'
  | 'deploy'
  | 'app'
  | 'agent'
  | 'job'
  | 'health'
  | 'task'
  | 'other';

export interface InboxItem {
  /** Stable id: `<source id>:<origin>:<native id>`. */
  id: string;
  /** Source instance id from config, e.g. `gitlab`, `jira`, `calendar`. */
  source: string;
  kind: ItemKind;
  title: string;
  url?: string;
  project?: string;
  /** Where the card comes from, in your words: a named Jira board ("Payments sprint"), "Jira · other", a watched chat. */
  category?: string;
  author?: string;
  /** ISO-8601. When the item started to matter (created, requested, failed). */
  createdAt: string;
  /** I own it: my MR, my branch, assigned to me. */
  mine?: boolean;
  /** Someone is blocked on me. */
  waiting?: { who: string; since: string; for: 'review' | 'approval' | 'answer' };
  /** Source status in a few words: `failed`, `conflict`, `mergeable`, `In Review`, `direct`. */
  status?: string;
  priority?: string;
  /** Human-readable ref: `acme/payments-api!12`, `PAY-101`, a branch. */
  ref?: string;
  /** Why this item is here, as short role labels: author, assignee, reviewer, board, assigned, mail, chat. */
  labels?: string[];
  /** Correlation keys: `issue:PAY-101`, `mr:acme/x!12`, `branch:acme/x@feature`. Items sharing a key form one card. */
  keys: string[];
  meeting?: { start: string; end: string; attendees: string[]; agenda?: string };
  /** Deploy follow-through for one merged change (kind `deploy`), filled in by `linkDeploys`. */
  deploy?: DeployTrack;
  /** A deployed application (kind `app`), e.g. an Argo CD Application. */
  app?: AppStatus;
  /** A local coding-agent session or command (kinds `agent`, `job`). */
  session?: SessionInfo;
  /** Merge request details for review decisions (wave 3). */
  mr?: MrInfo;
  /** A post-deploy health check (kind `health`, wave 5). */
  health?: HealthInfo;
  /** A task you wrote yourself (kind `task`). */
  task?: TaskInfo;
}

export type TaskPriority = 'P1' | 'P2' | 'P3' | 'P4';
export type TaskSeverity = 'low' | 'medium' | 'high' | 'critical';

/** Your own task: what, how important, by when, and why (the goal). Stored locally, never sent anywhere. */
export interface TaskInfo {
  priority: TaskPriority;
  severity?: TaskSeverity;
  description?: string;
  goal?: string;
  /** ISO-8601. A date without a time means the end of that day. */
  due?: string;
  /** True when `due` was given as a date only (shown without a time). */
  dueDateOnly?: boolean;
}

export interface HealthInfo {
  state: 'watching' | 'ok' | 'problem' | 'unknown';
  /** Where the change runs: Argo CD app or project. */
  target: string;
  service: string;
  deployedAt: string;
  summary: string;
  /** A few words for the card reason. */
  headline: string;
  recommendation?: string;
  /** Feature "ai": a model's hypothesis about the cause. Labeled; it never changes the verdict. */
  ai?: { hypothesis: string; firstCheck: string; confidence: string; model: string };
  errors: string[];
  samples: number;
}

/** Program status in the spirit of terminal multiplexers: working, waiting on you, or done. */
export interface MrInfo {
  /** Files changed (GitLab changes_count; "1000+" becomes 1000). */
  files?: number;
  /** Latest pipeline status of the MR head. */
  ci?: string;
  draft?: boolean;
  /** Which coding agent made it, from the branch prefix or a bot author: "Claude Code", "Codex"… */
  agent?: string;
  reviewers?: string[];
  sourceBranch?: string;
}

export type SessionState = 'working' | 'waiting' | 'done' | 'failed';

export interface SessionInfo {
  /** `claude-code`, `codex`, `run`, or whatever an MCP client reports. */
  tool: string;
  state: SessionState;
  /** What it waits for, when waiting: a permission prompt or your next message. */
  waitingFor?: 'permission' | 'input';
  cwd?: string;
  /** Short text from the tool, e.g. "Claude needs your permission to use Bash". */
  detail?: string;
  command?: string;
  exitCode?: number;
  /** Terminal pane or tab it runs in, for "jump to agent". */
  location?: TerminalLocation;
  /** Git state of the agent's directory when it stopped: branch, files, lines. */
  changes?: Changes;
  startedAt: string;
  /** When the current state began. */
  since: string;
}

export interface DeployTrack {
  sha: string;
  branch: string;
  mergedAt: string;
  pipeline?: { status: string; finishedAt?: string; url?: string };
  app?: AppStatus;
}

export interface AppStatus {
  name: string;
  /** Argo CD health: Healthy, Progressing, Degraded, Missing, Suspended, Unknown. */
  health: string;
  /** Argo CD sync: Synced, OutOfSync, Unknown. */
  sync: string;
  /** Last operation phase: Succeeded, Failed, Error, Running. */
  phase?: string;
  /** When the last sync finished; the deploy time. */
  syncedAt?: string;
  /** Commit SHAs this app runs: the sync revision plus tags of its images that look like SHAs. */
  shas: string[];
  url?: string;
  /** Which Argo CD instance, when there are several ("Test cluster"). */
  instance?: string;
}

/** Correlation key for a commit. Seven hex characters, the length tools usually show and tag images with. */
export const shaKey = (sha: string) => `sha:${sha.slice(0, 7).toLowerCase()}`;

/** Per-poll numbers per source, kept from day one so evals can measure the host's own cost. */
export interface SourceStats {
  source: string;
  toolCalls: number;
  bytes: number;
  ms: number;
  items: number;
  errors: string[];
  /** The poll failed and these are the items of the last good poll. */
  stale?: boolean;
  /** Optional detail that failed (a missing tool): not an error, the cards are complete without it. */
  notes?: string[];
}

const ISSUE_KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

/** Jira-style keys found in free text, as correlation keys. Tier 0: a regex, no model. */
const SHARED_BRANCH = /^(main|master|develop|development|trunk|staging|production|release[/-].*|hotfix[/-].*)$/;

const BOT_BRANCH = /^(renovate|dependabot|snyk|greenkeeper|release-please)[/-]/i;

/**
 * Links a local agent to its MR: the repository name (the agent's git folder, the last part of the GitLab
 * project path) plus the branch. The agent does not know the GitLab project, so the name is the bridge.
 * Shared, very short and bot branch names would join unrelated work, so they get no key. A clone in a
 * folder with another name gets no join: a missed join, never a wrong one.
 */
export function refKey(repo: string | undefined, branch: string | undefined): string | undefined {
  const name = repo?.split('/').filter(Boolean).pop()?.toLowerCase();
  if (!name || !branch || SHARED_BRANCH.test(branch) || BOT_BRANCH.test(branch) || branch.length < 6 || !/[/-]/.test(branch)) return undefined;
  return `ref:${name}:${branch}`;
}

export function issueKeys(...texts: Array<string | undefined>): string[] {
  const found = new Set<string>();
  for (const text of texts) for (const m of text?.match(ISSUE_KEY) ?? []) found.add(`issue:${m}`);
  return [...found];
}
