import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decideAlerts } from '../src/alerts.js';
import { healthOf, loadConfig, type AppConfig } from '../src/config.js';
import type { InboxItem } from '../src/core/item.js';
import { triage } from '../src/core/triage.js';
import { connect } from '../src/mcp/connect.js';
import { HealthMonitor, detectDeploys, healthAlert, healthItems, loadChecks, type Connector, type HealthConfig } from '../src/health/monitor.js';
import { groupSignatures, judge, promMean, signature } from '../src/health/probes.js';
import { allCards, healthRunner } from '../src/health/run.js';
import { pollAll, type ConnectedSource } from '../src/sources/runner.js';
import { createSyntheticGrafanaServer } from '../src/synthetic/grafanaServer.js';
import { createSyntheticSentryServer } from '../src/synthetic/sentryServer.js';
import { NOW, syntheticSources } from './fixtures.js';

// All data is SYNTHETIC.
const memoryStore = () => {
  const kv = new Map<string, unknown>();
  return { get: <T,>(k: string) => kv.get(k) as T | undefined, put: (k: string, v: unknown) => void (v === undefined ? kv.delete(k) : kv.set(k, v)) };
};
const minutes = (m: number) => new Date(NOW.getTime() + m * 60_000);

async function inMemory(server: McpServer) {
  const [client, side] = InMemoryTransport.createLinkedPair();
  await server.connect(side);
  return connect('test', { transport: 'custom', create: () => client });
}

const WORKER: HealthConfig = {
  servers: { grafana: { transport: 'stdio', command: 'unused' }, sentry: { transport: 'stdio', command: 'unused' } },
  services: [
    {
      name: 'payments-worker',
      match: 'payments-worker',
      prometheus: { datasourceUid: 'prom-main', errorRate: 'sum(rate(errors{app="payments-worker"}[5m]))', units: { errorRate: 'ratio' } },
      loki: { datasourceUid: 'loki-main', query: '{app="payments-worker"} |~ "error"' },
      sentry: { organizationSlug: 'acme', projectSlug: 'payments-worker' },
    },
  ],
};

/** A deploy item of my change, synced on an Argo CD app `minutesAgo` before `at`. */
const deploy = (app: string, at: Date, minutesAgo: number, health = 'Healthy'): InboxItem => ({
  id: `gl:deploy:${app}`,
  source: 'gl',
  kind: 'deploy',
  title: `Change on ${app}`,
  createdAt: new Date(at.getTime() - (minutesAgo + 10) * 60_000).toISOString(),
  mine: true,
  ref: `acme/${app}!1`,
  url: `https://gitlab.example.com/acme/${app}/-/merge_requests/1`,
  keys: [`mr:acme/${app}!1`, `sha:${app.slice(0, 7)}`],
  deploy: {
    sha: `${app.replace(/[^a-f0-9]/g, 'a')}`.padEnd(40, 'b'),
    branch: 'main',
    mergedAt: new Date(at.getTime() - (minutesAgo + 10) * 60_000).toISOString(),
    app: { name: app, health, sync: 'Synced', phase: 'Succeeded', syncedAt: new Date(at.getTime() - minutesAgo * 60_000).toISOString(), shas: [] },
  },
});

let sources: ConnectedSource[] = [];
afterEach(async () => {
  await Promise.allSettled(sources.map((s) => s.conn.close()));
  sources = [];
});

