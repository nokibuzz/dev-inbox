import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { generateGitlab, type SyntheticOptions } from './gitlabData.js';

/**
 * A SYNTHETIC stand-in for the official GitLab MCP server (`/api/v4/mcp`).
 * It uses the same tool names (`list_todos`, `list_merge_requests`, `list_pipelines`)
 * so Dev Inbox can switch to the real server with a config change.
 * Argument and result shapes are a best guess from the GitLab REST API; verify them
 * against a real server before trusting the mapping (see docs/adr/0001).
 */
export function createSyntheticGitlabServer(opts: SyntheticOptions): McpServer {
  const data = generateGitlab(opts);
  const server = new McpServer(
    { name: 'synthetic-gitlab', version: '0.0.1' },
    { instructions: 'SYNTHETIC data for Dev Inbox demos and evals. Not a real GitLab instance.' },
  );
  const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    'list_todos',
    {
      description: "List the current user's to-do items.",
      inputSchema: { state: z.enum(['pending', 'done']).optional(), action: z.string().optional() },
      annotations: readOnly,
    },
    async ({ state, action }) =>
      json(data.todos.filter((t) => (!state || t.state === state) && (!action || t.action_name === action))),
  );

  server.registerTool(
    'list_merge_requests',
    {
      description: 'List merge requests across all projects visible to the current user.',
      inputSchema: {
        scope: z.enum(['created_by_me', 'assigned_to_me', 'review_requested']).optional(),
        state: z.enum(['opened', 'merged', 'all']).optional(),
      },
      annotations: readOnly,
    },
    async ({ scope, state }) => {
      const me = data.me.username;
      const inScope = (mr: (typeof data.mergeRequests)[number]) => {
        if (scope === 'created_by_me') return mr.author.username === me;
        if (scope === 'assigned_to_me') return mr.assignees.some((u) => u.username === me);
        if (scope === 'review_requested') return mr.reviewers.some((u) => u.username === me);
        return true;
      };
      return json(data.mergeRequests.filter((mr) => inScope(mr) && (!state || state === 'all' || mr.state === state)));
    },
  );

  server.registerTool(
    'list_pipelines',
    {
      description: 'List pipelines. Filter by user, status or ref.',
      inputSchema: {
        username: z.string().optional(),
        status: z.enum(['success', 'failed', 'running']).optional(),
        ref: z.string().optional(),
      },
      annotations: readOnly,
    },
    async ({ username, status, ref }) =>
      json(
        data.pipelines.filter(
          (p) => (!username || p.user.username === username) && (!status || p.status === status) && (!ref || p.ref === ref),
        ),
      ),
  );

  server.registerTool(
    'get_user',
    { description: 'Get the current user.', inputSchema: {}, annotations: readOnly },
    async () => json(data.me),
  );

  return server;
}
