import { cardCategory } from '../core/category.js';
import type { InboxItem, SourceStats, TaskInfo } from '../core/item.js';
import { refreshLocal } from '../local/refresh.js';
import { basename } from 'node:path';
import { triageOptionsOf, type AppConfig } from '../config.js';
import type { Bucket } from '../core/rules.js';
import { triage, type Card } from '../core/triage.js';
import { isLive, sessionItems, where, type SessionRow } from '../local/sessions.js';
import { TaskList, taskItems } from '../local/tasks.js';
import { connectSources, pollAll, type PollResult } from '../sources/runner.js';
import { applyState, type Visible } from '../store/state.js';
import { openLocal, openState } from './common.js';

/**
 * `dev-inbox events` and `dev-inbox wait`: the inbox as a stream, for scripts and agents.
 * Local sessions are read every 2 s (no network). Sources are polled every pollSeconds, only when needed.
 */
export interface Tick {
  at: Date;
  sessions: SessionRow[];
  view?: Visible;
  /** Stats of the last source poll (errors, stale flags). */
  stats?: SourceStats[];
  /** True on the tick right after a source poll. */
  polled?: boolean;
}

export async function* watch(
  config: AppConfig,
  opts: { now: () => Date; withSources: boolean; localMs?: number; signal?: AbortSignal; extraItems?: () => InboxItem[] },
): AsyncGenerator<Tick> {
  const local = await openLocal();
  const state = opts.withSources ? await openState(config) : undefined;
  const { sources } = opts.withSources ? await connectSources(config.sources) : { sources: [] };
  let result: PollResult | undefined;
  let polledAt = 0;
  try {
    while (!opts.signal?.aborted) {
      const at = opts.now();
      let polled = false;
      if (opts.withSources && Date.now() - polledAt >= config.pollSeconds * 1000) {
        result = await pollAll(sources, at);
        polledAt = Date.now();
        polled = true;
      }
      await refreshLocal(local, at, config.features);
      const sessions = local.sessions().filter((s) => isLive(s, at));
      const view =
        opts.withSources && result && state
          ? applyState(triage([...result.items, ...sessionItems(sessions), ...taskItems(new TaskList(local).all()), ...(opts.extraItems?.() ?? [])], at, undefined, triageOptionsOf(config)), state.list(), at)
          : undefined;
      yield { at, sessions, view, stats: result?.stats, polled };
      await new Promise((r) => setTimeout(r, opts.localMs ?? 2000));
    }
  } finally {
    local.close();
    state?.close();
    await Promise.allSettled(sources.map((s) => s.conn.close()));
  }
}

/**
 * Cards in the stream: the buckets, plus today's meetings that have not ended (meetings sit beside the
 * buckets in the TUI; a reader such as ViperTerm shows them as cards: "Starts in 10 min").
 */
const cardsOf = (view: Visible) => [
  ...(['now', 'today', 'digest'] as const).flatMap((bucket) => view.buckets[bucket].map((card) => ({ card, bucket }))),
  ...(view.meetings ?? [])
    .filter((m) => m.verdict.ruleId === 'meeting-soon' || m.verdict.ruleId === 'meeting-today')
    .map((m) => ({ card: { id: `meeting:${m.item.id}`, lead: m.item, verdict: m.verdict, items: [{ item: m.item, verdict: m.verdict }], keys: m.item.keys, title: m.item.title } as unknown as Card, bucket: m.verdict.bucket })),
];

export const cardMatches = (card: Card, q: string) => [card.title, card.verdict.reason, card.lead.ref, card.id, ...card.keys].some((t) => t?.toLowerCase().includes(q.toLowerCase()));
export const sessionMatches = (s: SessionRow, q: string) => [s.id, s.tool, s.title, s.command, s.cwd ? basename(s.cwd) : undefined].some((t) => t?.toLowerCase().includes(q.toLowerCase()));

export type InboxEvent =
  | { type: 'session'; id: string; kind: string; tool: string; where: string; state: string; waitingFor?: string; detail?: string; exitCode?: number; at: string }
  | { type: 'session.end'; id: string; at: string }
  | { type: 'card.added' | 'card.changed'; id: string; bucket: Bucket; rule: string; reason: string; title: string; ref?: string; url?: string; kind?: string; category?: string; task?: TaskInfo; at: string; synthetic?: boolean }
  | { type: 'card.removed'; id: string; title: string; at: string }
  /** First line of the stream: who is talking, so a reader can check it understands the stream. */
  | { type: 'ready'; id: 'dev-inbox'; version: string; protocol: number; synthetic: boolean; configured: boolean; at: string }
  /** A source's health after a poll: ok, or the error that kept its cards from loading. */
  | { type: 'source'; id: string; ok: boolean; error?: string; stale?: boolean; items: number; at: string };