describe('post-deploy health: probes', () => {
  it('reads Prometheus results in the Grafana MCP and plain shapes, summing series', () => {
    expect(promMean({ data: [{ metric: {}, values: [[1, '0.1'], [2, '0.3']] }] })).toBeCloseTo(0.2);
    expect(promMean({ data: [{ metric: {}, value: [1, '0.5'] }] })).toBe(0.5);
    expect(promMean({ resultType: 'matrix', result: [{ values: [[1, '1']] }, { values: [[1, '2']] }] })).toBe(3);
    expect(promMean({ data: [] })).toBeUndefined();
    expect(promMean(undefined)).toBeUndefined();
  });

  it('groups log lines of the same error under one signature', () => {
    const lines = [
      '2026-12-09T09:01:00Z ERROR Writer - Batch 81723 failed after 5003ms: DuplicateKeyException "settlement_batch_pk"',
      '2026-12-09T09:02:10Z ERROR Writer - Batch 1 failed after 120ms: DuplicateKeyException "other_pk"',
      '{"level":"error","logger":"Rates","message":"Timeout for order 42 (id 3f2c9a1e-1b2c-4d5e-8f90-123456789abc)"}',
    ];
    const groups = groupSignatures(lines);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ count: 2, sample: 'ERROR Writer - Batch 81723 failed after 5003ms: DuplicateKeyException "settlement_batch_pk"' });
    expect(signature(lines[2]!)).toBe('error Rates Timeout for order <n> (id <id>)');
  });

  it('says ok with numbers, problem with where to look first, and "check needed" without data', () => {
    const ok = judge({ errorRate: 0.01, latency: 0.2 }, { errorRate: 0.011, latency: 0.21, newIssues: [], signatures: [] }, {}, { units: { errorRate: 'ratio', latency: 'seconds' } });
    expect(ok).toMatchObject({ verdict: 'ok', headline: 'error rate 1.1% (before 1.0%), latency 210 ms (before 200 ms)' });

    const bad = judge(
      { errorRate: 0.01, signatures: [{ sig: 'old', count: 3, sample: 'old' }] },
      {
        errorRate: 0.05,
        signatures: [{ sig: 'npe', count: 9, sample: 'NullPointerException in RateCache.get' }],
        newIssues: [{ shortId: 'PAY-1A', title: 'NullPointerException', culprit: 'RateCache.get', occurrences: 12 }],
      },
      {},
      { mrUrl: 'https://gitlab.example.com/mr/1', changedFiles: 4 },
    );
    expect(bad.verdict).toBe('problem');
    expect(bad.headline).toBe('errors 5.0×, new Sentry issue PAY-1A');
    expect(bad.recommendation).toMatch(/^Start with Sentry PAY-1A in RateCache.get/);
    expect(bad.recommendation).toContain('Compare with the change (4 files): https://gitlab.example.com/mr/1');
    expect(bad.recommendation).toContain('Dev Inbox changes nothing');

    // A small absolute rate is not a problem when it is under the floor, even at 3×.
    expect(judge({ errorRate: 0.001 }, { errorRate: 0.003 }, { errorFloor: 0.01 }).verdict).toBe('ok');
    expect(judge({}, {})).toMatchObject({ verdict: 'unknown', headline: 'no data: check needed' });
  });
});

