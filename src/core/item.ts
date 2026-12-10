/**
 * Normalized inbox item. Every source adapter maps its own shapes into this; nothing raw leaks past it.
 * Fields are what the tier-0 rules and the UI need, nothing more (context discipline for later model tiers).
 */
export type ItemKind = 'review' | 'approval' | 'mention' | 'issue' | 'mr' | 'pipeline' | 'meeting' | 'other';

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
}

/** Per-poll numbers per source, kept from day one so evals can measure the host's own cost. */
export interface SourceStats {
  source: string;
  toolCalls: number;
  bytes: number;
  ms: number;
  items: number;
  errors: string[];
}

const ISSUE_KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

/** Jira-style keys found in free text, as correlation keys. Tier 0: a regex, no model. */
export function issueKeys(...texts: Array<string | undefined>): string[] {
  const found = new Set<string>();
  for (const text of texts) for (const m of text?.match(ISSUE_KEY) ?? []) found.add(`issue:${m}`);
  return [...found];
}