/** Source health events for the sources whose state changed since the last tick. */
export function sourceEvents(prev: SourceStats[] | undefined, next: SourceStats[] | undefined, at: string): InboxEvent[] {
  if (!next) return [];
  const before = new Map((prev ?? []).map((s) => [s.source, s]));
  const events: InboxEvent[] = [];
  for (const s of next) {
    const ok = s.errors.length === 0;
    const error = ok ? undefined : s.errors.filter((e) => !e.startsWith('showing data from')).join('; ').slice(0, 300) || s.errors[0];
    const p = before.get(s.source);
    const pOk = p ? p.errors.length === 0 : undefined;
    const pErr = p && !pOk ? p.errors.filter((e) => !e.startsWith('showing data from')).join('; ').slice(0, 300) || p.errors[0] : undefined;
    if (pOk === ok && pErr === error) continue;
    events.push({ type: 'source', id: s.source, ok, ...(error ? { error } : {}), ...(s.stale ? { stale: true } : {}), items: s.items, at });
  }
  return events;
}

/** What changed between two ticks. Pure, so it is easy to test. */
export function diffTicks(prev: Tick | undefined, next: Tick): InboxEvent[] {
  const at = next.at.toISOString();
  const events: InboxEvent[] = [];
  const before = new Map((prev?.sessions ?? []).map((s) => [s.id, s]));
  for (const s of next.sessions) {
    const p = before.get(s.id);
    if (!p || p.state !== s.state || p.waitingFor !== s.waitingFor) {
      events.push({ type: 'session', id: s.id, kind: s.kind, tool: s.tool, where: s.kind === 'job' ? (s.command ?? s.title) : where(s), state: s.state, waitingFor: s.waitingFor, detail: s.detail, exitCode: s.exitCode, at });
    }
    before.delete(s.id);
  }
  if (prev) for (const id of before.keys()) events.push({ type: 'session.end', id, at });

  // Without a previous view (first tick, or sources just answered), every card counts as added.
  if (next.view) {
    const old = new Map(cardsOf(prev?.view ?? { buckets: { now: [], today: [], digest: [] } } as unknown as Visible).map((c) => [c.card.id, c]));
    for (const { card, bucket } of cardsOf(next.view)) {
      const o = old.get(card.id);
      const body = { id: card.id, bucket, rule: card.verdict.ruleId, reason: card.verdict.reason, title: card.title, ref: card.lead.ref, url: card.lead.url, kind: card.lead.kind, category: cardCategory(card), ...(card.lead.task ? { task: card.lead.task } : {}), at };
      if (!o) events.push({ type: 'card.added', ...body });
      // A task you edited (title, due, link) is a change too, even when its bucket stays.
      else if (o.bucket !== bucket || o.card.verdict.ruleId !== card.verdict.ruleId || (card.lead.kind === 'task' && (o.card.verdict.reason !== card.verdict.reason || o.card.title !== card.title || o.card.lead.url !== card.lead.url))) events.push({ type: 'card.changed', ...body });
      old.delete(card.id);
    }
    for (const { card } of old.values()) events.push({ type: 'card.removed', id: card.id, title: card.title, at });
  }
  return events;
}

export function parseDuration(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(text.trim());
  if (!m) return undefined;
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? 's') as 's' | 'm' | 'h'];
}

export function formatEvent(e: InboxEvent): string {
  // Local wall-clock time: the JSON keeps UTC, the text line is for people.
  const d = new Date(e.at);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  switch (e.type) {
    case 'session':
      return `${time} ${e.kind} ${e.tool} · ${e.where}: ${e.state}${e.waitingFor ? ` for ${e.waitingFor}` : ''}${e.exitCode !== undefined ? ` (exit ${e.exitCode})` : ''}`;
    case 'session.end':
      return `${time} session ended ${e.id}`;
    case 'card.removed':
      return `${time} gone: ${e.title}`;
    case 'ready':
      return `${time} dev-inbox ${e.version} ready`;
    case 'source':
      return `${time} source ${e.id}: ${e.ok ? `ok (${e.items})` : `failing: ${e.error}`}`;
    default:
      return `${time} ${e.type === 'card.added' ? 'new' : 'now'} ${e.bucket.toUpperCase()}: ${e.reason} · ${e.title}`;
  }
}

