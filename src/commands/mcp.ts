import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { basename } from 'node:path';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { focusActive } from '../core/focus.js';
import { refreshLocal } from '../local/refresh.js';
import { maskSecrets } from '../mask.js';
import { isLive, type SessionRow } from '../local/sessions.js';
import type { SqliteStore } from '../store/sqlite.js';
import type { Snapshot, SnapshotCard } from '../store/snapshot.js';
import { minutesAgo } from './common.js';
import { refreshSnapshot } from './poll.js';

/**
 * Dev Inbox as an MCP server, so a coding agent can ask "what needs me?" and report its own status.
 * Reads the saved snapshot (no network) unless `refresh` is asked for. Answers are short summaries
 * with references, never raw source data. The only write is `report_status`, to the local file.
 */
const LOCAL_KINDS = new Set(['agent', 'job']);
const toolName = (t: string) => ({ 'claude-code': 'Claude Code', codex: 'Codex' })[t] ?? t;

export function renderInbox(input: {
  snapshot?: Snapshot;
  sessions: SessionRow[];
  now: Date;
  buckets: Array<'now' | 'today' | 'digest'>;
  limit: number;
  focus?: { until: string };
}): string {
  const { snapshot, now } = input;
  const lines: string[] = [];
  if (!snapshot) {
    lines.push('Dev Inbox has no snapshot yet. Run `dev-inbox` or `dev-inbox poll`, or call get_inbox with refresh: true.');
  } else {
    const age = minutesAgo(snapshot.at, now);
    lines.push(
      `Dev Inbox${snapshot.synthetic ? ' (SYNTHETIC DATA)' : ''} · snapshot ${age} min old${age > 15 ? ' (stale)' : ''} · ` +
        `${snapshot.counts.now} now, ${snapshot.counts.today} today, ${snapshot.counts.digest} digest, ${snapshot.counts.hidden} hidden by the user`,
    );
    if (focusActive(input.focus ? { startedAt: '', until: input.focus.until } : undefined, now)) {
      lines.push(`The user is in focus mode until ${input.focus!.until}. Interrupt only for "now" items.`);
    }
    const remote = snapshot.cards.filter((c) => !LOCAL_KINDS.has(c.kind));
    for (const bucket of input.buckets) {
      const cards = remote.filter((c) => c.bucket === bucket);
      if (cards.length === 0) continue;
      lines.push('', `${bucket === 'now' ? 'NEEDS YOU NOW' : bucket.toUpperCase()} (${cards.length})`);
      for (const c of cards.slice(0, input.limit)) lines.push(cardLine(c));
      if (cards.length > input.limit) lines.push(`- … ${cards.length - input.limit} more`);
    }
    const next = snapshot.meetings.find((m) => new Date(m.start) > now);
    if (next) lines.push('', `Next meeting: ${next.start} ${next.title}${next.related.length ? ` (related: ${next.related.join(', ')})` : ''}`);
    if (snapshot.errors.length) lines.push('', `Source errors at snapshot time: ${snapshot.errors.join('; ')}`);
  }
  const live = input.sessions.filter((s) => isLive(s, now) && s.state !== 'working');
  if (live.length) {
    lines.push('', 'LOCAL AGENTS AND JOBS');
    for (const s of live.slice(0, input.limit)) {
      const what = s.kind === 'job' ? `\`${maskSecrets(s.command)}\`` : `${toolName(s.tool)} in ${s.cwd ? basename(s.cwd) : '?'}`;
      lines.push(`- ${what}: ${s.state}${s.waitingFor ? ` (${s.waitingFor})` : ''}${s.exitCode !== undefined ? `, exit ${s.exitCode}` : ''}, ${minutesAgo(s.since, now)} min`);
    }
  }
  return lines.join('\n');
}

const cardLine = (c: SnapshotCard) => `- ${c.reason}: ${c.title}${c.ref ? ` [${c.ref}]` : ''}${c.url ? ` ${c.url}` : ''} (id ${c.id})`;

export async function mcpCommand(config: AppConfig, local: SqliteStore, state: SqliteStore): Promise<void> {
  await createInboxServer(config, local, state).connect(new StdioServerTransport());
}

export function createInboxServer(config: AppConfig, local: SqliteStore, state: SqliteStore, cwd = process.cwd()): McpServer {
  const clock = () => (process.env.DEV_INBOX_NOW ? new Date(process.env.DEV_INBOX_NOW) : new Date());
  const server = new McpServer(
    { name: 'dev-inbox', version: '0.0.3' },
    {
      instructions:
        "Dev Inbox ranks the user's GitLab, Jira, Argo CD and calendar notifications and tracks local agents. " +
        'Call get_inbox once at the start of a session to see what needs the user; it reads a saved snapshot and costs no network calls. ' +
        'Use report_status to tell the user when you are waiting for them or done.',
    },
  );
  const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

  server.registerTool(
    'get_inbox',
    {
      description:
        'What needs the user now and today, with a one-line reason per item, plus local agents waiting for them. ' +
        'Reads the last snapshot. refresh: true polls every source first (about 16 tool calls, a few seconds).',
      inputSchema: {
        bucket: z.enum(['now', 'today', 'digest', 'all']).optional().describe('Default: now and today'),
        limit: z.number().int().min(1).max(50).optional().describe('Items per section, default 10'),
        refresh: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ bucket, limit, refresh }) => {
      const now = clock();
      if (refresh) await refreshSnapshot(config, now);
      const buckets = bucket === 'all' ? (['now', 'today', 'digest'] as const) : bucket ? ([bucket] as const) : (['now', 'today'] as const);
      await refreshLocal(local, now, config.features);
      return text(renderInbox({ snapshot: state.snapshot(), sessions: local.sessions(), now, buckets: [...buckets], limit: limit ?? 10, focus: local.focus() }));
    },
  );

  server.registerTool(
    'get_card',
    {
      description: 'Details of one inbox card by id (from get_inbox): reason, rule, links and the items it groups.',
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const card = state.snapshot()?.cards.find((c) => c.id === id);
      if (!card) return { isError: true, ...text(`No card ${id} in the current snapshot.`) };
      return text([cardLine(card), `bucket: ${card.bucket} · rule: ${card.rule} · kind: ${card.kind}`, ...card.linked.map((l) => `linked: ${l}`)].join('\n'));
    },
  );

  server.registerTool(
    'report_status',
    {
      description:
        "Report your own status to the user's inbox: working, waiting (for the user's input or permission) or done. " +
        'Use waiting when you cannot continue without the user, and done when you finish a task.',
      inputSchema: {
        state: z.enum(['working', 'waiting', 'done']),
        summary: z.string().max(200).optional().describe('One short sentence for the user'),
        waiting_for: z.enum(['input', 'permission']).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ state: s, summary, waiting_for }) => {
      const client = server.server.getClientVersion()?.name ?? 'agent';
      // Hooks or discovery already track this agent in this directory: a second card would be noise.
      const tracked = local
        .sessions()
        .find((x) => x.kind === 'agent' && !x.id.startsWith('mcp:') && x.cwd === cwd && clock().getTime() - new Date(x.updatedAt).getTime() < 10 * 60_000);
      if (tracked) return text(`Status noted. Dev Inbox already tracks this session through ${tracked.tool} hooks; nothing to add.`);
      local.upsertSession(
        { id: `mcp:${client}:${cwd}`, kind: 'agent', tool: client, cwd, title: basename(cwd), state: s, waitingFor: waiting_for, detail: summary },
        clock(),
      );
      return text(`Status recorded: ${s}.`);
    },
  );

  return server;
}
