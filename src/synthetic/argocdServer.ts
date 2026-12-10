import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { generateArgocd } from './argocdData.js';

/**
 * A SYNTHETIC stand-in for the Argo CD MCP server (argoproj-labs/mcp-for-argocd), read tools only:
 * `list_applications` and `get_application`. Result shapes follow the Argo CD API; verify them
 * against the real server before trusting the mapping (see docs/adr/0003).
 */
export function createSyntheticArgocdServer(opts: { now: Date }): McpServer {
  const apps = generateArgocd(opts.now);
  const server = new McpServer(
    { name: 'synthetic-argocd', version: '0.0.3' },
    { instructions: 'SYNTHETIC data for Dev Inbox demos and evals. Not a real Argo CD.' },
  );
  const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    'list_applications',
    { description: 'List and filter Argo CD applications.', inputSchema: { search: z.string().optional() }, annotations: readOnly },
    async ({ search }) => json({ items: apps.filter((a) => !search || a.metadata.name.includes(search)) }),
  );
  server.registerTool(
    'get_application',
    { description: 'Get one Argo CD application.', inputSchema: { applicationName: z.string() }, annotations: readOnly },
    async ({ applicationName }) => {
      const app = apps.find((a) => a.metadata.name === applicationName);
      return app ? json(app) : { isError: true, content: [{ type: 'text' as const, text: `application ${applicationName} not found` }] };
    },
  );
  return server;
}
