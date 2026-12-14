import type { Activity } from '../core/activity.js';
import type { Card, Triage } from '../core/triage.js';
import { healthOf, triageOptionsOf, type AppConfig } from '../config.js';
import type { Alert } from '../alerts.js';
import { anthropicLlm, DEFAULT_MODELS, healthHypothesis, type Llm } from '../ai/claude.js';
import { featureOn } from '../features.js';
import { HealthMonitor, healthAlert, healthItems, loadChecks, type Connector, type Fetcher, type HealthCheck, type HealthStore } from './monitor.js';

/** All cards of a view, hidden ones included: a deploy marked done still gets its health check. */
export function allCards(view: Pick<Triage, 'buckets'> & { hidden?: Array<{ card: Card }> }): Card[] {
  return [...view.buckets.now, ...view.buckets.today, ...view.buckets.digest, ...(view.hidden ?? []).map((h) => h.card)];
}

export interface HealthRunner {
  /** Checks as inbox items (they join their deploy card). */
  items(): ReturnType<typeof healthItems>;
  /** One step; alerts and activity for the checks that finished. Never runs twice at once. */
  step(cards: Card[], now: Date, send: (alerts: Alert[]) => Promise<unknown>): Promise<HealthCheck[]>;
  close(): Promise<void>;
}

/**
 * The health checks of one config, for the daemon, the inbox and `poll`. Only one of them should step
 * at a time: the inbox and `poll` step only while no daemon runs (see daemonAlive). State is shared
 * through the state store, so whichever steps, every view shows the same verdicts.
 */
export function healthRunner(
  config: AppConfig,
  store: HealthStore & { record(a: Activity): void },
  deps: { connect?: Connector; fetch?: Fetcher; llm?: () => Promise<Llm> } = {},
): HealthRunner | undefined {
  const cfg = healthOf(config);
  if (!cfg) return undefined;
  const monitor = new HealthMonitor(cfg, store, { ...deps, hasArgo: triageOptionsOf(config).deployTracking });
  let running: Promise<HealthCheck[]> | undefined;
  return {
    items: () => healthItems(loadChecks(store)),
    step(cards, now, send) {
      running ??= (async () => {
        try {
          const finished = await monitor.step(cards, now);
          const update = (c: HealthCheck) => store.put('health:checks', loadChecks(store).map((x) => (x.id === c.id ? c : x)));
          // Every finished check without an alert gets one, also those a stopped process left behind
          // (an alert that throws, e.g. a closed database, is tried again on the next step).
          const unsent = loadChecks(store).filter((c) => c.state !== 'watching' && !c.alertedAt && now.getTime() - Date.parse(c.finishedAt ?? c.deployedAt) < 6 * 3_600_000);
          for (const c of unsent) {
            await send([healthAlert(c)]);
            c.alertedAt = now.toISOString();
            update(c);
            store.record({
              key: `health:${c.id}`,
              at: c.finishedAt ?? now.toISOString(),
              kind: c.state === 'problem' ? 'deploy-problem' : 'health',
              title: `${c.state === 'ok' ? 'Healthy after deploy' : c.state === 'problem' ? 'Problem after deploy' : 'Could not check after deploy'}: ${c.target}`,
              detail: c.headline ?? c.summary,
              ref: c.ref,
              url: c.url,
            });
          }
          // Feature "ai": a labeled hypothesis for problems, after the alert (an urgent alert never waits
          // on optional text). It shows on the HEALTH card and in `dev-inbox health`.
          const llm = featureOn('ai', config.features) ? (deps.llm ?? (() => anthropicLlm(config.ai))) : undefined;
          for (const c of finished.filter((x) => x.state === 'problem' && llm)) {
            try {
              const r = await Promise.race([healthHypothesis(await llm!(), c, config.ai), new Promise<undefined>((ok) => setTimeout(() => ok(undefined), 90_000))]);
              if (r?.value) {
                const stored = loadChecks(store).find((x) => x.id === c.id) ?? c;
                update({ ...stored, ai: { hypothesis: r.value.hypothesis, firstCheck: r.value.first_check, confidence: r.value.confidence, model: config.ai?.models?.health ?? DEFAULT_MODELS.health } });
              }
            } catch {
              // No credentials or the API is down: the tier-0 verdict and advice stand on their own.
            }
          }
          return finished;
        } finally {
          running = undefined;
        }
      })();
      return running;
    },
    close: () => monitor.close(),
  };
}
