import type { NewCard } from './automations.js';
import type { Bucket } from './core/rules.js';
import type { Card } from './core/triage.js';
import { desktopNotify } from './notify.js';
import { maskSecrets } from './mask.js';
import type { Visible } from './store/state.js';
import { fingerprint } from './store/state.js';
import { postTeams, teamsPayload, type TeamsConfig, type TeamsResult } from './teams.js';

/**
 * Alerts: what deserves an interruption. They go to the desktop (osascript, notify-send).
 * The same code runs in the TUI and in `dev-inbox daemon`, and every alert is claimed once in the
 * local database, so two running processes never alert twice.
 */
export interface AlertsConfig {
  /** Desktop notifications (osascript on macOS, notify-send on Linux). Default: on. */
  desktop?: boolean;
  /** Buckets that alert. Default: ["now"]. */
  buckets?: Bucket[];
  /** Card kinds that never alert, e.g. ["meeting"]. */
  muteKinds?: string[];
  /** More new cards than this at once become one summary alert. Default: 3. */
  batchOver?: number;
  /** Daily briefs from the daemon: a morning brief and an end-of-day summary ("09:00", "18:00"). Weekdays only unless weekends. */
  brief?: { morning?: string; evening?: string; weekends?: boolean };
  /** Teams channel or chat through a Workflows webhook. See src/teams.ts. */
  teams?: TeamsConfig;
  /** Set from the config, not by the user: demo alerts are labeled [SYNTHETIC]. */
  synthetic?: boolean;
}

export interface Alert {
  title: string;
  body: string;
  url?: string;
  /** urgent: an agent waiting, a failed deploy or health check. */
  priority: 'default' | 'high' | 'urgent';
  tags: string[];
  /** Claim key: the same alert is sent once. */
  key: string;
}

/** Cards that are new, or that moved up into an alerting bucket, since the previous view. */
export function freshCards(prev: Visible | undefined, next: Visible): NewCard[] {
  const all = (v: Visible) => (['now', 'today', 'digest'] as const).flatMap((bucket) => v.buckets[bucket].map((card) => ({ card, bucket })));
  if (!prev) return [];
  const before = new Map(all(prev).map((c) => [c.card.id, c.bucket]));
  const rank = { now: 0, today: 1, digest: 2 } as const;
  return all(next).filter((c) => {
    const was = before.get(c.card.id);
    return was === undefined || rank[c.bucket] < rank[was];
  });
}

const URGENT_RULES = new Set(['agent-needs-permission', 'agent-failed', 'deploy-unhealthy', 'deploy-pipeline-failed', 'health-problem']);

function toAlert({ card, bucket }: NewCard): Alert {
  return {
    title: card.verdict.reason,
    body: card.title,
    url: card.lead.url,
    priority: URGENT_RULES.has(card.verdict.ruleId) ? 'urgent' : bucket === 'now' ? 'high' : 'default',
    tags: [card.lead.kind, bucket],
    key: `alert:${card.id}:${fingerprint(card)}`,
  };
}

/** One alert per new card that should interrupt. sendAlerts claims each and batches a flood. */
export function decideAlerts(fresh: NewCard[], cfg: AlertsConfig = {}): Alert[] {
  const buckets = cfg.buckets ?? ['now'];
  const mute = new Set(cfg.muteKinds ?? []);
  // Health checks send their own, fuller alert (the verdict and where to look): skip the card alert.
  return fresh.filter((c) => buckets.includes(c.bucket) && !mute.has(c.card.lead.kind) && !c.card.verdict.ruleId.startsWith('health-')).map(toAlert);
}

/**
 * Meeting reminders: a meeting that starts within the "soon" window (default 15 min) alerts once.
 * Meetings are not cards (they sit beside the buckets), so they need their own reminder.
 */
