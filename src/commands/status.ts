import { loadConfig } from '../config.js';
import { focusActive } from '../core/focus.js';
import { isLive, type SessionRow } from '../local/sessions.js';
import type { Snapshot } from '../store/snapshot.js';
import { minutesAgo, openLocal, openState } from './common.js';

/**
 * `dev-inbox status`: one line for tmux, starship or the Claude Code statusline.
 * Reads the last snapshot and live sessions from disk; never calls a server, so it can run every second.
 */
export interface StatusLine {
  now: number;
  today: number;
  agentsWaiting: number;
  agentsWorking: number;
  focusMinutesLeft?: number;
  snapshotAgeMinutes?: number;
  text: string;
}

const LOCAL_KINDS = new Set(['agent', 'job']);
const STALE_MINUTES = 15;

export function formatStatus(input: {
  now: Date;
  snapshot?: { at: string; cards: Array<{ bucket: string; kind: string }>; errors?: string[] };
  sessions: SessionRow[];
  focus?: { startedAt: string; until: string };
}): StatusLine {
  const remote = (input.snapshot?.cards ?? []).filter((c) => !LOCAL_KINDS.has(c.kind));
  const live = input.sessions.filter((s) => isLive(s, input.now));
  const waiting = live.filter((s) => s.kind === 'agent' && s.state === 'waiting');
  const permission = waiting.filter((s) => s.waitingFor === 'permission').length;
  const failedJobs = live.filter((s) => s.kind === 'job' && s.state === 'failed' && s.exitCode !== 130 && minutesAgo(s.since, input.now) <= 60).length;
  const failedAgents = live.filter((s) => s.kind === 'agent' && s.state === 'failed' && minutesAgo(s.since, input.now) <= 240).length;
  const now = remote.filter((c) => c.bucket === 'now').length + permission + failedJobs + failedAgents;
  // Sources that failed on the last poll: the counts may be old, so say so instead of a calm ▲0.
  const sourceErrors = new Set((input.snapshot?.errors ?? []).map((e) => e.split(':')[0])).size;
  const today = remote.filter((c) => c.bucket === 'today').length;
  const working = live.filter((s) => s.state === 'working').length;
  const age = input.snapshot ? minutesAgo(input.snapshot.at, input.now) : undefined;
  const focusLeft = focusActive(input.focus, input.now) ? Math.ceil((new Date(input.focus.until).getTime() - input.now.getTime()) / 60_000) : undefined;

  const parts = [
    input.snapshot ? `▲${now} now · ${today} today` : `▲${now} now · run dev-inbox to poll`,
    waiting.length ? `◐ ${waiting.length} agent${waiting.length > 1 ? 's' : ''} waiting` : '',
    working ? `● ${working} working` : '',
    focusLeft !== undefined ? `focus ${focusLeft}m` : '',
    age !== undefined && age > STALE_MINUTES ? `stale ${age}m` : '',
    sourceErrors ? `⚠ ${sourceErrors} source${sourceErrors > 1 ? 's' : ''} failing` : '',
  ].filter(Boolean);
  return { now, today, agentsWaiting: waiting.length, agentsWorking: working, focusMinutesLeft: focusLeft, snapshotAgeMinutes: age, text: parts.join(' · ') };
}

/**
 * SwiftBar / xbar format: the first line is the menu-bar title, then a dropdown. Card text is cleaned of
 * `|` (the field separator) and new lines, so a ticket title cannot add menu actions.
 */
/** bash="/path/node" param1="/path/cli.js": how SwiftBar and xbar run a command on click. */
function openParams(self: string): string {
  const argv = [...self.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
  return [`bash="${argv[0]}"`, ...argv.slice(1).map((a, i) => `param${i + 1}="${a}"`)].join(' ');
}

export function formatXbar(line: StatusLine, input: { snapshot?: Snapshot; sessions: SessionRow[]; now: Date; self: string }): string {
  const clean = (t: string) => t.replace(/[|\r\n]+/g, ' ').slice(0, 90);
  const cards = input.snapshot?.cards ?? [];
  const out = [`${line.now ? `▲${line.now}` : '✓'}${line.agentsWaiting ? ` ◐${line.agentsWaiting}` : ''}${line.agentsWorking ? ` ●${line.agentsWorking}` : ''} | ${line.now ? 'color=#d0021b' : ''}`.trim(), '---'];
  for (const bucket of ['now', 'today'] as const) {
    const list = cards.filter((c) => c.bucket === bucket).slice(0, 8);
    if (!list.length) continue;
    out.push(`${bucket === 'now' ? 'NEEDS YOU NOW' : 'TODAY'} | size=11`);
    for (const c of list) out.push(`${clean(c.reason)} · ${clean(c.title)}${c.url && /^https?:\/\//.test(c.url) ? ` | href=${c.url}` : ''}`);
  }
  const waiting = input.sessions.filter((s) => isLive(s, input.now) && s.state === 'waiting');
  if (waiting.length) {
    out.push('AGENTS WAITING | size=11');
    for (const s of waiting.slice(0, 6)) out.push(`◐ ${clean(s.title)} (${s.waitingFor ?? 'input'})`);
  }
  out.push('---', `${clean(line.text)} | size=11`, `Open the inbox | ${openParams(input.self)} terminal=true`, 'Refresh | refresh=true');
  return out.join('\n');
}

export async function statusCommand(args: string[], configPath?: string): Promise<void> {
  const config = await loadConfig(configPath);
  const [local, state] = await Promise.all([openLocal(), openState(config)]);
  const fixed = process.env.DEV_INBOX_NOW ? new Date(process.env.DEV_INBOX_NOW) : new Date();
  const line = formatStatus({ now: fixed, snapshot: state.snapshot(), sessions: local.sessions(), focus: local.focus() });
  if (args.includes('--xbar')) {
    const { selfCommand } = await import('./setup.js');
    console.log(formatXbar(line, { snapshot: state.snapshot(), sessions: local.sessions(), now: fixed, self: selfCommand() }));
  } else console.log(args.includes('--json') ? JSON.stringify(line) : line.text);
  local.close();
  state.close();
}
