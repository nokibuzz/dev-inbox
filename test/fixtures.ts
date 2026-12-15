import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { GOOGLE_CALENDAR_CALLS } from '../src/config.js';
import type { InboxItem } from '../src/core/item.js';
import { connect } from '../src/mcp/connect.js';
import { createAdapter } from '../src/sources/registry.js';
import type { ConnectedSource } from '../src/sources/runner.js';
import type { SourceConfig } from '../src/sources/types.js';
import { createSyntheticArgocdServer } from '../src/synthetic/argocdServer.js';
import { createSyntheticCalendarServer } from '../src/synthetic/calendarServer.js';
import { createSyntheticGitlabServer } from '../src/synthetic/gitlabServer.js';
import { createSyntheticJiraServer } from '../src/synthetic/jiraServer.js';

export const NOW = new Date('2026-12-09T09:00:00Z'); // 10:00 in Belgrade (TZ set in the test script)

export async function inMemorySource(config: Omit<SourceConfig, 'server'>, server: McpServer): Promise<ConnectedSource> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const conn = await connect(config.id, { transport: 'custom', create: () => clientSide });
  return { adapter: createAdapter({ ...config, server: { transport: 'custom', create: () => clientSide } }), conn };
}

export async function syntheticSources(now = NOW): Promise<ConnectedSource[]> {
  return Promise.all([
    inMemorySource({ id: 'gitlab', type: 'gitlab' }, createSyntheticGitlabServer({ seed: 42, now })),
    inMemorySource({ id: 'jira', type: 'jira' }, createSyntheticJiraServer({ now })),
    inMemorySource({ id: 'calendar', type: 'declarative', options: { calls: GOOGLE_CALENDAR_CALLS } }, createSyntheticCalendarServer({ now })),
    inMemorySource({ id: 'argocd', type: 'argocd' }, createSyntheticArgocdServer({ now })),
  ]);
}

export function item(partial: Partial<InboxItem> & Pick<InboxItem, 'id' | 'kind'>): InboxItem {
  return { source: 'test', title: partial.id, createdAt: NOW.toISOString(), keys: [], ...partial };
}

export const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
