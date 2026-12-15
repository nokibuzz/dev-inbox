import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { healthStory, sentryIssuesFor } from './healthData.js';

/** A SYNTHETIC Sentry MCP server with search_issues, shaped like @sentry/mcp-server. Data from healthData.ts. */
export function createSyntheticSentryServer({ now }: { now: Date }): McpServer {
  const story = healthStory(now);
  const server = new McpServer({ name: 'synthetic-sentry', version: '0.0.1' });
  const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

  server.registerTool(
    'search_issues',
    {
      description: 'Search Sentry issues with a query, e.g. "is:unresolved firstSeen:-1h".',
      inputSchema: {
        organizationSlug: z.string(),
        projectSlugOrId: z.string().optional(),
        query: z.string().optional(),
        sort: z.enum(['date', 'freq', 'new', 'user']).optional(),
        limit: z.number().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ projectSlugOrId, query, limit }) => {
      // Supports the two filters Dev Inbox sends: firstSeen:>=ISO and firstSeen:<=ISO.
      const from = /firstSeen:>=?(\S+)/.exec(query ?? '')?.[1];
      const to = /firstSeen:<=?(\S+)/.exec(query ?? '')?.[1];
      const ms = (s: string) => Date.parse(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
      const issues = sentryIssuesFor(story, projectSlugOrId ?? '').filter((i) => {
        const seen = Date.parse(String(i.firstSeen));
        return (!from || seen >= ms(from)) && (!to || seen <= ms(to));
      });
      return json({ issues: issues.slice(0, limit ?? 10) });
    },
  );
  return server;
}
