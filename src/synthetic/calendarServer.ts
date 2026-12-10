import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { generateCalendar } from './calendarData.js';

/**
 * A SYNTHETIC stand-in for the Google Calendar MCP server (`list_events`).
 * Dev Inbox reads it through the declarative adapter, which is the point: no calendar code in the app.
 */
export function createSyntheticCalendarServer(opts: { now: Date }): McpServer {
  const events = generateCalendar(opts.now);
  const server = new McpServer(
    { name: 'synthetic-calendar', version: '0.0.2' },
    { instructions: 'SYNTHETIC data for Dev Inbox demos and evals. Not a real calendar.' },
  );
  server.registerTool(
    'list_events',
    {
      description: 'List events in a calendar between timeMin and timeMax.',
      inputSchema: {
        calendarId: z.string().optional(),
        timeMin: z.string().optional(),
        timeMax: z.string().optional(),
        showDeleted: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timeMin, timeMax, showDeleted }) => {
      const items = events.filter(
        (e) =>
          (showDeleted || e.status !== 'cancelled') &&
          (!timeMax || e.start.dateTime < new Date(timeMax).toISOString()) &&
          (!timeMin || e.end.dateTime > new Date(timeMin).toISOString()),
      );
      return { content: [{ type: 'text' as const, text: JSON.stringify({ kind: 'calendar#events', items }) }] };
    },
  );
  return server;
}
