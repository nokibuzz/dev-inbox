import { spawnSync } from 'node:child_process';
import type { HealthConfig, HealthService } from '../health/monitor.js';
import { connect, type ServerConfig } from '../mcp/connect.js';

/** The wizard's prompt helpers (init.ts). */
export interface Ask {
  ask(q: string, def?: string): Promise<string>;
  yes(q: string, def: boolean): Promise<boolean>;
  secret(q: string): Promise<string>;
  /** Pick one or more (0-based indexes). Default: none. */
  choose?(q: string, options: string[], def?: number[]): Promise<number[]>;
}

/** The observability tools the health checks can use. */
export const HEALTH_TOOLS = ['Grafana (Prometheus metrics, Loki logs)', 'Sentry (new errors)', 'VictoriaLogs (error logs, LogsQL)', 'HTTP health endpoint (e.g. /actuator/health)'] as const;

/** VictoriaLogs over REST. The token is optional: many teams reach it on the VPN without one. */
export function victoriaServer(url: string, o: { token?: boolean; accountId?: string; projectId?: string } = {}): ServerConfig {
  const headers: Record<string, string> = {};
  if (o.token) headers.Authorization = 'Bearer ${VICTORIALOGS_TOKEN}';
  if (o.accountId) headers.AccountID = o.accountId;
  if (o.projectId) headers.ProjectID = o.projectId;
  // The UI link (…/select/vmui/) and the API share the base: keep only scheme, host and any path prefix before /select.
  const base = url.replace(/\/+$/, '').replace(/\/select(\/.*)?$/, '');
  return { transport: 'rest', baseUrl: base, headers, timeoutMs: 20_000 };
}

/** One small read (the last 5 minutes, one line) to check the URL, the token and the tenant. */
export async function testVictoria(server: ServerConfig, token: string | undefined): Promise<string | undefined> {
  if (server.transport !== 'rest') return 'not a REST server';
  const headers = Object.fromEntries(Object.entries(server.headers ?? {}).map(([k, v]) => [k, v.replace('${VICTORIALOGS_TOKEN}', token ?? process.env.VICTORIALOGS_TOKEN ?? '')]));
  try {
    const { requestJson } = await import('../rest/http.js');
    const now = Date.now();
    await requestJson({ ...server, headers }, 'GET /select/logsql/query', { query: '*', limit: 1, start: new Date(now - 5 * 60_000).toISOString(), end: new Date(now).toISOString(), $lines: true });
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message.slice(0, 200) : String(err);
  }
}

/** Pinned like the other servers: a new release changes nothing until the pin moves. Checked 2026-12-13. */
export const GRAFANA_MCP_VERSION = '2.7.0';
export const SENTRY_MCP_PACKAGE = '@sentry/mcp-server@4.8.0';
/** Read-only and only the tool groups the probes use. */
const GRAFANA_ARGS = ['--disable-write', '--enabled-tools', 'datasource,prometheus,loki'];

