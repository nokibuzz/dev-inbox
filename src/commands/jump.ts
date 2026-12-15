import { refreshLocal } from '../local/refresh.js';
import { runJump } from '../local/jump.js';
import { jumpPlan } from '../local/location.js';
import { isLive, where, type SessionRow } from '../local/sessions.js';
import type { SessionInfo } from '../core/item.js';
import { openLocal } from './common.js';
import { sessionMatches } from './watch.js';

/**
 * `dev-inbox jump [match]`: bring the terminal of an agent or job to the front.
 * Without a match it picks what most likely needs you: the agent waiting longest, then a failed job.
 * Bind it to a tmux key or a global hotkey: one key from anywhere to the agent that waits.
 */
export function pickSession(sessions: SessionRow[], query?: string): SessionRow | undefined {
  const pool = query ? sessions.filter((s) => sessionMatches(s, query)) : sessions;
  const rank = (s: SessionRow) => (s.state === 'waiting' ? 0 : s.state === 'failed' ? 1 : s.state === 'done' ? 2 : 3);
  return [...pool].sort((a, b) => rank(a) - rank(b) || a.since.localeCompare(b.since))[0];
}

/** Used by the TUI too. Returns one line about what happened. */
export function jumpToSession(s: Pick<SessionInfo, 'location' | 'cwd' | 'tool'>): string {
  const plan = jumpPlan(s.location, s.cwd);
  if (!plan) return 'No terminal saved for this session. It is saved when the agent reports from a terminal (TMUX, iTerm, WezTerm, kitty, VS Code…).';
  return runJump(plan) ? `Jumped to ${plan.label}` : `Could not jump to ${plan.label}`;
}

export async function jumpCommand(args: string[], now: Date): Promise<number> {
  const local = await openLocal();
  await refreshLocal(local, now, undefined, { everyMs: 0 });
  const sessions = local.sessions().filter((s) => isLive(s, now));
  local.close();
  const query = args.find((a) => !a.startsWith('-'));
  const s = pickSession(sessions, query);
  if (!s) {
    console.error(query ? `No live agent or job matches "${query}".` : 'No live agents or jobs.');
    return 1;
  }
  if (args.includes('--dry-run')) {
    const plan = jumpPlan(s.location, s.cwd);
    console.log(`${s.tool} · ${where(s)} (${s.state})\n${plan ? plan.commands.map((c) => c.join(' ')).join('\n') : 'no terminal saved'}`);
    return plan ? 0 : 1;
  }
  const message = jumpToSession(s);
  console.log(`${s.tool} · ${where(s)} (${s.state}): ${message}`);
  return message.startsWith('Jumped') ? 0 : 1;
}
