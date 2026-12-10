/** Normalized inbox event. Sources map their own shapes into this; nothing raw leaks past a source. */
export type SourceName = 'gitlab' | 'jira';

export type EventKind =
  | 'review_requested'
  | 'assigned'
  | 'mentioned'
  | 'build_failed'
  | 'approval_required'
  | 'pipeline_failed'
  | 'other';

export interface InboxEvent {
  /** Stable id: `<source>:<origin>:<native id>`. */
  id: string;
  source: SourceName;
  kind: EventKind;
  title: string;
  project: string;
  url: string;
  author?: string;
  /** ISO-8601. */
  createdAt: string;
  /** What the event points at; used for grouping in milestone 2. */
  target: { type: 'merge_request' | 'issue' | 'pipeline'; ref: string };
}

/** Per-fetch numbers, kept from day one so evals can measure the host's own cost. */
export interface FetchStats {
  source: SourceName;
  toolCalls: number;
  bytes: number;
  ms: number;
  errors: string[];
}
