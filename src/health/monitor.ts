import { shaKey, type InboxItem } from '../core/item.js';
import type { Card } from '../core/triage.js';
import { connect, type McpConnection, type ServerConfig } from '../mcp/connect.js';
import { maskSecrets } from '../mask.js';
import { groupSignatures, judge, readLoki, readProm, readSentry, readVictoriaCount, readVictoriaLogs, type Finding, type Metrics, type Thresholds, type Units } from './probes.js';

/**
 * Post-deploy health (wave 5): after my change is deployed, Dev Inbox watches the service for a while
 * and tells me "all good, compared with before" or "problem, look here first". Read-only: it queries
 * Grafana (Prometheus, Loki) and Sentry through their MCP servers, and an HTTP health endpoint.
 */
export interface HealthConfig {
  /** MCP servers the probes use, by name: { "grafana": {...}, "sentry": {...} }. Secrets as ${ENV}. */
  servers?: Record<string, ServerConfig>;
  /** Minutes after the deploy to watch. Default 15. */
  windowMinutes?: number;
  /** Minutes before the deploy to compare with. Default 60. */
  baselineMinutes?: number;
  /** Minutes between two looks. Default 3. */
  sampleMinutes?: number;
  /** A deploy first seen later than this after it happened is not checked (no stale verdicts). Default 30. */
  startWithinMinutes?: number;
  /** What counts as "deployed": an Argo CD sync (default with an Argo CD source), or the pipeline passing. */
  trigger?: 'argocd' | 'pipeline';
  services: HealthService[];
}

export interface HealthService {
  /** Shown in alerts, e.g. "payments-api". */
  name: string;
  /** Matched against the Argo CD app name and the GitLab project path (substring, case-insensitive). */
  match: string;
  prometheus?: { server?: string; datasourceUid: string; errorRate?: string; latency?: string; units?: Units };
  /** `query` is full LogQL with the error filter, e.g. {app="payments-api"} |~ "(?i)error|exception". */
  loki?: { server?: string; datasourceUid: string; query: string; limit?: number };
  sentry?: { server?: string; organizationSlug: string; projectSlug: string };
  /**
   * VictoriaLogs (REST): `query` is LogsQL that selects this service's error lines, e.g.
   * service_name:="payments-api" level:="error". The time window is added by Dev Inbox.
   */
  victorialogs?: { server?: string; query: string; limit?: number };
  http?: { url: string; expect?: number };
  thresholds?: Thresholds;
}

export type CheckState = 'watching' | 'ok' | 'problem' | 'unknown';

export interface HealthCheck {
  id: string;
  service: string;
  /** Where it runs: the Argo CD app, or the project when the pipeline deploys. */
  target: string;
  sha: string;
  title: string;
  ref?: string;
  url?: string;
  deployedAt: string;
  state: CheckState;
  samples: number;
  /** Consecutive looks that saw a problem: two in a row end the check early. */
  strikes: number;
  lastSampleAt?: string;
  finishedAt?: string;
  /** When the alert for the finished check went out. Unset: the next step sends it (a process may stop first). */
  alertedAt?: string;
  baseline?: Metrics;
  findings: Finding[];
  summary: string;
  headline?: string;
  recommendation?: string;
  errors: string[];
  changedFiles?: number;
  ai?: { hypothesis: string; firstCheck: string; confidence: string; model: string };
}

export interface HealthStore {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
}

const KEY = 'health:checks';
const MIN = 60_000;

export type Connector = (name: string, server: ServerConfig) => Promise<Pick<McpConnection, 'callJson' | 'close'>>;
export type Fetcher = (url: string, init: RequestInit) => Promise<{ status: number }>;

export function loadChecks(store: HealthStore): HealthCheck[] {
  return store.get<HealthCheck[]>(KEY) ?? [];
}

/** The service a deploy belongs to, by Argo CD app name or project path. */
export function serviceFor(cfg: HealthConfig, names: Array<string | undefined>): HealthService | undefined {
  const hay = names.filter(Boolean).map((n) => n!.toLowerCase());
  return cfg.services.find((s) => hay.some((h) => h.includes(s.match.toLowerCase())));
}

