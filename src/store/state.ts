import { createHash } from 'node:crypto';
import type { Card, Triage } from '../core/triage.js';

/**
 * Local triage state: what the user marked done or snoozed. Pure logic here; storage is in sqlite.ts.
 * Done means "done until something changes": a new item, status or wait in the card brings it back.
 * Nothing is synced to the source yet; writes back to GitLab or Jira come later and stay opt-in.
 */
export interface CardState {
  cardId: string;
  keys: string[];
  action: 'done' | 'snoozed';
  /** For snoozed: ISO time it comes back (for event snoozes: the latest it comes back). */
  until?: string;
  /**
   * Snooze until something happens instead of a time:
   * "status": the card's rule changes (pipeline finished, deploy went healthy, agent stopped waiting…);
   * "now": the card needs you now.
   */
  untilEvent?: 'status' | 'now';
  /** The rule when the user snoozed, for untilEvent "status". */
  ruleId?: string;
  /** What the card looked like when the user acted. */
  fingerprint: string;
  at: string;
}

export interface StateStore {
  list(): CardState[];
  set(state: CardState): void;
  clear(cardId: string): void;
}

export interface HiddenCard {
  card: Card;
  state: CardState;
  why: string;
}

export interface Visible extends Triage {
  hidden: HiddenCard[];
  /** Cards that came back because they changed after "done". The UI marks them. */
  resurfaced: Set<string>;
}

export function fingerprint(card: Card): string {
  // session.since moves on every state change: "done" on one permission request must not hide the next one.
  const parts = card.items
    .map(({ item }) => `${item.id}|${item.status ?? ''}|${item.waiting?.since ?? ''}|${item.deploy ? JSON.stringify(item.deploy) : ''}|${item.session?.since ?? ''}`)
    .sort();
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);
}

export function stateFor(card: Card, action: CardState['action'], now: Date, until?: Date): CardState {
  return { cardId: card.id, keys: card.keys, action, until: until?.toISOString(), fingerprint: fingerprint(card), at: now.toISOString() };
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** Applies done and snooze to a triage. Every hidden card is listed with why, so nothing disappears silently. */
export function applyState(t: Triage, states: CardState[], now: Date): Visible {
  const hidden: HiddenCard[] = [];
  const resurfaced = new Set<string>();
  const latest = (card: Card) =>
    states.filter((s) => s.keys.some((k) => card.keys.includes(k))).sort((a, b) => b.at.localeCompare(a.at))[0];

  const keep = (card: Card): boolean => {
    const state = latest(card);
    if (!state) return true;
    const changed = state.fingerprint !== fingerprint(card);
    if (state.action === 'done') {
      if (changed) {
        resurfaced.add(card.id);
        return true;
      }
      hidden.push({ card, state, why: 'done' });
      return false;
    }
    const active = !!state.until && new Date(state.until) > now;
    if (state.untilEvent && active) {
      const happened = state.untilEvent === 'now' ? card.verdict.bucket === 'now' : card.verdict.ruleId !== state.ruleId;
      if (happened) {
        resurfaced.add(card.id);
        return true;
      }
      hidden.push({ card, state, why: state.untilEvent === 'now' ? 'until it needs you now' : `until "${card.verdict.reason}" changes` });
      return false;
    }
    // A snoozed card still breaks through if it changed and became urgent.
    if (active && !(changed && card.verdict.bucket === 'now')) {
      hidden.push({ card, state, why: `snoozed until ${clock(state.until!)}` });
      return false;
    }
    return true;
  };

  return {
    ...t,
    buckets: { now: t.buckets.now.filter(keep), today: t.buckets.today.filter(keep), digest: t.buckets.digest.filter(keep) },
    hidden,
    resurfaced,
  };
}

/** An event snooze: back when the event happens, or after `maxDays` at the latest, so nothing hides forever. */
export function snoozeUntilEvent(card: Card, event: 'status' | 'now', now: Date, maxDays = 3): CardState {
  return { ...stateFor(card, 'snoozed', now, new Date(now.getTime() + maxDays * 86_400_000)), untilEvent: event, ruleId: card.verdict.ruleId };
}

/** Snooze presets: a couple of hours, or tomorrow morning. */
export function snoozeUntil(preset: 'hours' | 'tomorrow', now: Date): Date {
  if (preset === 'hours') return new Date(now.getTime() + 2 * 3_600_000);
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d;
}

export class MemoryStore implements StateStore {
  private states = new Map<string, CardState>();
  list() {
    return [...this.states.values()];
  }
  set(state: CardState) {
    this.states.set(state.cardId, state);
  }
  clear(cardId: string) {
    this.states.delete(cardId);
  }
}
