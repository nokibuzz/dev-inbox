import { execRunner, type Runner } from './discover.js';
import type { SessionRow } from './sessions.js';

/**
 * "What did the agent change?" When an agent finishes or waits, Dev Inbox reads the git state of its
 * directory once: branch, files changed against HEAD, lines added and removed, new files.
 * Tier 0: plain git, no model. Read-only: `git diff --shortstat` and `git ls-files`.
 */
export interface Changes {
  /** The session `since` this was computed for. A new state means a new reading. */
  for: string;
  /** False when the directory is not a git repository (then nothing is shown). */
  repo: boolean;
  branch?: string;
  /** The repository folder (git toplevel): with the branch, it links the agent to its MR. */
  root?: string;
  files: number;
  insertions: number;
  deletions: number;
  untracked: number;
}

export function parseShortstat(out: string): Pick<Changes, 'files' | 'insertions' | 'deletions'> {
  const n = (re: RegExp) => Number(re.exec(out)?.[1] ?? 0);
  return { files: n(/(\d+) files? changed/), insertions: n(/(\d+) insertions?\(\+\)/), deletions: n(/(\d+) deletions?\(-\)/) };
}

export function formatChanges(c: Changes | undefined): string | undefined {
  if (!c?.repo) return undefined;
  const parts: string[] = [];
  if (c.branch) parts.push(c.branch);
  if (c.files === 0 && c.untracked === 0) parts.push('no uncommitted changes');
  else {
    if (c.files > 0) parts.push(`${c.files} file${c.files === 1 ? '' : 's'} +${c.insertions} −${c.deletions}`);
    if (c.untracked > 0) parts.push(`${c.untracked} new`);
  }
  return parts.join(' · ');
}

export async function readChanges(cwd: string, since: string, run: Runner = execRunner): Promise<Changes | undefined> {
  try {
    const [branch, stat, untracked, root] = await Promise.all([
      run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], 3000),
      run('git', ['-C', cwd, 'diff', 'HEAD', '--shortstat'], 5000),
      run('git', ['-C', cwd, 'ls-files', '--others', '--exclude-standard'], 5000),
      run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], 3000).catch(() => ''),
    ]);
    const b = branch.trim();
    return {
      for: since,
      repo: true,
      branch: b && b !== 'HEAD' ? b : undefined,
      root: root.trim() || undefined,
      ...parseShortstat(stat),
      untracked: untracked.split('\n').filter(Boolean).length,
    };
  } catch {
    return undefined; // not a git repo, git missing, or HEAD has no commits yet
  }
}

export interface ChangesStore {
  sessions(): SessionRow[];
  setChanges(id: string, changes: Changes): void;
}

/** Agents that stopped (waiting, done, failed) and have no reading for their current state get one. */
export async function enrichSessions(store: ChangesStore, run: Runner = execRunner): Promise<number> {
  const todo = store.sessions().filter((s) => s.kind === 'agent' && s.state !== 'working' && s.cwd && s.changes?.for !== s.since);
  let n = 0;
  for (const s of todo.slice(0, 8)) {
    const c = await readChanges(s.cwd!, s.since, run);
    // Store a reading even for a non-repo, so it is not retried every few seconds.
    store.setChanges(s.id, c ?? { for: s.since, repo: false, files: 0, insertions: 0, deletions: 0, untracked: 0 });
    if (c) n++;
  }
  return n;
}
