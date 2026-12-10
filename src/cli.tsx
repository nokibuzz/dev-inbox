#!/usr/bin/env node
import { render } from 'ink';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { loadConfig, statePath } from './config.js';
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

const triageOptions = { ...config.rules, people: config.people };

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
  // Stateless on purpose: the same input gives the same view, which evals need. Done and snooze are TUI-only.
  const view = triage(result.items, now(), undefined, triageOptions);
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
  // node:sqlite is still flagged experimental in Node 22; keep its one-time warning out of the TUI.
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning instanceof Error ? warning.message : warning).includes('SQLite')) return;
    (emitWarning as (...a: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
  const { SqliteStore } = await import('./store/sqlite.js');
  const store = new SqliteStore(statePath(config));
  store.prune(now());
  const pollAndRecord = async () => {
    const result = await poll();
    store.recordPoll(now(), result.stats);
    return result;
  };
  const app = render(
    <App
      synthetic={config.synthetic}
      pollSeconds={config.pollSeconds}
      poll={pollAndRecord}
      now={now}
      triageOptions={triageOptions}
      openUrl={openUrl}
      store={store}
    />,
  );
  await app.waitUntilExit();
  store.close();
  await closeAll();
}
