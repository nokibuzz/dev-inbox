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
  } catch {
    // git missing or the store closed while we were reading: try again next time.
  }
}
