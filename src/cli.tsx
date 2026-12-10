#!/usr/bin/env node
import { render } from 'ink';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { triage } from './core/triage.js';
import { connectSources, pollAll } from './sources/runner.js';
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

// DEV_INBOX_NOW pins the clock for rules and UI too, so ages match the synthetic data.
const fixedNow = process.env.DEV_INBOX_NOW ? new Date(process.env.DEV_INBOX_NOW) : undefined;
const now = () => fixedNow ?? new Date();

const { sources, errors } = await connectSources(config.sources);
for (const e of errors) console.error(`dev-inbox: could not connect ${e}`);
const poll = () => pollAll(sources, now());
const closeAll = () => Promise.allSettled(sources.map((s) => s.conn.close()));

function openUrl(url: string) {
  if (!/^https?:\/\//.test(url)) return;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true }).unref();
}

if (values.once || !process.stdout.isTTY) {
  // Non-interactive: one poll, the triaged view as JSON. For scripts, CI and evals.
  const result = await poll();
  const view = triage(result.items, now(), undefined, config.rules);
  const card = (c: (typeof view.buckets.now)[number]) => ({
    reason: c.verdict.reason,
    rule: c.verdict.ruleId,
    kind: c.lead.kind,
    title: c.title,
    ref: c.lead.ref,
    url: c.lead.url,
    items: c.items.map((i) => i.item.id),
  });
  const out = {
    synthetic: config.synthetic,
    at: now().toISOString(),
    counts: view.counts,
    now: view.buckets.now.map(card),
    today: view.buckets.today.map(card),
    digest: view.buckets.digest.map(card),
    meetings: view.meetings.map((m) => ({ start: m.item.meeting!.start, title: m.item.title, reason: m.verdict.reason, related: m.related.map((c) => c.lead.ref) })),
    stats: result.stats,
  };
  console.log(JSON.stringify(out, null, 2));
  await closeAll();
} else {
  const app = render(
    <App synthetic={config.synthetic} pollSeconds={config.pollSeconds} poll={poll} now={now} ruleOptions={config.rules} openUrl={openUrl} />,
  );
  await app.waitUntilExit();
  await closeAll();
}