/** New deploys of my changes in this view that a check should follow. */
export function detectDeploys(cfg: HealthConfig, cards: Card[], now: Date, hasArgo: boolean): Array<Omit<HealthCheck, 'state' | 'samples' | 'strikes' | 'findings' | 'summary' | 'errors'>> {
  const trigger = cfg.trigger ?? (hasArgo ? 'argocd' : 'pipeline');
  const within = (cfg.startWithinMinutes ?? 30) * MIN;
  const out: ReturnType<typeof detectDeploys> = [];
  for (const card of cards) {
    for (const { item } of card.items) {
      const d = item.deploy;
      if (item.kind !== 'deploy' || !d) continue;
      let deployedAt: string | undefined;
      let target: string | undefined;
      if (trigger === 'argocd') {
        if (!d.app || d.app.sync !== 'Synced' || ['Failed', 'Error', 'Running'].includes(d.app.phase ?? '')) continue;
        deployedAt = d.app.syncedAt;
        target = d.app.name;
      } else {
        if (d.pipeline?.status !== 'success' || !d.pipeline.finishedAt) continue;
        deployedAt = d.pipeline.finishedAt;
        target = item.project;
      }
      if (!deployedAt || now.getTime() - Date.parse(deployedAt) > within || Date.parse(deployedAt) > now.getTime() + MIN) continue;
      const service = serviceFor(cfg, [d.app?.name, item.project]);
      if (!service) continue;
      const mrItem = card.items.find(({ item: i }) => i.mr?.files !== undefined)?.item;
      out.push({
        id: `${shaKey(d.sha)}:${target}`,
        service: service.name,
        target: target ?? service.name,
        sha: d.sha,
        title: item.title,
        ref: item.ref,
        url: item.url,
        deployedAt,
        changedFiles: mrItem?.mr?.files,
      });
    }
  }
  return out;
}

/**
 * Runs the checks. `step` is called on every daemon (or inbox) tick: it starts checks for new deploys,
 * takes a look at each running check when its interval passed, and returns the checks that just
 * finished, for the alert. State lives in the store, so a restart continues where it stopped.
 */
export class HealthMonitor {
  private conns = new Map<string, Promise<Pick<McpConnection, 'callJson' | 'close'>>>();

  constructor(
    private cfg: HealthConfig,
    private store: HealthStore,
    private deps: { connect?: Connector; fetch?: Fetcher; hasArgo?: boolean } = {},
  ) {}

  async step(cards: Card[], now: Date): Promise<HealthCheck[]> {
    const checks = loadChecks(this.store);
    for (const d of detectDeploys(this.cfg, cards, now, this.deps.hasArgo ?? false)) {
      if (!checks.some((c) => c.id === d.id)) checks.push({ ...d, state: 'watching', samples: 0, strikes: 0, findings: [], summary: 'watching', errors: [] });
    }
    const finished: HealthCheck[] = [];
    const every = (this.cfg.sampleMinutes ?? 3) * MIN;
    for (const c of checks) {
      if (c.state !== 'watching') continue;
      if (c.lastSampleAt && now.getTime() - Date.parse(c.lastSampleAt) < every) continue;
      const service = this.cfg.services.find((s) => s.name === c.service);
      const windowEnd = Date.parse(c.deployedAt) + (this.cfg.windowMinutes ?? 15) * MIN;
      if (!service) this.giveUp(c, `the service "${c.service}" is no longer in the health config`, now);
      // Nothing ran during the window (laptop closed, no daemon): say so instead of judging hours later.
      else if (now.getTime() > windowEnd + 2 * 3_600_000) this.giveUp(c, 'Dev Inbox was not running during the watch window', now);
      else await this.look(c, service, now);
      if (c.state !== 'watching') finished.push(c);
    }
    // Keep two days of finished checks for the inbox and `dev-inbox health`.
    const keep = checks.filter((c) => c.state === 'watching' || now.getTime() - Date.parse(c.finishedAt ?? c.deployedAt) < 2 * 86_400_000).slice(-30);
    this.store.put(KEY, keep);
    if (!keep.some((c) => c.state === 'watching')) await this.close();
    return finished;
  }

  private giveUp(c: HealthCheck, why: string, now: Date) {
    c.summary = `${why}: check needed`;
    c.headline = 'not checked: check needed';
    c.recommendation = undefined;
    this.finish(c, 'unknown', now);
  }

