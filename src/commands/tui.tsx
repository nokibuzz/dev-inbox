import { render } from 'ink';
import { spawn } from 'node:child_process';
import { runAutomations } from '../automations.js';
import { decideAlerts, meetingAlerts, sendAlerts } from '../alerts.js';
import { alertsOf, triageOptionsOf, type AppConfig } from '../config.js';
import { triage } from '../core/triage.js';
import { refreshLocal } from '../local/refresh.js';
import { isLive, sessionItems } from '../local/sessions.js';
import { TaskList, taskItems } from '../local/tasks.js';
import { connectSources, pollAll } from '../sources/runner.js';
import { toSnapshot } from '../store/snapshot.js';
import { recordView } from '../core/activity.js';
import { allCards, healthRunner } from '../health/run.js';
import { featureOn } from '../features.js';
import { anthropicLlm, DEFAULT_MODELS, explainCard, type AiConfig } from '../ai/claude.js';
import type { Card } from '../core/triage.js';

let llmOnce: ReturnType<typeof anthropicLlm> | undefined;
/** One line for the notice: the model's explanation, labeled, or why there is none. */
async function explainText(card: Card, now: Date, cfg?: AiConfig): Promise<string> {
  llmOnce ??= anthropicLlm(cfg).catch((err: unknown) => {
    llmOnce = undefined; // try again next time (e.g. after `ant auth login`)
    throw err;
  });
  const r = await explainCard(await llmOnce, card, now, cfg);
  if (!r.value) return 'Claude gave no usable answer (refused or cut off). The rule and reason stand.';
  return `AI (${cfg?.models?.explain ?? DEFAULT_MODELS.explain}, check it): ${r.value.explanation} Next: ${r.value.next_step}`;
}
import { daemonAlive } from './daemon.js';
import { App } from '../ui/App.js';
import { copyText, runCustomAction } from '../actions.js';
import { resolveKeys } from '../ui/keys.js';
import { resolveTheme } from '../ui/theme.js';
import { openLocal, openState } from './common.js';
import { jumpToSession } from './jump.js';

