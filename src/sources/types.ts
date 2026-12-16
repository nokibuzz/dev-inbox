import type { InboxItem } from '../core/item.js';
import type { ServerConfig } from '../mcp/connect.js';

export interface CallOptions {
  /**
   * Extra detail the source works without (MR size, CI status). A failure is a warning only: it does not
   * mark the poll failed, so the cards stay fresh when a server lacks the tool.
   */
  optional?: boolean;
}

/** What an adapter may do during one poll. It never sees the MCP client directly. */
export interface PollContext {
  /** Calls a read tool and parses its JSON text result. Errors are recorded, not thrown: returns undefined. */
  call<T>(tool: string, args?: Record<string, unknown>, opts?: CallOptions): Promise<T | undefined>;
  /** Records a problem that is not a tool error, e.g. an unmappable result. */
  warn(message: string): void;
  /** Records what a poll verified (signed-in user, board names): doctor shows notes, the inbox does not. */
  note?(message: string): void;
  now: Date;
}

/**
 * A source adapter: one MCP server in, normalized items out. Adapters decide every call in code and
 * should batch independent reads with Promise.all. A model never pages through a source.
 */
export interface SourceAdapter {
  id: string;
  type: string;
  poll(ctx: PollContext): Promise<InboxItem[]>;
}

export interface SourceConfig {
  /** Instance id; also the prefix of item ids. Two GitLab instances need two ids. */
  id: string;
  /** Adapter type: a built-in (`gitlab`, `jira`) or `declarative`. */
  type: string;
  server: ServerConfig;
  /** Adapter-specific options, e.g. JQL for Jira or call specs for `declarative`. */
  options?: Record<string, unknown>;
  enabled?: boolean;
}