const withScheme = (u: string) => (/^https?:\/\//.test(u) ? u : `https://${u}`);
const onPath = (bin: string) => spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;

/** How to start the Grafana MCP server here: its binary, uvx, or docker. */
export function grafanaServer(url: string, has: (bin: string) => boolean = onPath): { server: ServerConfig; how: string } | undefined {
  const env = { GRAFANA_URL: url, GRAFANA_SERVICE_ACCOUNT_TOKEN: '${GRAFANA_SERVICE_ACCOUNT_TOKEN}' };
  if (has('mcp-grafana')) return { server: { transport: 'stdio', command: 'mcp-grafana', args: GRAFANA_ARGS, env }, how: 'mcp-grafana' };
  if (has('uvx')) return { server: { transport: 'stdio', command: 'uvx', args: [`mcp-grafana==${GRAFANA_MCP_VERSION}`, ...GRAFANA_ARGS], env }, how: 'uvx' };
  if (has('docker'))
    return {
      server: { transport: 'stdio', command: 'docker', args: ['run', '--rm', '-i', '-e', 'GRAFANA_URL', '-e', 'GRAFANA_SERVICE_ACCOUNT_TOKEN', `grafana/mcp-grafana:${GRAFANA_MCP_VERSION}`, '-t', 'stdio', ...GRAFANA_ARGS], env },
      how: 'docker',
    };
  return undefined;
}

export function sentryServer(host?: string): ServerConfig {
  const env: Record<string, string> = { SENTRY_AUTH_TOKEN: '${SENTRY_AUTH_TOKEN}', MCP_SKILLS: 'inspect' };
  if (host) env.SENTRY_HOST = host;
  return { transport: 'stdio', command: 'npx', args: ['-y', SENTRY_MCP_PACKAGE], env };
}

/** Spring Boot (Micrometer) defaults: the share of 5xx responses, and p95 latency in seconds. */
export function springQueries(label: string, name: string): Omit<NonNullable<HealthService['prometheus']>, 'datasourceUid'> {
  const sel = `${label}="${name}"`;
  return {
    // "or vector(0)": with no 5xx at all the numerator is empty; the rate must be 0, not "no data".
    errorRate: `(sum(rate(http_server_requests_seconds_count{${sel},status=~"5.."}[5m])) or vector(0)) / sum(rate(http_server_requests_seconds_count{${sel}}[5m]))`,
    latency: `histogram_quantile(0.95, sum by (le) (rate(http_server_requests_seconds_bucket{${sel}}[5m])))`,
    units: { errorRate: 'ratio', latency: 'seconds' },
  };
}

/** Asks Grafana for its Prometheus and Loki datasources, so the user does not have to find the UIDs. */
async function findDatasources(server: ServerConfig, token: string): Promise<{ prometheus?: string; loki?: string; error?: string }> {
  const s = server.transport === 'stdio' ? { ...server, env: { ...server.env, GRAFANA_SERVICE_ACCOUNT_TOKEN: token } } : server;
  try {
    const conn = await connect('wizard-grafana', s);
    try {
      const { value } = await conn.callJson<{ datasources?: Array<{ uid: string; type: string; isDefault?: boolean }> }>('list_datasources', {});
      const list = value.datasources ?? [];
      const pick = (type: string) => (list.find((d) => d.type === type && d.isDefault) ?? list.find((d) => d.type === type))?.uid;
      return { prometheus: pick('prometheus'), loki: pick('loki') };
    } finally {
      await conn.close();
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message.slice(0, 160) : String(err) };
  }
}

/**
 * Wizard step "Health checks". Returns the health config, or undefined to turn checks off.
 * Secrets go into `secrets` (secrets.env), the config keeps ${PLACEHOLDERS} only.
 */
export async function healthStep(
  p: Ask,
  existing: HealthConfig | undefined,
  secrets: Record<string, string>,
  say: (s: string) => void,
  dim: (s: string) => string,
  deps: { has?: (bin: string) => boolean; victoria?: typeof testVictoria; defaults?: { victorialogs?: { url?: string; serviceField?: string } } } = {},
): Promise<HealthConfig | undefined> {
  say(dim('After your change is deployed, Dev Inbox watches the service for a while and tells you "all good,'));
  say(dim('compared with before" or "problem: look here first". Read-only: it queries Grafana and Sentry.'));
  if (existing?.services.length && (await p.yes(`Keep the current health checks (${existing.services.map((s) => s.name).join(', ')})?`, true))) return existing;
  if (!(await p.yes('Set up post-deploy health checks?', Boolean(deps.defaults?.victorialogs)))) return undefined;

  // One or more tools; each later question belongs to a tool you picked.
  const defPick = deps.defaults?.victorialogs ? [2] : [];
  const picked = p.choose ? await p.choose('Which tools does your team use? (one or more)', [...HEALTH_TOOLS], defPick) : [0, 1, 3];
  const use = { grafana: picked.includes(0), sentry: picked.includes(1), victoria: picked.includes(2), http: picked.includes(3) };
  if (!picked.length) return undefined;

  const servers: Record<string, ServerConfig> = {};
  let promUid: string | undefined;
  let lokiUid: string | undefined;
  let victoriaField: string | undefined;
  const url = use.grafana ? await p.ask('Grafana URL, e.g. https://grafana.example.com (Enter: no Grafana)') : '';
  if (url) {
    const token = await p.secret('Grafana service account token (the Viewer role is enough)');
    if (token) secrets.GRAFANA_SERVICE_ACCOUNT_TOKEN = token;
    const g = grafanaServer(url, deps.has);
    if (!g) {
      say(`  The Grafana MCP server is not installed. Get it from https://github.com/grafana/mcp-grafana/releases (v${GRAFANA_MCP_VERSION})`);
      say(`  and put mcp-grafana on your PATH, or install uv or docker. The config uses "mcp-grafana".`);
      servers.grafana = { transport: 'stdio', command: 'mcp-grafana', args: GRAFANA_ARGS, env: { GRAFANA_URL: url, GRAFANA_SERVICE_ACCOUNT_TOKEN: '${GRAFANA_SERVICE_ACCOUNT_TOKEN}' } };
    } else {
      servers.grafana = g.server;
      say(dim(`  Runs through ${g.how}, read-only (--disable-write). Looking for datasources…`));
      const found = token || process.env.GRAFANA_SERVICE_ACCOUNT_TOKEN ? await findDatasources(g.server, token || process.env.GRAFANA_SERVICE_ACCOUNT_TOKEN!) : { error: 'no token' };
      if (found.error) say(`  Could not list datasources (${found.error}). Type the UIDs (Grafana → Connections → Data sources).`);
      else say(`  ✓ Found Prometheus ${found.prometheus ?? '(none)'} · Loki ${found.loki ?? '(none)'}`);
      promUid = found.prometheus;
      lokiUid = found.loki;
    }
    promUid = (await p.ask('Prometheus datasource UID (Enter: none)', promUid ?? '')) || undefined;
    lokiUid = (await p.ask('Loki datasource UID (Enter: none)', lokiUid ?? '')) || undefined;
  }

  if (use.victoria) {
    const vurl = await p.ask('VictoriaLogs URL (the UI link works too)', deps.defaults?.victorialogs?.url ?? 'https://victorialogs.example.com');
    if (vurl) {
      say(dim('  A token is optional: Enter if VictoriaLogs answers on your VPN without one (vmauth or a proxy may need it).'));
      for (;;) {
        const token = await p.secret('VictoriaLogs token (Bearer)');
        const tenant = await p.ask('Tenant as AccountID:ProjectID (Enter: default tenant)');
        const [accountId, projectId] = tenant.split(':').map((x) => x.trim());
        const server = victoriaServer(withScheme(vurl), { token: Boolean(token || process.env.VICTORIALOGS_TOKEN), accountId: accountId || undefined, projectId: projectId || undefined });
        say('  Testing…');
        const err = await (deps.victoria ?? testVictoria)(server, token || undefined);
        say(err ? `  ✗ ${err}` : '  ✓ VictoriaLogs answered (last 5 minutes, one line)');
        if (!err || !(await p.yes('  Try another token or tenant?', true))) {
          if (token) secrets.VICTORIALOGS_TOKEN = token;
          servers.victorialogs = server;
          break;
        }
      }
      victoriaField = await p.ask('Log field that names the service', deps.defaults?.victorialogs?.serviceField ?? 'service_name');
    }
  }

  let sentryOrg: string | undefined;
  const org = use.sentry ? await p.ask('Sentry organization slug (Enter: no Sentry)') : '';
  if (org) {
    sentryOrg = org;
    const token = await p.secret('Sentry auth token (read scopes are enough; Enter: use your `sentry auth login`)');
    if (token) secrets.SENTRY_AUTH_TOKEN = token;
    const host = await p.ask('Self-hosted Sentry URL (Enter: sentry.io)');
    servers.sentry = sentryServer(host || undefined);
    if (!token) (servers.sentry as { env: Record<string, string> }).env = { MCP_SKILLS: 'inspect', ...(host ? { SENTRY_HOST: host } : {}) };
  }
  if (!Object.keys(servers).length && !use.http && !(await p.yes('No tool set up: check only an HTTP health endpoint?', false))) return undefined;

  const services: HealthService[] = [];
  for (;;) {
    const name = await p.ask(services.length ? 'Another service (Enter: done)' : 'Service name, as your Argo CD app or GitLab project calls it, e.g. payments-api');
    if (!name) break;
    const s: HealthService = { name, match: await p.ask('Match: part of the Argo CD app or project name', name) };
    if (promUid) {
      const label = await p.ask('Prometheus label that names the service (Spring Boot: application)', 'application');
      const spring = springQueries(label, name);
      say(dim(`  Error rate: ${spring.errorRate}`));
      say(dim(`  Latency p95: ${spring.latency}`));
      if (await p.yes('Use these Spring Boot (Micrometer) queries?', true)) s.prometheus = { datasourceUid: promUid, ...spring };
      else {
        const errorRate = await p.ask('PromQL for the error rate (Enter: none)');
        const latency = await p.ask('PromQL for latency (Enter: none)');
        if (errorRate || latency) s.prometheus = { datasourceUid: promUid, errorRate: errorRate || undefined, latency: latency || undefined };
      }
    }
    if (lokiUid) {
      const label = await p.ask('Loki label that names the service', 'app');
      s.loki = { datasourceUid: lokiUid, query: `{${label}="${name}"} |~ "(?i)(error|exception)"` };
    }
    if (servers.victorialogs && victoriaField) {
      const q = `${victoriaField}:="${name.replace(/"/g, '\\"')}" i(error)`;
      s.victorialogs = { query: await p.ask('LogsQL for this service\'s errors', q) };
    }
    if (sentryOrg) s.sentry = { organizationSlug: sentryOrg, projectSlug: await p.ask('Sentry project slug', name) };
    const http = use.http || !Object.keys(servers).length ? await p.ask('Health endpoint URL, e.g. https://payments.example.com/actuator/health (Enter: none)') : '';
    if (http) s.http = { url: http };
    services.push(s);
  }
  if (!services.length) return undefined;
  const window = Number(await p.ask('Minutes to watch after a deploy', String(existing?.windowMinutes ?? 15)));
  return { servers, services, windowMinutes: Number.isFinite(window) && window > 0 ? window : 15 };
}
