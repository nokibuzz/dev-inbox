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
      description: 'List events in a calendar between startTime and endTime (same inputs as Google Calendar MCP).',
      inputSchema: {
        calendarId: z.string().optional(),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        orderBy: z.string().optional(),
        pageSize: z.number().optional(),
        showDeleted: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ startTime, endTime, showDeleted }) => {
      // Like Google: times without an offset are local wall time (new Date() reads them as local).
      const list = events.filter(
        (e) =>
          (showDeleted || e.status !== 'cancelled') &&
          (!endTime || e.start.dateTime < new Date(endTime).toISOString()) &&
          (!startTime || e.end.dateTime > new Date(startTime).toISOString()),
      );
      return { content: [{ type: 'text' as const, text: JSON.stringify({ summary: 'SYNTHETIC calendar', timeZone: 'Europe/Belgrade', events: list }) }] };
    },
  );
  return server;
}
