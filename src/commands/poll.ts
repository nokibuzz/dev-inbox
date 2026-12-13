import { triageOptionsOf, type AppConfig } from '../config.js';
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
export async function refreshSnapshot(config: AppConfig, now: Date): Promise<Snapshot> {
  const { sources, errors } = await connectSources(config.sources);
  try {
    const result = await pollAll(sources, now);
    const [local, state] = await Promise.all([openLocal(), openState(config)]);
    await refreshLocal(local, now, config.features);
    const sessions = local.sessions().filter((s) => isLive(s, now));
    const view = applyState(triage([...result.items, ...sessionItems(sessions)], now, undefined, triageOptionsOf(config)), state.list(), now);
    const snapshot = toSnapshot(view, now, config.synthetic, [...errors, ...result.stats.flatMap((s) => s.errors.map((e) => `${s.source}: ${e}`))]);
    state.saveSnapshot(snapshot);
    state.recordPoll(now, result.stats);
    local.close();
    state.close();
    return snapshot;
  } finally {
    await Promise.allSettled(sources.map((s) => s.conn.close()));
  }
}