export async function eventsCommand(config: AppConfig, args: string[], now: () => Date): Promise<number> {
  const text = args.includes('--text');
  const withSources = !args.includes('--local');
  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());
  let prev: Tick | undefined;
  let lastStats: SourceStats[] | undefined;
  if (!text) {
    const { VERSION, EVENTS_PROTOCOL } = await import('../version.js');
    console.log(JSON.stringify({ type: 'ready', id: 'dev-inbox', version: VERSION, protocol: EVENTS_PROTOCOL, synthetic: Boolean(config.synthetic), configured: !config.unconfigured, at: now().toISOString() }));
  }
  for await (const tick of watch(config, { now, withSources, signal: controller.signal })) {
    // The first tick is the baseline: nothing is reported, unless --initial reports it as "added".
    // Sources answer a little later than local sessions: the first tick with a view is the card baseline.
    let events: InboxEvent[];
    if (args.includes('--initial')) events = diffTicks(prev, tick);
    else if (!prev) events = [];
    else if (tick.view && !prev.view) events = diffTicks(prev, { ...tick, view: undefined });
    else events = diffTicks(prev, tick);
    // Demo data says so in the stream too, so a reader (ViperTerm's panel) can label it.
    if (tick.stats) {
      events.push(...sourceEvents(lastStats, tick.stats, tick.at.toISOString()));
      lastStats = tick.stats;
    }
    for (const e of events) console.log(text ? formatEvent(e) : JSON.stringify(config.synthetic && e.type.startsWith('card') ? { ...e, synthetic: true } : e));
    prev = tick;
  }
  return 0;
}

const WAIT_USAGE = `usage:
  dev-inbox wait agent [match]          until a matching agent stops working (waiting or done)
  dev-inbox wait job [match]            until a matching job finishes (exit 1 if it failed)
  dev-inbox wait card <match> [--gone | --rule <id> | --bucket now|today|digest]
                                        default: until the card's status (rule) changes
options: --timeout 30m (exit 124 when it runs out)`;

/** Exit codes: 0 happened, 1 a waited job failed, 2 usage, 124 timeout. Prints one line about what happened. */
export async function waitCommand(config: AppConfig, args: string[], now: () => Date): Promise<number> {
  const [what, ...rest] = args;
  const opt = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const values = new Set(['--timeout', '--rule', '--bucket'].map((o) => opt(o)).filter(Boolean));
  const query = rest.find((a) => !a.startsWith('--') && !values.has(a)) ?? '';
  const timeout = parseDuration(opt('--timeout'));
  if (!what || !['agent', 'job', 'card'].includes(what) || (what === 'card' && !query) || (opt('--timeout') && !timeout)) {
    console.error(WAIT_USAGE);
    return 2;
  }
  const controller = new AbortController();
  const timer = timeout ? setTimeout(() => controller.abort(), timeout) : undefined;
  const started = now();
  let initial: { rule: string; bucket: Bucket } | undefined;
  let seen = false;
  let told = false;
  try {
    for await (const tick of watch(config, { now, withSources: what === 'card', signal: controller.signal })) {
      if (what !== 'card') {
        const kind = what === 'agent' ? 'agent' : 'job';
        const matching = tick.sessions.filter((s) => s.kind === kind && (!query || sessionMatches(s, query)));
        // A wait for you (or a failure) counts at once. An old "done" does not: you wait for the next stop.
        const hit = matching.find((s) => s.state === 'waiting' || (s.state !== 'working' && new Date(s.since) >= started) || (s.state === 'failed' && kind === 'agent'));
        if (!hit && !told) {
          told = true;
          console.error(matching.length ? `waiting for ${matching.map((s) => `${s.tool} · ${where(s)} (${s.state})`).join(', ')}…` : `no ${kind} matches${query ? ` "${query}"` : ''} yet; waiting…`);
        }
        if (hit) {
          console.log(`${hit.kind === 'job' ? `\`${hit.command ?? hit.title}\`` : `${hit.tool} · ${where(hit)}`}: ${hit.state}${hit.waitingFor ? ` for ${hit.waitingFor}` : ''}`);
          return hit.state === 'failed' ? 1 : 0;
        }
        continue;
      }
      if (!tick.view) continue;
      const found = cardsOf(tick.view).find((c) => cardMatches(c.card, query));
      if (found) seen = true;
      if (!told) {
        told = true;
        console.error(found ? `watching ${found.bucket.toUpperCase()}: ${found.card.verdict.reason} · ${found.card.title}` : `no card matches "${query}" yet; waiting…`);
      }
      if (!initial && found) initial = { rule: found.card.verdict.ruleId, bucket: found.bucket };
      const rule = opt('--rule');
      const bucket = opt('--bucket');
      const done = rest.includes('--gone')
        ? seen && !found
        : rule
          ? found?.card.verdict.ruleId === rule
          : bucket
            ? found?.bucket === bucket
            : Boolean(initial && found && (found.card.verdict.ruleId !== initial.rule || found.bucket !== initial.bucket)) || (Boolean(initial) && !found);
      if (done) {
        console.log(found ? `${found.bucket.toUpperCase()}: ${found.card.verdict.reason} · ${found.card.title}` : `gone: ${query}`);
        return 0;
      }
    }
    console.error(`timed out after ${opt('--timeout')}`);
    return 124;
  } finally {
    clearTimeout(timer);
  }
}