  /** One look: the baseline (until it was read in full), then the window since the deploy. Ends the check when the answer is clear. */
  private async look(c: HealthCheck, s: HealthService, now: Date): Promise<void> {
    const deployed = new Date(c.deployedAt);
    const windowEnd = new Date(deployed.getTime() + (this.cfg.windowMinutes ?? 15) * MIN);
    const errors: string[] = [];
    let baseline = c.baseline;
    if (!baseline) {
      const baseErrors: string[] = [];
      baseline = await this.measure(s, new Date(deployed.getTime() - (this.cfg.baselineMinutes ?? 60) * MIN), deployed, baseErrors, false);
      // A baseline with a failed probe is used for this look only, and read again on the next one.
      if (baseErrors.length) errors.push(...baseErrors.map((e) => e.replace(/^([^:]+):/, '$1 before the deploy:')));
      else c.baseline = baseline;
    }
    const after = await this.measure(s, deployed, now < windowEnd ? now : windowEnd, errors, true);
    const missing = errors.map((e) => e.split(':')[0]!);
    const v = judge(baseline, after, s.thresholds, { mrUrl: c.url, changedFiles: c.changedFiles, units: s.prometheus?.units, missing });
    c.samples++;
    c.lastSampleAt = now.toISOString();
    c.findings = v.findings;
    c.summary = v.summary;
    c.headline = v.headline;
    c.recommendation = v.recommendation;
    c.errors = errors;
    c.strikes = v.verdict === 'problem' ? c.strikes + 1 : 0;
    const strong = v.findings.some((f) => f.severity === 'problem' && (f.probe === 'sentry' || f.probe === 'http'));
    const over = now >= windowEnd;
    // Early end: two problem looks in a row, or one strong signal (a new Sentry issue, a failing endpoint).
    if (v.verdict === 'problem' && (c.strikes >= 2 || strong || over)) this.finish(c, 'problem', now);
    else if (over) this.finish(c, v.verdict, now);
  }

  private finish(c: HealthCheck, state: CheckState, now: Date) {
    c.state = state;
    c.finishedAt = now.toISOString();
  }

  /** All configured probes for one window. A failed probe leaves its field empty and adds an error. */
  async measure(s: HealthService, from: Date, to: Date, errors: string[], current: boolean): Promise<Metrics> {
    const m: Metrics = {};
    const minutes = Math.max(1, (to.getTime() - from.getTime()) / MIN);
    const step = Math.max(15, Math.round((minutes * 60) / 60));
    const tasks: Array<Promise<void>> = [];
    if (s.prometheus) {
      const p = s.prometheus;
      const prom = (expr: string) =>
        this.call(p.server ?? 'grafana', 'query_prometheus', { datasourceUid: p.datasourceUid, expr, queryType: 'range', startTime: from.toISOString(), endTime: to.toISOString(), stepSeconds: step });
      const read = (label: string, set: (n: number) => void) => (r: unknown) => {
        const x = readProm(r);
        if (x.value !== undefined) set(x.value);
        else errors.push(`${label}: ${x.error}`);
      };
      if (p.errorRate) tasks.push(prom(p.errorRate).then(read('error rate', (n) => (m.errorRate = n)), (e) => void errors.push(`error rate: ${msg(e)}`)));
      if (p.latency) tasks.push(prom(p.latency).then(read('latency', (n) => (m.latency = n)), (e) => void errors.push(`latency: ${msg(e)}`)));
    }
    if (s.loki) {
      const l = s.loki;
      const limit = Math.min(l.limit ?? 100, 100);
      tasks.push(
        this.call(l.server ?? 'grafana', 'query_loki_logs', { datasourceUid: l.datasourceUid, logql: l.query, startRfc3339: from.toISOString(), endRfc3339: to.toISOString(), limit, direction: 'backward' }).then(
          (r) => {
            const x = readLoki(r);
            if (!x.value) return void errors.push(`logs: ${x.error}`);
            m.errorLinesPerMin = x.value.length / minutes;
            m.signatures = groupSignatures(x.value);
          },
          (e) => void errors.push(`logs: ${msg(e)}`),
        ),
      );
    }
    if (s.victorialogs) {
      const v = s.victorialogs;
      const server = v.server ?? 'victorialogs';
      const window = { start: from.toISOString(), end: to.toISOString() };
      tasks.push(
        Promise.all([
          this.call(server, 'GET /select/logsql/query', { query: v.query, ...window, limit: Math.min(v.limit ?? 100, 500), $lines: true }),
          // The exact count; optional, the sampled lines stand in when stats are not allowed.
          this.call(server, 'GET /select/logsql/stats_query', { query: `${v.query} | stats count() errors`, ...window, time: window.end }).catch(() => undefined),
        ]).then(
          ([lines, stats]) => {
            const x = readVictoriaLogs(lines);
            if (!x.value) return void errors.push(`logs: ${x.error}`);
            const count = readVictoriaCount(stats) ?? x.value.length;
            m.errorLinesPerMin = count / minutes;
            m.signatures = groupSignatures(x.value);
          },
          (e) => void errors.push(`logs: ${msg(e)}`),
        ),
      );
    }
    // Sentry answers "new since the deploy" by itself: the baseline does not need it.
    if (s.sentry && current) {
      const se = s.sentry;
      tasks.push(
        this.call(se.server ?? 'sentry', 'search_issues', {
          organizationSlug: se.organizationSlug,
          projectSlugOrId: se.projectSlug,
          query: `is:unresolved firstSeen:>=${from.toISOString().slice(0, 19)} firstSeen:<=${to.toISOString().slice(0, 19)}`,
          sort: 'freq',
          period: '24h',
          limit: 5,
        }).then(
          (r) => {
            const x = readSentry(r);
            if (!x.value) return void errors.push(`sentry: ${x.error}`);
            m.newIssues = x.value.filter((i) => !i.firstSeen || (Date.parse(i.firstSeen) >= from.getTime() && Date.parse(i.firstSeen) <= to.getTime() + MIN));
          },
          (e) => void errors.push(`sentry: ${msg(e)}`),
        ),
      );
    }
    if (s.http && current) {
      const h = s.http;
      const f = this.deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
      tasks.push(
        f(h.url, { method: 'GET', signal: AbortSignal.timeout(10_000) }).then(
          (r) => void (m.http = { status: r.status, ok: h.expect ? r.status === h.expect : r.status >= 200 && r.status < 300 }),
          (e) => void (m.http = { ok: false, error: msg(e) }),
        ),
      );
    }
    await Promise.all(tasks);
    return m;
  }