describe('post-deploy health: the monitor', () => {
  it('finds my fresh deploys only, by Argo CD sync or by the pipeline', () => {
    const cfg: HealthConfig = { services: [{ name: 'api', match: 'api' }] };
    const cards = allCards(triage([deploy('api-prod', NOW, 5), deploy('old-api-prod', NOW, 90), deploy('web-prod', NOW, 5)], NOW));
    expect(detectDeploys(cfg, cards, NOW, true).map((d) => d.target)).toEqual(['api-prod']);
    const pipeline: InboxItem = { ...deploy('api', NOW, 5), deploy: { sha: 'c'.repeat(40), branch: 'main', mergedAt: NOW.toISOString(), pipeline: { status: 'success', finishedAt: minutes(-4).toISOString() } }, project: 'acme/api' };
    expect(detectDeploys(cfg, allCards(triage([pipeline], NOW)), NOW, false).map((d) => d.target)).toEqual(['acme/api']);
  });

  it('catches the synthetic PAY-112 regression early, alerts once, and joins the deploy card in NOW', async () => {
    sources = await syntheticSources();
    const result = await pollAll(sources, NOW);
    const store = memoryStore();
    const connector: Connector = async (name) => inMemory(name === 'grafana' ? createSyntheticGrafanaServer({ now: NOW }) : createSyntheticSentryServer({ now: NOW }));
    const monitor = new HealthMonitor(WORKER, store, { connect: connector, hasArgo: true });
    const cards = allCards(triage(result.items, NOW));

    const finished = await monitor.step(cards, NOW);
    expect(finished).toHaveLength(1);
    const check = finished[0]!;
    expect(check).toMatchObject({ state: 'problem', target: 'payments-worker-prod', title: 'PAY-112: Batch settlement writes' });
    expect(check.headline).toMatch(/^errors \d+\.\d×, new Sentry issue PAYW-7$/);
    expect(check.recommendation).toContain('SettlementWriter.flush');
    const alert = healthAlert(check);
    expect(alert).toMatchObject({ priority: 'urgent', title: 'Check payments-worker-prod: problem 6 min after your deploy' });

    // The next step neither starts a second check nor alerts again.
    expect(await monitor.step(cards, minutes(3))).toEqual([]);
    expect(loadChecks(store)).toHaveLength(1);

    const view = triage([...result.items, ...healthItems(loadChecks(store))], NOW);
    const card = view.buckets.now.find((c) => c.verdict.ruleId === 'health-problem')!;
    expect(card.verdict.reason).toMatch(/^payments-worker-prod after your deploy: errors/);
    expect(card.items.map(({ item }) => item.kind).sort()).toEqual(['app', 'deploy', 'health']);
    // The card alert is skipped: the monitor already sent the fuller one.
    expect(decideAlerts([{ card, bucket: 'now' }])).toEqual([]);
    await monitor.close();
  });

  it('watches a quiet deploy for the whole window, then says it is healthy', async () => {
    const store = memoryStore();
    const flat = { callJson: async (tool: string) => ({ value: tool === 'search_issues' ? { issues: [] } : tool === 'query_loki_logs' ? { data: [] } : { data: [{ values: [[1, '0.01']] }] }, bytes: 1 }), close: async () => {} };
    const cfg: HealthConfig = { ...WORKER, services: [{ ...WORKER.services[0]!, match: 'checkout' }] };
    const monitor = new HealthMonitor(cfg, store, { connect: async () => flat, hasArgo: true });
    const cards = allCards(triage([deploy('checkout-prod', NOW, 2)], NOW));
    expect(await monitor.step(cards, NOW)).toEqual([]);
    expect(loadChecks(store)[0]).toMatchObject({ state: 'watching', samples: 1 });
    expect(await monitor.step(cards, minutes(1))).toEqual([]); // under the 3-minute interval: no look
    expect(loadChecks(store)[0]!.samples).toBe(1);
    const done = await monitor.step(cards, minutes(14));
    expect(done[0]).toMatchObject({ state: 'ok' });
    expect(healthAlert(done[0]!)).toMatchObject({ priority: 'default', title: 'checkout-prod is healthy 16 min after your deploy' });
  });

  it('says "check needed" when no probe can be read, never "all good"', async () => {
    const store = memoryStore();
    const monitor = new HealthMonitor({ ...WORKER, services: [{ ...WORKER.services[0]!, match: 'checkout' }] }, store, {
      connect: async () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:3000')),
      hasArgo: true,
    });
    const cards = allCards(triage([deploy('checkout-prod', NOW, 2)], NOW));
    await monitor.step(cards, NOW);
    const done = await monitor.step(cards, minutes(14));
    expect(done[0]).toMatchObject({ state: 'unknown' });
    expect(done[0]!.errors.join(' ')).toContain('ECONNREFUSED');
    expect(healthAlert(done[0]!).body).toContain('Check needed');
  });

  // Regressions from the review of waves 2–6.
  const quiet = (over: Partial<Record<string, unknown>> = {}) => ({
    callJson: async (tool: string) => {
      if (tool in over) {
        const v = over[tool];
        if (v instanceof Error) throw v;
        return { value: v, bytes: 1 };
      }
      return { value: tool === 'search_issues' ? { issues: [] } : tool === 'query_loki_logs' ? { data: [] } : [{ values: [[1, '0.01']] }], bytes: 1 };
    },
    close: async () => {},
  });
  const checkout: HealthConfig = { ...WORKER, services: [{ ...WORKER.services[0]!, match: 'checkout' }] };

  it('never says healthy when the error-rate probe fails or its answer is not understood', async () => {
    for (const broken of [new Error('Grafana: 401 Unauthorized'), 'Error: datasource not found', { rows: [] }]) {
      const store = memoryStore();
      const monitor = new HealthMonitor(checkout, store, { connect: async () => quiet({ query_prometheus: broken }), hasArgo: true });
      const cards = allCards(triage([deploy('checkout-prod', NOW, 2)], NOW));
      await monitor.step(cards, NOW);
      const done = await monitor.step(cards, minutes(14));
      expect(done[0]).toMatchObject({ state: 'unknown', headline: 'partly checked: check needed' });
      expect(done[0]!.summary).toContain('not read: error rate');
      expect(healthAlert(done[0]!).title).toBe('Could not check checkout-prod after your deploy');
    }
  });

  it('reads a plain list of series, and treats a missing baseline as no comparison', () => {
    expect(promMean([{ values: [[1, '0.2']] }])).toBe(0.2);
    // One 5xx after a quiet hour is not "errors up" when there is nothing to compare with.
    expect(judge({}, { errorRate: 0.001 }, {}, { units: { errorRate: 'ratio' } })).toMatchObject({ verdict: 'unknown' });
    // A baseline of exactly 0 compares, but under the 1% floor a tiny rate is no problem.
    expect(judge({ errorRate: 0 }, { errorRate: 0.001 }, {}, { units: { errorRate: 'ratio' } })).toMatchObject({ verdict: 'ok' });
    expect(judge({ errorRate: 0 }, { errorRate: 0.05 }, {}, { units: { errorRate: 'ratio' } })).toMatchObject({ verdict: 'problem' });
  });

  it('reads the baseline again while it has errors', async () => {
    const store = memoryStore();
    let promCalls = 0;
    const flaky = {
      callJson: async (tool: string) => {
        if (tool === 'query_prometheus' && ++promCalls === 1) throw new Error('timeout');
        return quiet().callJson(tool);
      },
      close: async () => {},
    };
    const monitor = new HealthMonitor(checkout, store, { connect: async () => flaky, hasArgo: true });
    const cards = allCards(triage([deploy('checkout-prod', NOW, 2)], NOW));
    await monitor.step(cards, NOW);
    expect(loadChecks(store)[0]!.baseline).toBeUndefined();
    await monitor.step(cards, minutes(3));
    expect(loadChecks(store)[0]!.baseline?.errorRate).toBe(0.01);
  });

  it('ends a check whose service left the config as "check needed"', async () => {
    const store = memoryStore();
    const cards = allCards(triage([deploy('checkout-prod', NOW, 2)], NOW));
    await new HealthMonitor(checkout, store, { connect: async () => quiet(), hasArgo: true }).step(cards, NOW);
    const renamed: HealthConfig = { ...WORKER, services: [{ ...WORKER.services[0]!, name: 'checkout-api' }] };
    const done = await new HealthMonitor(renamed, store, { connect: async () => quiet(), hasArgo: true }).step([], minutes(3));
    expect(done[0]).toMatchObject({ state: 'unknown' });
    expect(done[0]!.summary).toContain('no longer in the health config');
  });

  it('sends a lost alert on the next step, with secrets masked', async () => {
    sources = await syntheticSources();
    const result = await pollAll(sources, NOW);
    const store = { ...memoryStore(), record: () => {} };
    const connector: Connector = async (name) => inMemory(name === 'grafana' ? createSyntheticGrafanaServer({ now: NOW }) : createSyntheticSentryServer({ now: NOW }));
    const config = { synthetic: true, sources: [{ id: 'argocd', type: 'argocd' }], pollSeconds: 60, health: WORKER } as unknown as AppConfig;
    const runner = healthRunner(config, store, { connect: connector })!;
    const sent: Array<{ title: string; body: string }> = [];
    // The process stops while sending (the database is closed): the alert must not be lost.
    await expect(runner.step(allCards(triage(result.items, NOW)), NOW, async () => Promise.reject(new Error('database is not open')))).rejects.toThrow();
    expect(loadChecks(store)[0]).toMatchObject({ state: 'problem' });
    expect(loadChecks(store)[0]!.alertedAt).toBeUndefined();
    await runner.step([], minutes(1), async (list) => void sent.push(...list));
    expect(sent.map((a) => a.title)).toEqual(['Check payments-worker-prod: problem 6 min after your deploy']);
    expect(sent[0]!.body).toContain('DuplicateKeyException');
    expect(loadChecks(store)[0]!.alertedAt).toBe(minutes(1).toISOString());
    await runner.close();
  });
});

