#!/usr/bin/env node
import { render } from 'ink';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import type { FetchStats, InboxEvent } from './core/event.js';
import { connect, type McpConnection } from './mcp/connect.js';
import { fetchGitlab } from './sources/gitlab.js';
import { App } from './ui/App.js';

const { values } = parseArgs({
  options: {
    config: { type: 'string', short: 'c' },
    once: { type: 'boolean', default: false },
    interval: { type: 'string' },
  },
});

const config = await loadConfig(values.config);
if (values.interval) config.pollSeconds = Number(values.interval);

const connections: McpConnection[] = [];
const gitlab = config.sources.gitlab ? await connect('gitlab', config.sources.gitlab) : undefined;
if (gitlab) connections.push(gitlab);

async function fetchAll(): Promise<{ events: InboxEvent[]; stats: FetchStats[] }> {
  const results = await Promise.all([gitlab ? fetchGitlab(gitlab) : undefined]);
  const done = results.filter((r) => r !== undefined);
  return { events: done.flatMap((r) => r.events), stats: done.map((r) => r.stats) };
}

const closeAll = () => Promise.allSettled(connections.map((c) => c.close()));

if (values.once || !process.stdout.isTTY) {
  // Non-interactive: one poll, JSON lines on stdout. Useful for scripts, CI and evals.
  const { events, stats } = await fetchAll();
  for (const e of events) console.log(JSON.stringify(e));
  console.error(JSON.stringify({ synthetic: config.synthetic, stats }));
  await closeAll();
} else {
  // DEV_INBOX_NOW pins the clock for the UI too, so ages match the synthetic data.
  const fixedNow = process.env.DEV_INBOX_NOW ? new Date(process.env.DEV_INBOX_NOW) : undefined;
  const now = fixedNow ? () => fixedNow : undefined;
  const app = render(<App synthetic={config.synthetic} pollSeconds={config.pollSeconds} fetchAll={fetchAll} now={now} />);
  await app.waitUntilExit();
  await closeAll();
}