function openUrl(url: string) {
  if (!/^https?:\/\//.test(url)) return;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

export async function tuiCommand(config: AppConfig, opts: { once: boolean; now: () => Date; guide?: 'auto' | 'always' | 'never' }): Promise<void> {
  const { now } = opts;
  const triageOptions = triageOptionsOf(config);
  const alerts = alertsOf(config);
  // Connect in the background: the inbox (and local agents) show at once, even when a source is slow
  // (the first `npx` download of a stdio server, a VPN that is still coming up).
  const connecting = connectSources(config.sources);
  const poll = async () => pollAll((await connecting).sources, now());
  const closeAll = async () => Promise.allSettled((await connecting).sources.map((s) => s.conn.close()));
  const local = await openLocal();

  if (opts.once || !process.stdout.isTTY) {
    // Non-interactive: one poll, the triaged view as JSON. Stateless on purpose: the same input gives
    // the same view, which evals need. Live local sessions are included; done and snooze are not applied.
    const result = await poll();
    await refreshLocal(local, now(), config.features);
    const sessions = local.sessions().filter((s) => isLive(s, now()));
    const view = triage([...result.items, ...sessionItems(sessions), ...taskItems(new TaskList(local).all())], now(), undefined, triageOptions);
    const card = (c: (typeof view.buckets.now)[number]) => ({
      reason: c.verdict.reason,
      rule: c.verdict.ruleId,
      kind: c.lead.kind,
      title: c.title,
      ref: c.lead.ref,
      url: c.lead.url,
      items: c.items.map((i) => i.item.id),
    });
    console.log(
      JSON.stringify(
        {
          synthetic: config.synthetic,
          at: now().toISOString(),
          counts: view.counts,
          now: view.buckets.now.map(card),
          today: view.buckets.today.map(card),
          digest: view.buckets.digest.map(card),
          meetings: view.meetings.map((m) => ({ start: m.item.meeting!.start, title: m.item.title, reason: m.verdict.reason, related: m.related.map((c) => c.lead.ref) })),
          stats: result.stats,
        },
        null,
        2,
      ),
    );
    local.close();
    await closeAll();
    return;
  }

  const state = await openState(config);
  state.prune(now());
  local.pruneSessions(now());
  // Post-deploy health: the inbox runs the checks while no daemon does (the daemon keeps them going
  // when the inbox is closed). Verdicts are shared through the state store either way.
  const health = healthRunner(config, state);
  const pollAndRecord = async () => {
    const result = await poll();
    state.recordPoll(now(), result.stats);
    if (health && !daemonAlive(local, now())) {
      const step = health.step(allCards(triage(result.items, now(), undefined, triageOptions)), now(), (list) => sendAlerts(list, alerts, local, now()));
      // A slow server must not hold the inbox: the verdict then shows on the next poll.
      await Promise.race([step.catch(() => []), new Promise((r) => setTimeout(r, 8000))]);
    }
    return health ? { ...result, items: [...result.items, ...health.items()] } : result;
  };
  let lastSaved = '';
  // The guide opens by itself only the first time; /guide or `dev-inbox guide` opens it again.
  const guideMode = opts.guide ?? 'auto';
  const showGuide = guideMode === 'always' || (guideMode === 'auto' && !local.flag('guide-seen'));
  let requested: 'wizard' | undefined;
  const { theme, error: themeError } = resolveTheme(config.theme);
  const { keys, errors: keyErrors } = resolveKeys(config.keys);
  const configNotes = [themeError, ...keyErrors].filter(Boolean) as string[];
  // Agent status without hooks, and the git changes of agents that stopped, in the background.
  void refreshLocal(local, now(), config.features);
  const discoverTimer = setInterval(() => void refreshLocal(local, now(), config.features), 5000);
  const app = render(
    <App
      synthetic={config.synthetic}
      pollSeconds={config.pollSeconds}
      poll={pollAndRecord}
      now={now}
      triageOptions={triageOptions}
      openUrl={openUrl}
      store={state}
      local={() => ({ sessions: local.sessions(), focus: local.focus(), tasks: taskItems(new TaskList(local).all()) })}
      setFocus={(f) => local.setFocus(f)}
      focusMinutes={config.focusMinutes}
      sourceNotice={
        [
          ...(config.disabled ?? []).filter((d) => !d.reason.includes('disabled')).map((d) => `${d.id} off: ${d.reason}`),
          ...configNotes,
        ].join(' · ') || undefined
      }
      theme={theme}
      keys={keys}
      customActions={config.actions}
      runAction={(a, card) => runCustomAction(a, card)}
      copy={(text) => copyText(text)}
      jumpTo={jumpToSession}
      showGuide={showGuide}
      onGuideDone={() => local.setFlag('guide-seen', true)}
      onCommand={(name) => {
        requested = name;
        app.unmount();
      }}
      onNewCards={(cards) => {
        // Same alerts and claims as `dev-inbox daemon`: with both running, each alert goes out once.
        void sendAlerts(decideAlerts(cards, alerts), alerts, local, now());
        if (config.automations?.length) runAutomations(config.automations, cards, undefined, (key) => local.claimOnce(key, now()));
      }}
      onView={(view, at, stats) => {
        // Meeting reminders, claimed once like card alerts (the daemon sends the same ones when it runs).
        const reminders = meetingAlerts(view, alerts);
        if (reminders.length) void sendAlerts(reminders, alerts, local, now());
        const snapshot = toSnapshot(view, at, config.synthetic, [...stats.flatMap((s) => s.errors.map((e) => `${s.source}: ${e}`))]);
        // The view refreshes every few seconds; write only when something a reader would see changed.
        const key = JSON.stringify({ ...snapshot, at: undefined });
        if (key !== lastSaved) {
          state.saveSnapshot(snapshot);
          lastSaved = key;
          recordView(state, view);
        }
      }}
      record={(a) => state.record(a)}
      activity={(from, to) => [...state.activity(from, to), ...local.activity(from, to)]}
      explain={featureOn('ai', config.features) ? (card) => explainText(card, now(), config.ai) : undefined}
    />,
    // Full screen like htop or vim: a resize redraws one frame instead of stacking old frames above it.
    { alternateScreen: true },
  );
  await app.waitUntilExit();
  clearInterval(discoverTimer);
  await health?.close();
  state.close();
  local.close();
  await closeAll();
  if (requested === 'wizard') {
    // The wizard needs the plain terminal: leave the TUI, run it, then come back with the new config.
    const { initCommand } = await import('./init.js');
    await initCommand([]);
    const { loadConfig } = await import('../config.js');
    console.log('\nOpening the inbox…');
    await tuiCommand(await loadConfig(), { ...opts, guide: 'never' });
  }
}