  private async call(server: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    const cfg = this.cfg.servers?.[server];
    if (!cfg) throw new Error(`no server "${server}" in health.servers`);
    let conn = this.conns.get(server);
    if (!conn) {
      conn = (this.deps.connect ?? ((n, s) => connect(`health-${n}`, s)))(server, cfg);
      this.conns.set(server, conn);
      conn.catch(() => this.conns.delete(server));
    }
    try {
      return (await (await conn).callJson(tool, args)).value;
    } catch (err) {
      // A crashed server stays dead: drop it, so the next look starts a fresh one.
      if (this.conns.get(server) === conn) {
        this.conns.delete(server);
        void conn.then((x) => x.close()).catch(() => {});
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    const all = [...this.conns.values()];
    this.conns.clear();
    await Promise.allSettled(all.map(async (c) => (await c).close()));
  }
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 160);

/** Checks as inbox items. They share the deploy's keys, so the verdict joins the deploy card. */
export function healthItems(checks: HealthCheck[]): InboxItem[] {
  return checks.map((c) => ({
    id: `health:${c.id}`,
    source: 'health',
    kind: 'health',
    title: c.title,
    url: c.url,
    createdAt: c.finishedAt ?? c.lastSampleAt ?? c.deployedAt,
    mine: true,
    status: c.state,
    ref: c.ref,
    keys: [shaKey(c.sha), ...(c.ref ? [`mr:${c.ref}`] : [])],
    health: {
      state: c.state,
      target: c.target,
      service: c.service,
      deployedAt: c.deployedAt,
      summary: c.summary,
      headline: c.headline ?? c.summary,
      recommendation: c.recommendation,
      ai: c.ai,
      errors: c.errors,
      samples: c.samples,
    },
  }));
}

/**
 * The alert for a finished check. Problems are urgent; "all good" is a quiet confirmation. The body
 * holds the findings, secrets masked.
 */
export function healthAlert(c: HealthCheck): { title: string; body: string; url?: string; priority: 'default' | 'urgent'; tags: string[]; key: string } {
  const after = Math.max(1, Math.round((Date.parse(c.finishedAt ?? c.deployedAt) - Date.parse(c.deployedAt)) / MIN));
  const base = { url: c.url, key: `health:${c.id}:${c.state}` };
  if (c.state === 'problem')
    return {
      ...base,
      title: `Check ${c.target}: problem ${after} min after your deploy`,
      body: maskSecrets(`${c.title}\n${c.summary}${c.recommendation ? `\n${c.recommendation}` : ''}${c.ai ? `\nAI hypothesis (check it): ${c.ai.hypothesis}` : ''}`),
      priority: 'urgent',
      tags: ['rotating_light'],
    };
  if (c.state === 'ok')
    return { ...base, title: `${c.target} is healthy ${after} min after your deploy`, body: maskSecrets(`${c.title}\n${c.summary}`), priority: 'default', tags: ['white_check_mark'] };
  return {
    ...base,
    title: `Could not check ${c.target} after your deploy`,
    body: maskSecrets(`${c.title}\n${[c.summary, ...c.errors].filter(Boolean).join('; ')}\nCheck needed: look at the dashboards yourself.`),
    priority: 'default',
    tags: ['grey_question'],
  };
}
