import { sessionActivity, type ActivitySink } from '../core/activity.js';
import { featureOn, type FeatureFlags } from '../features.js';
import { enrichSessions, type ChangesStore } from './changes.js';
import { syncClaudeAgents, type SyncStore } from './discover.js';

/**
 * One local refresh, used by the TUI, `events`, `wait`, `poll` and the MCP server:
 * 1. read Claude Code's session list (no hooks needed), at most every few seconds;
 * 2. read the git changes of agents that just stopped.
 * Never throws: local extras must not break the inbox.
 */
export async function refreshLocal(store: SyncStore & ChangesStore, now: Date, features?: FeatureFlags, opts: { everyMs?: number } = {}): Promise<void> {
  if (featureOn('discover', features)) await syncClaudeAgents(store, now, opts);
  try {
    await enrichSessions(store);
    // After the changes are read, so the day's row carries them.
    if ('record' in store) for (const a of sessionActivity(store.sessions())) (store as ActivitySink).record(a, true);
  } catch {
    // git missing or the store closed while we were reading: try again next time.
  }
}
