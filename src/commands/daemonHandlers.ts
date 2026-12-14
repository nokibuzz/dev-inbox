import { dueBrief } from '../alerts.js';
import { alertsOf, healthOf, type AppConfig } from '../config.js';
import { allCards, healthRunner, type HealthRunner } from '../health/run.js';
import { eveningSummary, morningBrief, startOfDay } from '../core/activity.js';
import type { TickHandler } from './daemon.js';

/** Extra work the daemon does on each tick, beside alerts: daily briefs, post-deploy health. */
export function daemonHandlers(config: AppConfig): TickHandler[] {
  return [briefHandler(config), healthHandler(config)].filter((h): h is TickHandler => !!h);
}

/** Post-deploy health: a step on every polled tick (a check looks every few minutes on its own clock). */
export function healthHandler(config: AppConfig): TickHandler | undefined {
  if (!healthOf(config)) return undefined;
  let runner: HealthRunner | undefined;
  return async (tick, { state, send, log }) => {
    if (!tick.view || !tick.polled) return;
    runner ??= healthRunner(config, state);
    const finished = (await runner?.step(allCards(tick.view), tick.at, send)) ?? [];
    for (const c of finished) log(`health: ${c.target} ${c.state}: ${c.summary}`);
  };
}

/** The morning brief and the end-of-day summary, sent once a day each through the alert channels. */
export function briefHandler(config: AppConfig): TickHandler | undefined {
  const brief = alertsOf(config).brief;
  if (!brief?.morning && !brief?.evening) return undefined;
  return async (tick, { local, state, send }) => {
    const which = dueBrief(brief, tick.at);
    if (!which) return;
    const key = `brief:${which}:${startOfDay(tick.at).toISOString()}`;
    const activity = (from: Date) => [...state.activity(from), ...local.activity(from)];
    const snapshot = state.snapshot();
    const b =
      which === 'morning'
        ? morningBrief({ since: activity(new Date(startOfDay(tick.at).getTime() - 6 * 3_600_000)), snapshot, now: tick.at })
        : eveningSummary({ today: activity(startOfDay(tick.at)), snapshot, now: tick.at });
    // sendAlerts claims the key: one brief per day even when the daemon restarts inside the window.
    await send([{ title: b.title, body: b.body, priority: 'default', tags: [which === 'morning' ? 'sunrise' : 'checkered_flag'], key }]);
  };
}
