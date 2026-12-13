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
  /** Correlation keys: `issue:PAY-101`, `mr:acme/x!12`, `branch:acme/x@feature`. Items sharing a key form one card. */
  keys: string[];
  meeting?: { start: string; end: string; attendees: string[]; agenda?: string };
  /** Deploy follow-through for one merged change (kind `deploy`), filled in by `linkDeploys`. */
  deploy?: DeployTrack;
  /** A deployed application (kind `app`), e.g. an Argo CD Application. */
  app?: AppStatus;
  /** A local coding-agent session or command (kinds `agent`, `job`). */
  session?: SessionInfo;
}

/** Program status in the spirit of terminal multiplexers: working, waiting on you, or done. */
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
}

const ISSUE_KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

/** Jira-style keys found in free text, as correlation keys. Tier 0: a regex, no model. */
export function issueKeys(...texts: Array<string | undefined>): string[] {
  const found = new Set<string>();
  for (const text of texts) for (const m of text?.match(ISSUE_KEY) ?? []) found.add(`issue:${m}`);
  return [...found];
}
