import { render } from 'ink';
import { spawn } from 'node:child_process';
import { runAutomations } from '../automations.js';
import { triageOptionsOf, type AppConfig } from '../config.js';
import { triage } from '../core/triage.js';
import { refreshLocal } from '../local/refresh.js';
import { isLive, sessionItems } from '../local/sessions.js';
import { desktopNotify } from '../notify.js';
import { connectSources, pollAll } from '../sources/runner.js';
import { toSnapshot } from '../store/snapshot.js';
import { fingerprint } from '../store/state.js';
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
    const view = triage([...result.items, ...sessionItems(sessions)], now(), undefined, triageOptions);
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
  const pollAndRecord = async () => {
    const result = await poll();
    state.recordPoll(now(), result.stats);
    return result;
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
      local={() => ({ sessions: local.sessions(), focus: local.focus() })}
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
        if (config.notifications !== false) {
          for (const { card } of cards.filter((c) => c.bucket === 'now').slice(0, 3))
            if (local.claimOnce(`notify:${card.id}:${fingerprint(card)}`, now())) desktopNotify(`Dev Inbox: ${card.verdict.reason}`, card.title);
        }
        if (config.automations?.length) runAutomations(config.automations, cards);
      }}
      onView={(view, at, stats) => {
        const snapshot = toSnapshot(view, at, config.synthetic, [...stats.flatMap((s) => s.errors.map((e) => `${s.source}: ${e}`))]);
        // The view refreshes every few seconds; write only when something a reader would see changed.
        const key = JSON.stringify({ ...snapshot, at: undefined });
        if (key !== lastSaved) {
          state.saveSnapshot(snapshot);
          lastSaved = key;
        }
      }}
    />,
  );
  await app.waitUntilExit();
  clearInterval(discoverTimer);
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
