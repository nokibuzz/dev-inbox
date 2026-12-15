#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createSyntheticArgocdServer } from './argocdServer.js';
import { createSyntheticCalendarServer } from './calendarServer.js';
import { createSyntheticGitlabServer } from './gitlabServer.js';
import { createSyntheticJiraServer } from './jiraServer.js';
import { createSyntheticGrafanaServer } from './grafanaServer.js';
import { createSyntheticSentryServer } from './sentryServer.js';

// Stdio entry for the SYNTHETIC MCP servers: `server <gitlab|jira|calendar|argocd|grafana|sentry>`.
// Seed and clock are fixed by env for reproducible runs.
const seed = Number(process.env.DEV_INBOX_SEED ?? 42);
const now = process.env.DEV_INBOX_NOW ? new Date(process.env.DEV_INBOX_NOW) : new Date();
const kind = process.argv[2] ?? 'gitlab';

const factories: Record<string, () => McpServer> = {
  gitlab: () => createSyntheticGitlabServer({ seed, now }),
  jira: () => createSyntheticJiraServer({ now }),
  calendar: () => createSyntheticCalendarServer({ now }),
  argocd: () => createSyntheticArgocdServer({ now }),
  grafana: () => createSyntheticGrafanaServer({ now }),
  sentry: () => createSyntheticSentryServer({ now }),
};
const create = factories[kind];
if (!create) {
  console.error(`unknown synthetic server "${kind}"; use one of: ${Object.keys(factories).join(', ')}`);
  process.exit(2);
}
await create().connect(new StdioServerTransport());
