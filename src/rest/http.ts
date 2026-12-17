import type { McpConnection } from '../mcp/connect.js';

/**
 * Direct REST access for sources that do not need an MCP server (Jira, GitLab, Microsoft Graph).
 * The connection keeps the MCP shape (`callJson`), so REST sources use the same poll loop, events,
 * daemon, stats and doctor as MCP sources. A "tool" here is "METHOD /path"; args are query parameters.
 * Read-only by design: only GET is allowed, plus POST for the Teams webhook (separate module) and token calls.
 */
export interface RestServer {
  transport: 'rest';
  /** e.g. https://acme.atlassian.net, https://gitlab.example.com/api/v4, https://graph.microsoft.com/v1.0 */
  baseUrl: string;
  /** Static headers, with ${ENV} placeholders for secrets (expanded at load time). */
  headers?: Record<string, string>;
  /** Microsoft sign-in (device code). The token is read and refreshed from ~/.dev-inbox/oauth/<id>.json. */
  microsoft?: { tenant: string; clientId: string; scopes: string[] };
  /** At most this many requests in flight per source. Default 4. */
  concurrency?: number;
  /** Per-request timeout in ms. Default 15000. */
  timeoutMs?: number;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly route: string,
    detail: string,
  ) {
    super(`HTTP ${status} ${STATUS_TEXT[status] ?? ''}`.trim() + ` (${route})${detail ? `: ${detail}` : ''}`);
  }
}

const STATUS_TEXT: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 410: 'Gone', 429: 'Too Many Requests', 500: 'Server Error', 502: 'Bad Gateway', 503: 'Unavailable' };

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** A small semaphore: bounded concurrency per source, so one poll never floods GitLab or Jira. */
export function limiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** Seconds to wait from a Retry-After header (seconds or an HTTP date), capped. */
export function retryAfterMs(header: string | null, now = Date.now(), capMs = 10_000): number {
  if (!header) return 2_000;
  const n = Number(header);
  const ms = Number.isFinite(n) ? n * 1000 : Date.parse(header) - now;
  return Math.max(500, Math.min(capMs, Number.isFinite(ms) ? ms : 2_000));
}

/** Short, single-line error detail from a JSON or text body. Never echoes headers (tokens). */
export function errorDetail(text: string): string {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const parts = [j.message, j.error_description, (j.error as { message?: string })?.message, j.error, ...(Array.isArray(j.errorMessages) ? j.errorMessages : []), ...Object.values((j.errors as Record<string, string>) ?? {})];
    const s = parts.filter((p) => typeof p === 'string' && p).join('; ');
    if (s) return s.slice(0, 160);
  } catch {
    // not JSON
  }
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export interface RestDeps {
  fetch?: FetchLike;
  /** Bearer token for Microsoft Graph; called before every request (it refreshes when needed). */
  token?: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

/** Args that steer the request and are not query parameters. */
const CONTROL = new Set(['$headers', '$raw', '$lines']);

function buildUrl(base: string, path: string, query: Record<string, unknown>): string {
  // An empty path is the base itself (an ICS link is a whole URL, often with its own query).
  const url = new URL(path.startsWith('http') ? path : !path ? base : `${base.replace(/\/+$/, '')}${path.startsWith('/') ? '' : '/'}${path}`);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || CONTROL.has(k)) continue;
    if (Array.isArray(v)) for (const x of v) url.searchParams.append(k, String(x));
    else url.searchParams.set(k, String(v));
  }
  return url.toString();
}

/** One GET (or token POST) with a timeout and at most two waits on 429. */
export async function requestJson<T>(server: RestServer, route: string, query: Record<string, unknown> = {}, deps: RestDeps = {}): Promise<{ value: T; bytes: number; headers: Headers }> {
  const [method, path] = route.includes(' ') ? (route.split(' ', 2) as [string, string]) : ['GET', route];
  // $raw: the body as text (ICS). $lines: one JSON value per line (VictoriaLogs, NDJSON).
  const raw = query.$raw === true;
  const lines = query.$lines === true;
  if (method !== 'GET') throw new Error(`${route}: only GET is allowed for sources (read-only)`);
  const doFetch = deps.fetch ?? ((u, i) => fetch(u, i));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const url = buildUrl(server.baseUrl, path, query);
  for (let attempt = 0; ; attempt++) {
    const headers: Record<string, string> = { Accept: raw ? 'text/calendar, text/plain, */*' : lines ? 'application/x-ndjson, application/json' : 'application/json', ...server.headers, ...((query.$headers as Record<string, string>) ?? {}) };
    if (deps.token) headers.Authorization = `Bearer ${await deps.token()}`;
    let res: Response;
    try {
      res = await doFetch(url, { method, headers, signal: AbortSignal.timeout(server.timeoutMs ?? 15_000) });
    } catch (err) {
      const why = err instanceof Error ? (err.name === 'TimeoutError' ? `no answer in ${(server.timeoutMs ?? 15_000) / 1000}s` : `${err.message}${(err as { cause?: { code?: string } }).cause?.code ? ` ${(err as { cause: { code: string } }).cause.code}` : ''}`) : String(err);
      throw new Error(`${path}: ${why}`);
    }
    const text = await res.text();
    if (res.status === 429 && attempt < 2) {
      await sleep(retryAfterMs(res.headers.get('retry-after')));
      continue;
    }
    if (!res.ok) throw new HttpError(res.status, path.split('?')[0]!, errorDetail(text));
    if (raw) return { value: text as T, bytes: text.length, headers: res.headers };
    if (!text) return { value: (lines ? [] : undefined) as T, bytes: 0, headers: res.headers };
    if (lines) {
      try {
        return { value: text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) as T, bytes: text.length, headers: res.headers };
      } catch {
        throw new Error(`${path}: answer is not JSON lines (wrong URL, or a sign-in page in between)`);
      }
    }
    try {
      return { value: JSON.parse(text) as T, bytes: text.length, headers: res.headers };
    } catch {
      // A login page instead of JSON: SSO proxy or wrong base URL.
      throw new Error(`${path}: answer is not JSON (wrong URL, or a sign-in page in between)`);
    }
  }
}

/** A REST "connection" in the MCP shape. `client` is absent: doctor skips the tool list for REST sources. */
export function restConnection(server: RestServer, deps: RestDeps = {}): McpConnection {
  const run = limiter(server.concurrency ?? 4);
  return {
    client: undefined as never,
    callJson: <T>(tool: string, args: Record<string, unknown> = {}) => run(async () => {
      const { value, bytes } = await requestJson<T>(server, tool, args, deps);
      return { value, bytes };
    }),
    close: async () => {},
  };
}
