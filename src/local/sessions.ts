import { basename } from 'node:path';
import type { InboxItem, SessionInfo, SessionState } from '../core/item.js';

/**
 * Local sessions: coding agents (via their hooks or the MCP server) and commands started with
 * `dev-inbox run`. They live in the local SQLite file; no network, no model.
 */
export interface SessionRow extends SessionInfo {
  id: string;
  kind: 'agent' | 'job';
  title: string;
  pid?: number;
  updatedAt: string;
}

const HOURS = 3_600_000;
/** A session that has not reported for this long is probably gone (no SessionEnd, killed terminal). */
const STALE_MS: Record<SessionState, number> = { working: 6 * HOURS, waiting: 24 * HOURS, done: 12 * HOURS, failed: 24 * HOURS };

export function isLive(s: SessionRow, now: Date, pidAlive: (pid: number) => boolean = defaultPidAlive): boolean {
  if (now.getTime() - new Date(s.updatedAt).getTime() > STALE_MS[s.state]) return false;
  // A job whose process is gone while "working" was killed without reporting.
  if (s.kind === 'job' && s.state === 'working' && s.pid && !pidAlive(s.pid)) return false;
  return true;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export const where = (s: Pick<SessionRow, 'cwd'>) => (s.cwd ? basename(s.cwd) : 'unknown dir');

/** Sessions that need attention become inbox items. Working ones only show in the agents strip. */
export function sessionItems(sessions: SessionRow[]): InboxItem[] {
  return sessions
    .filter((s) => s.state !== 'working')
    .map((s) => ({
      id: `local:${s.kind}:${s.id}`,
      source: 'local',
      kind: s.kind,
      title: s.title,
      createdAt: s.since,
      mine: true,
      status: s.state,
      ref: s.kind === 'job' ? s.command : `${s.tool} · ${where(s)}`,
      keys: [`session:${s.id}`],
      session: {
        tool: s.tool,
        state: s.state,
        waitingFor: s.waitingFor,
        cwd: s.cwd,
        detail: s.detail,
        command: s.command,
        exitCode: s.exitCode,
        location: s.location,
        startedAt: s.startedAt,
        since: s.since,
      },
    }));
}
