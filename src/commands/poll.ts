import { TaskList, taskItems } from '../local/tasks.js';
import { alertsOf, triageOptionsOf, type AppConfig } from '../config.js';
import { sendAlerts } from '../alerts.js';
import { allCards, healthRunner } from '../health/run.js';
import { daemonAlive } from './daemon.js';
import { recordView } from '../core/activity.js';
import { refreshLocal } from '../local/refresh.js';
import { triage } from '../core/triage.js';
import { isLive, sessionItems } from '../local/sessions.js';
import { connectSources, pollAll } from '../sources/runner.js';
import { toSnapshot, type Snapshot } from '../store/snapshot.js';
import { applyState } from '../store/state.js';
import { openLocal, openState } from './common.js';

/**
 * One headless poll: sources + local sessions → triage → state → saved snapshot.
 * For cron or launchd, and for the MCP server's `refresh`. Same pipeline as the TUI.
 */
export async function refreshSnapshot(config: AppConfig, now: Date, opts: { health?: boolean } = {}): Promise<Snapshot> {
  const { sources, errors } = await connectSources(config.sources);
  try {
    const result = await pollAll(sources, now);
    const [local, state] = await Promise.all([openLocal(), openState(config)]);
    await refreshLocal(local, now, config.features);
    const sessions = local.sessions().filter((s) => isLive(s, now));
    // From cron, `poll` keeps health checks going when no daemon runs.
    const health = healthRunner(config, state);
    // Read-only callers (standup, brief) show the stored verdicts but never probe or alert.
    if (health && opts.health !== false && !daemonAlive(local, now)) {
      await health.step(allCards(triage(result.items, now, undefined, triageOptionsOf(config))), now, (list) => sendAlerts(list, alertsOf(config), local, now)).catch(() => []);
      await health.close();
    }
    const view = applyState(triage([...result.items, ...sessionItems(sessions), ...taskItems(new TaskList(local).all()), ...(health?.items() ?? [])], now, undefined, triageOptionsOf(config)), state.list(), now);
    const snapshot = toSnapshot(view, now, config.synthetic, [...errors, ...result.stats.flatMap((s) => s.errors.map((e) => `${s.source}: ${e}`))]);
    state.saveSnapshot(snapshot);
    state.recordPoll(now, result.stats);
    recordView(state, view);
    local.close();
    state.close();
    return snapshot;
  } finally {
    await Promise.allSettled(sources.map((s) => s.conn.close()));
  }
}
