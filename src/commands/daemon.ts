import { decideAlerts, freshCards, meetingAlerts, sendAlerts, type Alert } from '../alerts.js';
import { runAutomations } from '../automations.js';
import { alertsOf, type AppConfig } from '../config.js';
import type { SqliteStore } from '../store/sqlite.js';
import { toSnapshot } from '../store/snapshot.js';
import { recordView } from '../core/activity.js';
import type { Visible } from '../store/state.js';
import { openLocal, openState } from './common.js';
import { watch, type Tick } from './watch.js';
import { healthItems, loadChecks } from '../health/monitor.js';

/**
 * `dev-inbox daemon`: the inbox without a window. It polls like the TUI, saves the snapshot (so the status
 * line stays fresh), sends desktop alerts and runs automations. Started by launchd or systemd
 * (`dev-inbox setup service`), or by hand. One daemon per DEV_INBOX_HOME: a second one exits.
 */

export interface DaemonLock {
  pid: number;
  at: string;
}

const LOCK_KEY = 'daemon';
const STALE_LOCK_MS = 3 * 60_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes the daemon lock unless a live daemon holds it. Pure apart from the store. With a SQLite store
 * the read and the write run in one transaction, so two daemons starting at once cannot both win.
 */
export function takeLock(
  store: Pick<SqliteStore, 'get' | 'put'> & { transaction?: <T>(fn: () => T) => T },
  pid: number,
  now: Date,
  alive: (pid: number) => boolean = pidAlive,
): DaemonLock | undefined {
  const run = store.transaction ? <T,>(fn: () => T) => store.transaction!(fn) : <T,>(fn: () => T) => fn();
  return run(() => {
    const held = store.get<DaemonLock>(LOCK_KEY);
    if (held && held.pid !== pid && alive(held.pid) && now.getTime() - new Date(held.at).getTime() < STALE_LOCK_MS) return held;
    store.put(LOCK_KEY, { pid, at: now.toISOString() });
    return undefined;
  });
}

/** True while a daemon holds a fresh lock: then the inbox and `poll` leave health checks to it. */
export function daemonAlive(store: Pick<SqliteStore, 'get'>, now: Date, alive: (pid: number) => boolean = pidAlive): boolean {
  const held = store.get<DaemonLock>(LOCK_KEY);
  return !!held && held.pid !== process.pid && alive(held.pid) && now.getTime() - new Date(held.at).getTime() < STALE_LOCK_MS;
}

export function releaseLock(store: Pick<SqliteStore, 'get' | 'put'>, pid: number): void {
  if (store.get<DaemonLock>(LOCK_KEY)?.pid === pid) store.put(LOCK_KEY, undefined);
}

/** What one tick of the daemon does with a new view. Exported for tests. */
export interface DaemonStep {
  alerts: Alert[];
  sent: Alert[];
  errors: string[];
}

export type TickHandler = (
  tick: Tick,
  ctx: { local: SqliteStore; state: SqliteStore; config: AppConfig; send: (alerts: Alert[]) => Promise<DaemonStep>; log: (m: string) => void },
) => Promise<void>;

export async function daemonCommand(config: AppConfig, args: string[], now: () => Date, extra: TickHandler[] = []): Promise<number> {
  const quiet = args.includes('--quiet');
  const log = (m: string) => {
    if (!quiet) console.log(`${now().toISOString()} ${m}`);
  };
  const local = await openLocal();
  const held = takeLock(local, process.pid, now());
  if (held) {
    console.error(`Another Dev Inbox daemon is running (pid ${held.pid}). Nothing to do.`);
    local.close();
    return 1;
  }
  const state = await openState(config);
  const alerts = alertsOf(config);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const send = async (list: Alert[]): Promise<DaemonStep> => {
    const r = await sendAlerts(list, alerts, local, now());
    for (const a of r.sent) log(`alert${alerts.synthetic ? ' [SYNTHETIC]' : ''}: ${a.title} · ${a.body}`);
    for (const e of r.errors) log(`alert error: ${e}`);
    return { alerts: list, ...r };
  };

  log(
    `daemon started (pid ${process.pid}) · ${config.synthetic ? 'SYNTHETIC sources' : `${config.sources.length} sources`} · alerts: ${alerts.desktop !== false ? 'desktop' : 'off'}`,
  );
  let prev: Visible | undefined;
  let lastSaved = '';
  // Heartbeat on its own clock: a long tick (slow servers, health probes) must not let the lock go stale.
  const heartbeat = setInterval(() => {
    const other = takeLock(local, process.pid, now());
    if (other) {
      log(`another daemon took over (pid ${other.pid}): stopping`);
      stop();
    }
  }, 30_000);
  heartbeat.unref();
  try {
    const extraItems = () => healthItems(loadChecks(state));
    for await (const tick of watch(config, { now, withSources: true, signal: controller.signal, extraItems })) {
      if (tick.view) {
        const fresh = freshCards(prev, tick.view);
        if (prev && fresh.length) {
          await send(decideAlerts(fresh, alerts));
          if (config.automations?.length) runAutomations(config.automations, fresh, undefined, (key) => local.claimOnce(key, tick.at));
        }
        prev = tick.view;
        const reminders = meetingAlerts(tick.view, alerts);
        if (reminders.length) await send(reminders);
        if (tick.polled) {
          const errors = (tick.stats ?? []).flatMap((s) => s.errors.map((e) => `${s.source}: ${e}`));
          const snapshot = toSnapshot(tick.view, tick.at, config.synthetic, errors);
          const key = JSON.stringify({ ...snapshot, at: undefined });
          if (key !== lastSaved) {
            state.saveSnapshot(snapshot);
            lastSaved = key;
          }
          state.recordPoll(tick.at, tick.stats ?? []);
          recordView(state, tick.view);
        }
      }
      for (const handler of extra) {
        try {
          await handler(tick, { local, state, config, send, log });
        } catch (err) {
          log(`error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  } finally {
    clearInterval(heartbeat);
    releaseLock(local, process.pid);
    local.close();
    state.close();
    log('daemon stopped');
  }
  return 0;
}
