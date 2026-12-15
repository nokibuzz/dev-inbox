import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { healthStory, lokiLinesBetween, promValue } from './healthData.js';

/**
 * A SYNTHETIC Grafana MCP server with the read tools and result shapes of grafana/mcp-grafana:
 * list_datasources, query_prometheus, query_loki_logs. Data from healthData.ts.
 */
export function createSyntheticGrafanaServer({ now }: { now: Date }): McpServer {
  const story = healthStory(now);
  const server = new McpServer({ name: 'synthetic-grafana', version: '0.0.1' });
  const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const time = (v: string | undefined, fallback: number) => {
    if (!v || v === 'now') return fallback;
    const rel = /^now-(\d+)([mhd])$/.exec(v);
    if (rel) return now.getTime() - Number(rel[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2] as 'm' | 'h' | 'd'];
    return Date.parse(v);
  };

  server.registerTool(
    'list_datasources',
    { description: 'List Grafana datasources.', inputSchema: { type: z.string().optional() }, annotations: readOnly },
    async ({ type }) =>
      json({
        datasources: [
          { id: 1, uid: 'prom-main', name: 'Prometheus', type: 'prometheus', isDefault: true },
          { id: 2, uid: 'loki-main', name: 'Loki', type: 'loki', isDefault: false },
        ].filter((d) => !type || d.type === type),
      }),
  );

  server.registerTool(
    'query_prometheus',
    {
      description: 'Query Prometheus using a PromQL expression.',
      inputSchema: {
        datasourceUid: z.string(),
        expr: z.string(),
        queryType: z.enum(['range', 'instant']).optional(),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        stepSeconds: z.number().optional(),
      },
      annotations: readOnly,
    },
    async ({ expr, queryType, startTime, endTime, stepSeconds }) => {
      const end = time(endTime, now.getTime());
      if (queryType === 'instant') return json({ data: [{ metric: {}, value: [end / 1000, String(promValue(story, expr, end))] }] });
      const start = time(startTime, end - 3_600_000);
      const step = (stepSeconds ?? 60) * 1000;
      const values: Array<[number, string]> = [];
      for (let t = start; t <= end; t += step) values.push([t / 1000, String(promValue(story, expr, t))]);
      return json({ data: [{ metric: {}, values }] });
    },
  );

  server.registerTool(
    'query_loki_logs',
    {
      description: 'Query and retrieve log entries from a Loki datasource using LogQL.',
      inputSchema: {
        datasourceUid: z.string(),
        logql: z.string(),
        startRfc3339: z.string().optional(),
        endRfc3339: z.string().optional(),
        limit: z.number().optional(),
        direction: z.enum(['forward', 'backward']).optional(),
      },
      annotations: readOnly,
    },
    async ({ logql, startRfc3339, endRfc3339, limit }) => {
      const end = time(endRfc3339, now.getTime());
      const start = time(startRfc3339, end - 3_600_000);
      return json({ data: lokiLinesBetween(story, logql, start, end, Math.min(limit ?? 10, 100)), metadata: {} });
    },
  );
  return server;
}
