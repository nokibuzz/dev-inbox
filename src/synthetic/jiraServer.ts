import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { generateJira, JIRA_ME, jiraUrl, runJql } from './jiraData.js';

/**
 * A SYNTHETIC stand-in for the Atlassian Rovo MCP server, with its tool names
 * (`getJiraCurrentUser`, `searchJiraIssuesUsingJql`). Result shapes follow the Jira REST API;
 * verify them against the real server before trusting the mapping (see docs/adr/0002).
 */
export function createSyntheticJiraServer(opts: { now: Date }): McpServer {
  const issues = generateJira(opts.now);
  const server = new McpServer(
    { name: 'synthetic-jira', version: '0.0.2' },
    { instructions: 'SYNTHETIC data for Dev Inbox demos and evals. Not a real Jira site.' },
  );
  const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    'getJiraCurrentUser',
    { description: 'Get the current Jira user.', inputSchema: { cloudId: z.string().optional() }, annotations: readOnly },
    async () => json(JIRA_ME),
  );

  server.registerTool(
    'searchJiraIssuesUsingJql',
    {
      description: 'Search Jira work items with JQL.',
      inputSchema: { cloudId: z.string().optional(), jql: z.string(), maxResults: z.number().int().optional() },
      annotations: readOnly,
    },
    async ({ jql, maxResults }) => {
      try {
        const found = runJql(issues, jql).slice(0, maxResults ?? 50);
        return json({ issues: found.map((i) => ({ ...i, self: jiraUrl(i.key) })) });
      } catch (err) {
        return { isError: true, content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }] };
      }
    },
  );

  return server;
}