export function meetingAlerts(view: Pick<Visible, 'meetings'>, cfg: AlertsConfig = {}): Alert[] {
  if ((cfg.muteKinds ?? []).includes('meeting')) return [];
  return view.meetings
    .filter((m) => m.verdict.ruleId === 'meeting-soon')
    .map((m) => ({
      title: `${m.verdict.reason}: ${m.item.title}`,
      body: m.item.project ? `${m.item.project} calendar` : 'Meeting',
      url: m.item.url,
      priority: 'high' as const,
      tags: ['meeting', 'now'],
      key: `meeting:${m.item.id}`,
    }));
}

/**
 * More alerts than `over` at once become one summary. It is built after each alert was claimed, from the
 * ones this process claimed: two processes that see the flood at different times never both send it.
 */
export function batchAlerts(claimed: Alert[], over = 3): Alert[] {
  if (claimed.length <= over) return claimed;
  const now = claimed.filter((a) => a.priority !== 'default').length;
  return [
    {
      title: `${claimed.length} new in your inbox${now ? ` (${now} need you now)` : ''}`,
      body: claimed
        .slice(0, 4)
        .map((a) => a.title)
        .join(' · '),
      priority: now ? 'high' : 'default',
      tags: ['inbox'],
      key: `alert:batch:${claimed[0]!.key}`,
    },
  ];
}

const minutes = (hhmm: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
};

/** Which daily brief is due now: within 2 hours after its time, on weekdays (or every day with weekends). */
export function dueBrief(brief: AlertsConfig['brief'], now: Date): 'morning' | 'evening' | undefined {
  if (!brief || (!brief.weekends && (now.getDay() === 0 || now.getDay() === 6))) return undefined;
  const t = now.getHours() * 60 + now.getMinutes();
  for (const which of ['morning', 'evening'] as const) {
    const at = minutes(brief[which] ?? '');
    if (at !== undefined && t >= at && t < at + 120) return which;
  }
  return undefined;
}

export interface AlertSink {
  claimOnce(key: string, now: Date): boolean;
  /** Stores the last Teams result for doctor. Optional: tests may leave it out. */
  put?(key: string, value: unknown): void;
}

export interface SendResult {
  sent: Alert[];
  errors: string[];
  teams?: TeamsResult[];
}

/**
 * Sends the alerts that nobody sent yet, to the desktop (unless off).
 * Throws only when the claim cannot be stored (a closed database): then nothing was sent, and the
 * caller may try again.
 */
export async function sendAlerts(
  alerts: Alert[],
  cfg: AlertsConfig,
  sink: AlertSink,
  now: Date,
  deps: { desktop?: (title: string, body: string) => void; teams?: (url: string, payload: object) => Promise<TeamsResult> } = {},
): Promise<SendResult> {
  const result: SendResult = { sent: [], errors: [] };
  const desktop = deps.desktop ?? desktopNotify;
  const claimed = alerts.filter((a) => sink.claimOnce(a.key, now));
  const batch = batchAlerts(claimed, cfg.batchOver ?? 3);
  for (const alert of batch) {
    result.sent.push(alert);
    // Demo data is labeled: it must never look like a real incident.
    const title = cfg.synthetic ? `[SYNTHETIC] ${alert.title}` : alert.title;
    if (cfg.desktop !== false) desktop(`Dev Inbox: ${title}`, maskSecrets(alert.body));
  }
  // Teams: demo alerts never go to a shared channel. Claimed separately, so desktop and Teams stay independent.
  const url = cfg.teams?.enabled !== false ? cfg.teams?.webhook : undefined;
  if (url && !cfg.synthetic) {
    const post = deps.teams ?? ((u: string, p: object) => postTeams(u, p));
    for (const alert of batch.filter((a) => sink.claimOnce(`teams:${a.key}`, now))) {
      const r = await post(url, teamsPayload(alert));
      result.teams = [...(result.teams ?? []), r];
      sink.put?.('teams:last', { at: now.toISOString(), ...r });
      if (r.state !== 'accepted') result.errors.push(`teams: ${r.detail}`);
    }
  }
  return result;
}


