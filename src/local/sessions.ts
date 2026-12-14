import { basename } from 'node:path';
import { refKey, type InboxItem, type SessionInfo, type SessionState } from '../core/item.js';
import { formatChanges } from './changes.js';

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
  // A job or agent whose process is gone while "working" or "waiting" was killed without reporting.
  // (Agents have a pid when Claude Code's session list reported them.)
  if ((s.state === 'working' || s.state === 'waiting') && s.pid && !pidAlive(s.pid)) return false;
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
      ref: s.kind === 'job' ? s.command : [`${s.tool} · ${where(s)}`, s.changes?.for === s.since ? formatChanges(s.changes) : undefined].filter(Boolean).join(' · '),
      // The branch links a finished agent to its MR: one card for "agent done → MR → CI".
      keys: [`session:${s.id}`, ...[s.changes?.repo ? refKey(s.changes.root ?? s.cwd, s.changes.branch) : undefined].filter((k): k is string => !!k)],
      session: {
        tool: s.tool,
        state: s.state,
        waitingFor: s.waitingFor,
        cwd: s.cwd,
        detail: s.detail,
        command: s.command,
        exitCode: s.exitCode,
        location: s.location,
        changes: s.changes,
        startedAt: s.startedAt,
        since: s.since,
      },
    }));
}