describe('post-deploy health: config', () => {
  it('drops a server whose secret is missing, and keeps demo health out of a real config', async () => {
    const cfg = healthOf({
      sources: [],
      synthetic: false,
      pollSeconds: 60,
      health: { servers: { grafana: { transport: 'stdio', command: 'mcp-grafana', env: { GRAFANA_SERVICE_ACCOUNT_TOKEN: '${DEV_INBOX_TEST_MISSING_SECRET}' } } }, services: [{ name: 'x', match: 'x' }] },
    } as AppConfig);
    expect(cfg?.servers).toEqual({});

    const dir = mkdtempSync(join(tmpdir(), 'dev-inbox-health-'));
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ sources: [{ id: 'gitlab', type: 'gitlab', server: { transport: 'http', url: 'https://gitlab.example.com/api/v4/mcp' } }] }));
    expect((await loadConfig(file)).health).toBeUndefined();
    expect((await loadConfig(undefined, { demo: true })).health?.services[0]?.name).toBe('payments-worker');
  });
});

describe('post-deploy health: wizard step', () => {
  it('builds a read-only config with Spring Boot queries and keeps tokens in secrets', async () => {
    const { healthStep, grafanaServer } = await import('../src/commands/initHealth.js');
    // No Grafana runner installed in the test: the config falls back to "mcp-grafana" and the UIDs are typed.
    expect(grafanaServer('https://grafana.example.com', (b) => b === 'docker')?.server).toMatchObject({ command: 'docker', args: expect.arrayContaining(['--disable-write']) });
    expect(grafanaServer('https://grafana.example.com', () => false)).toBeUndefined();
    const answers = [
      'https://grafana.example.com', // Grafana URL
      'prom-main', // Prometheus UID
      'loki-main', // Loki UID
      'acme', // Sentry org
      '', // self-hosted URL
      'payments-api', // service
      '', // match (default)
      '', // Prometheus label (default application)
      '', // Loki label (default app)
      '', // Sentry project (default)
      '', // health endpoint
      '', // another service: done
      '20', // window
    ];
    const yes = [true /* set up */, true /* Spring Boot queries */];
    const secrets: Record<string, string> = {};
    const tokens = ['grafana-token-for-test', 'sentry-token-for-test'];
    const p = {
      ask: async (_q: string, def = '') => answers.shift() || def,
      yes: async () => yes.shift() ?? false,
      secret: async () => tokens.shift() ?? '',
    };
    const cfg = await healthStep(p, undefined, secrets, () => {}, (s) => s, { has: () => false });
    expect(secrets).toEqual({ GRAFANA_SERVICE_ACCOUNT_TOKEN: 'grafana-token-for-test', SENTRY_AUTH_TOKEN: 'sentry-token-for-test' });
    expect(JSON.stringify(cfg)).not.toContain('token-for-test');
    expect(cfg?.windowMinutes).toBe(20);
    expect(cfg?.servers?.sentry).toMatchObject({ command: 'npx', env: { SENTRY_AUTH_TOKEN: '${SENTRY_AUTH_TOKEN}', MCP_SKILLS: 'inspect' } });
    expect(cfg?.services[0]).toMatchObject({
      name: 'payments-api',
      match: 'payments-api',
      prometheus: { datasourceUid: 'prom-main', units: { errorRate: 'ratio', latency: 'seconds' } },
      loki: { datasourceUid: 'loki-main', query: '{app="payments-api"} |~ "(?i)(error|exception)"' },
      sentry: { organizationSlug: 'acme', projectSlug: 'payments-api' },
    });
    expect(cfg?.services[0]?.prometheus?.errorRate).toContain('application="payments-api",status=~"5.."');
    expect(cfg?.servers?.grafana).toMatchObject({ command: 'mcp-grafana', args: ['--disable-write', '--enabled-tools', 'datasource,prometheus,loki'] });
  });
});
