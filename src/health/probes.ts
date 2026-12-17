/**
 * Post-deploy health (wave 5), the pure part: read Grafana MCP and Sentry MCP results, compare the
 * time after a deploy with the time before it, and explain what changed. Tier 0: rules and counts,
 * no model. When a probe has no data, the finding says "no data": never a guess.
 */

/** One number per probe and window. undefined = no data (the probe failed or returned nothing). */
export interface Metrics {
  /** Mean of the error-rate query over the window. */
  errorRate?: number;
  /** Mean of the latency query over the window. */
  latency?: number;
  /** Error log lines per minute (from at most `limit` lines: a floor when the limit is hit). */
  errorLinesPerMin?: number;
  /** Error log lines grouped by signature. */
  signatures?: Signature[];
  /** Sentry issues first seen in the window. */
  newIssues?: SentryIssue[];
  /** HTTP status of the health endpoint, or an error text. */
  http?: { status?: number; ok: boolean; error?: string };
}

export interface Signature {
  sig: string;
  count: number;
  sample: string;
}

export interface SentryIssue {
  shortId: string;
  title: string;
  url?: string;
  culprit?: string;
  occurrences?: number;
  firstSeen?: string;
}

/** How to show the numbers: an error rate as a ratio (0.05 → 5%) and latency in seconds (0.2 → 200 ms). */
export interface Units {
  errorRate?: 'ratio' | 'raw';
  latency?: 'seconds' | 'ms' | 'raw';
}

export interface Thresholds {
  /** Error rate after / before at or above this is a problem. Default 2. */
  errorRatio?: number;
  /** ...but only when the error rate after is at least this (same unit as the query). Default 1% for a ratio, else 0. */
  errorFloor?: number;
  /** Latency after / before at or above this is a problem. Default 1.5. */
  latencyRatio?: number;
  /** New Sentry issues with at least this many events are a problem. Default 1. */
  sentryEvents?: number;
  /** A new log signature with at least this many lines is a problem. Default 5. */
  newSignatureLines?: number;
}

export type Severity = 'problem' | 'info';
export interface Finding {
  severity: Severity;
  probe: 'errors' | 'latency' | 'logs' | 'sentry' | 'http';
  text: string;
  /** A few words for the card headline: "errors 8.7×", "new Sentry issue PAYW-7". */
  short?: string;
}

export interface Verdict {
  verdict: 'ok' | 'problem' | 'unknown';
  findings: Finding[];
  /** All findings in one line, for the card details and the alert. */
  summary: string;
  /** A few words for the card headline. */
  headline: string;
  /** Where to look first, built from the strongest finding. */
  recommendation?: string;
}

// --- Grafana MCP: query_prometheus -------------------------------------------------------------

type PromSeries = { metric?: Record<string, string>; values?: Array<[number | string, string]>; value?: [number | string, string] };

/** A probe result: a value, or why there is none. A shape we do not know is an error, never "no problem". */
export type Read<T> = { value: T; error?: undefined } | { value?: undefined; error: string };

const shapeOf = (raw: unknown) => (typeof raw === 'string' ? `text "${raw.slice(0, 60)}"` : Array.isArray(raw) ? 'list' : raw === null ? 'null' : typeof raw === 'object' ? `object with ${Object.keys(raw as object).slice(0, 4).join(', ') || 'no keys'}` : typeof raw);

/**
 * The mean of a Prometheus result, all series summed per timestamp (an error-rate query should be one
 * series; a per-pod query still gives a sensible total). Accepts Grafana MCP's `{ data: [...] }`, a plain
 * list of series, and the Prometheus `{ resultType, result: [...] }` (also under `data`).
 */
export function readProm(raw: unknown): Read<number> {
  const r = raw as { data?: unknown; result?: unknown } | undefined;
  const list = Array.isArray(raw) ? raw : Array.isArray(r?.data) ? r!.data : Array.isArray(r?.result) ? r!.result : Array.isArray((r?.data as { result?: unknown })?.result) ? (r!.data as { result: unknown[] }).result : undefined;
  if (!list) return { error: `result not understood (${shapeOf(raw)})` };
  const series = list as PromSeries[];
  const byTs = new Map<string, number>();
  for (const s of series) {
    const points = s.values ?? (s.value ? [s.value] : []);
    for (const [ts, v] of points) {
      const n = Number(v);
      if (Number.isFinite(n)) byTs.set(String(ts), (byTs.get(String(ts)) ?? 0) + n);
    }
  }
  if (!byTs.size) return { error: 'no data (check the query; an error rate needs "or vector(0)" for no errors)' };
  const all = [...byTs.values()];
  return { value: all.reduce((a, b) => a + b, 0) / all.length };
}

export const promMean = (raw: unknown): number | undefined => readProm(raw).value;

// --- Grafana MCP: query_loki_logs --------------------------------------------------------------

type LokiRow = string | { line?: string; stream?: Record<string, string>; values?: Array<[string, string]> };

/**
 * Log lines from a Loki result: Grafana MCP's `{ data: [{ line }] }` or a plain list, and Loki's own
 * streams (`{ result: [{ stream, values: [[ts, line]] }] }`, also under `data`). An empty list is a real
 * answer (no error lines); a shape we do not know is an error.
 */
export function readLoki(raw: unknown): Read<string[]> {
  if (raw === null || raw === undefined || raw === '') return { value: [] };
  const r = raw as { data?: unknown; result?: unknown };
  const rows = (Array.isArray(raw) ? raw : Array.isArray(r.data) ? r.data : Array.isArray(r.result) ? r.result : Array.isArray((r.data as { result?: unknown })?.result) ? (r.data as { result: unknown[] }).result : undefined) as LokiRow[] | undefined;
  if (!rows) return { error: `result not understood (${shapeOf(raw)})` };
  return { value: rows.flatMap((x) => (typeof x === 'string' ? [x] : x.values ? x.values.map((v) => v[1]) : [x.line ?? ''])).filter(Boolean) };
}

export const lokiLines = (raw: unknown): string[] => readLoki(raw).value ?? [];

// --- VictoriaLogs: /select/logsql/query (JSON lines) and /select/logsql/stats_query --------------

/** Log messages from VictoriaLogs JSON lines ({ _msg, _time, _stream, … }). An empty list is a real answer. */
export function readVictoriaLogs(raw: unknown): Read<string[]> {
  if (raw === null || raw === undefined || raw === '') return { value: [] };
  if (!Array.isArray(raw)) return { error: `result not understood (${shapeOf(raw)})` };
  return { value: raw.map((r) => (typeof r === 'string' ? r : String((r as { _msg?: unknown })?._msg ?? ''))).filter(Boolean) };
}

/** The number from a stats_query answer ({ data: { result: [{ value: [ts, "12"] }] } }). No rows: zero. */
export function readVictoriaCount(raw: unknown): number | undefined {
  const result = (raw as { data?: { result?: Array<{ value?: [unknown, unknown] }> } })?.data?.result;
  if (!Array.isArray(result)) return undefined;
  if (!result.length) return 0;
  const n = Number(result[0]?.value?.[1]);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * What stays the same between two lines of the same error: numbers, ids, hashes, times, quoted values
 * and paths after the first segment go. "Timeout after 5003ms for order 81723" and "…5120ms for order 1"
 * share one signature.
 */
export function signature(line: string): string {
  let s = line;
  // A JSON log line: prefer its message and error fields.
  if (s.trimStart().startsWith('{')) {
    try {
      const j = JSON.parse(s) as Record<string, unknown>;
      const parts = ['level', 'logger', 'exception', 'error', 'msg', 'message'].map((k) => j[k]).filter((v) => typeof v === 'string');
      if (parts.length) s = parts.join(' ');
    } catch {
      // Not JSON after all.
    }
  }
  return s
    .replace(LEADING_TIME, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/"[^"]{0,200}"|'[^']{0,200}'/g, '<s>')
    .replace(/\b\d+(\.\d+)?(ms|s|m|h|b|kb|mb|%)?\b/gi, '<n>')
    .replace(/\[[^\]]*<n>[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

const LEADING_TIME = /^\S*\d{4}-\d{2}-\d{2}[T ][\d:.,]+(Z|[+-]\d{2}:?\d{2})?\S*\s*/;

export function groupSignatures(lines: string[]): Signature[] {
  const map = new Map<string, Signature>();
  for (const line of lines) {
    const sig = signature(line);
    if (!sig) continue;
    const s = map.get(sig) ?? { sig, count: 0, sample: line.replace(LEADING_TIME, '').slice(0, 300) };
    s.count++;
    map.set(sig, s);
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

// --- Sentry MCP: search_issues -----------------------------------------------------------------

export function readSentry(raw: unknown): Read<SentryIssue[]> {
  const r = raw as { issues?: unknown } | unknown[] | undefined;
  const rows = (Array.isArray(r) ? r : Array.isArray((r as { issues?: unknown })?.issues) ? (r as { issues: unknown[] }).issues : undefined) as Array<Record<string, unknown>> | undefined;
  if (!rows) return { error: `result not understood (${shapeOf(raw)})` };
  return { value: issuesFrom(rows) };
}

export const sentryIssues = (raw: unknown): SentryIssue[] => readSentry(raw).value ?? [];

function issuesFrom(rows: Array<Record<string, unknown>>): SentryIssue[] {
  return rows
    .map((i) => ({
      shortId: String(i.shortId ?? i.id ?? ''),
      title: String(i.title ?? ''),
      url: typeof i.url === 'string' ? i.url : typeof i.permalink === 'string' ? i.permalink : undefined,
      culprit: typeof i.culprit === 'string' ? i.culprit : undefined,
      occurrences: Number(i.occurrences ?? i.count ?? i.events) || undefined,
      firstSeen: typeof i.firstSeen === 'string' ? i.firstSeen : undefined,
    }))
    .filter((i) => i.shortId || i.title);
}

// --- The verdict -------------------------------------------------------------------------------

const num = (n: number) => (n === 0 ? '0' : n < 1 ? String(Number(n.toPrecision(2))) : n < 10 ? n.toFixed(1) : n.toFixed(0));
const fmtError = (n: number, u?: Units) => (u?.errorRate === 'ratio' ? `${num(n * 100)}%` : num(n));
const fmtLatency = (n: number, u?: Units) => (u?.latency === 'seconds' ? `${Math.round(n * 1000)} ms` : u?.latency === 'ms' ? `${Math.round(n)} ms` : num(n));
const times = (after: number, before: number) => (before > 0 ? `${(after / before).toFixed(1)}×` : 'new');

/**
 * Compares the window after a deploy with the baseline before it. A problem needs evidence that crosses
 * a threshold. "ok" needs every configured probe read, with a baseline to compare: `missing` names the
 * probes that failed, and a missing baseline counts too. Otherwise "unknown": check needed.
 */
export function judge(
  before: Metrics,
  after: Metrics,
  t: Thresholds = {},
  context: { mrUrl?: string; changedFiles?: number; units?: Units; missing?: string[] } = {},
): Verdict {
  const u = context.units;
  const th = { errorRatio: 2, errorFloor: u?.errorRate === 'ratio' ? 0.01 : 0, latencyRatio: 1.5, sentryEvents: 1, newSignatureLines: 5, ...t };
  const findings: Finding[] = [];
  const gaps = [...(context.missing ?? [])];
  let anyData = false;

  if (after.errorRate !== undefined) {
    anyData = true;
    const b = before.errorRate;
    // No baseline: no comparison. The deploy is not blamed for a rate it may always have had.
    const bad = b !== undefined && after.errorRate > 0 && after.errorRate >= th.errorFloor && (b === 0 ? after.errorRate > th.errorFloor : after.errorRate / b >= th.errorRatio);
    if (b === undefined) gaps.push('error rate before the deploy');
    findings.push({
      severity: bad ? 'problem' : 'info',
      probe: 'errors',
      short: `errors ${b ? times(after.errorRate, b) : 'up'}`,
      text: `error rate ${fmtError(after.errorRate, u)}${b !== undefined ? ` (before ${fmtError(b, u)}${bad ? `, ${times(after.errorRate, b)}` : ''})` : ' (no baseline)'}`,
    });
  }
  if (after.latency !== undefined) {
    anyData = true;
    const b = before.latency;
    if (b === undefined) gaps.push('latency before the deploy');
    const bad = b !== undefined && b > 0 && after.latency / b >= th.latencyRatio;
    findings.push({ severity: bad ? 'problem' : 'info', probe: 'latency', short: `latency ${b ? times(after.latency, b) : 'up'}`, text: `latency ${fmtLatency(after.latency, u)}${b !== undefined ? ` (before ${fmtLatency(b, u)}${bad ? `, ${times(after.latency, b)}` : ''})` : ''}` });
  }
  let topNew: Signature | undefined;
  if (after.signatures) {
    anyData = true;
    const known = new Set((before.signatures ?? []).map((s) => s.sig));
    const fresh = after.signatures.filter((s) => !known.has(s.sig));
    topNew = fresh[0];
    const bad = !!topNew && topNew.count >= th.newSignatureLines;
    findings.push({
      severity: bad ? 'problem' : 'info',
      probe: 'logs',
      short: 'new error in the logs',
      text: fresh.length
        ? `${fresh.length} new error line${fresh.length === 1 ? '' : 's'} in the logs, top: "${short(topNew!.sample)}" (${topNew!.count}×)`
        : after.signatures[0]
          ? `no new error lines in the logs; most frequent: "${short(after.signatures[0].sample)}" (${after.signatures[0].count}× after, ${before.signatures?.find((s) => s.sig === after.signatures![0]!.sig)?.count ?? 0}× before)`
          : 'no new error lines in the logs',
    });
  }
  const issues = after.newIssues;
  if (issues) {
    anyData = true;
    const loud = issues.filter((i) => (i.occurrences ?? 1) >= th.sentryEvents);
    findings.push({
      severity: loud.length ? 'problem' : 'info',
      probe: 'sentry',
      short: loud.length ? `new Sentry issue ${loud[0]!.shortId}` : undefined,
      text: issues.length ? `${issues.length} new Sentry issue${issues.length === 1 ? '' : 's'}: ${issues[0]!.shortId} "${short(issues[0]!.title, 80)}"${issues[0]!.occurrences ? ` (${issues[0]!.occurrences} events)` : ''}` : 'no new Sentry issues',
    });
  }
  if (after.http) {
    anyData = true;
    findings.push({
      severity: after.http.ok ? 'info' : 'problem',
      probe: 'http',
      short: `health endpoint ${after.http.status ?? 'down'}`,
      text: after.http.ok ? `health endpoint ${after.http.status ?? 'ok'}` : `health endpoint ${after.http.status ?? after.http.error ?? 'down'}`,
    });
  }

  const notRead = gaps.length ? `not read: ${[...new Set(gaps)].join(', ')}` : '';
  if (!anyData) return { verdict: 'unknown', findings, summary: ['no data from any probe: check needed', notRead].filter(Boolean).join(' · '), headline: 'no data: check needed' };
  const problems = findings.filter((f) => f.severity === 'problem');
  const info = findings.filter((f) => f.probe === 'errors' || f.probe === 'latency').map((f) => f.text);
  // Healthy only with the whole picture: a probe that failed could be the one that shows the problem.
  if (!problems.length && gaps.length) return { verdict: 'unknown', findings, summary: [...findings.map((f) => f.text), notRead].join(' · '), headline: 'partly checked: check needed' };
  if (!problems.length) return { verdict: 'ok', findings, summary: findings.map((f) => f.text).join(' · '), headline: info.join(', ') || 'no problems found' };
  // A new log line that is also the new Sentry issue says the same thing twice in the headline.
  const shorts = problems.map((f) => f.short ?? f.probe).filter((s, _, all) => !(s === 'new error in the logs' && all.some((x) => x.startsWith('new Sentry'))));
  return { verdict: 'problem', findings, summary: problems.map((f) => f.text).join(' · '), headline: shorts.join(', '), recommendation: advise(problems, before, after, topNew, context) };
}

const short = (s: string, n = 100) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Where to look first. Strongest evidence first: a new Sentry issue names the code; a new log line names the error. */
function advise(problems: Finding[], before: Metrics, after: Metrics, topNew: Signature | undefined, context: { mrUrl?: string; changedFiles?: number }): string {
  const has = (p: Finding['probe']) => problems.some((f) => f.probe === p);
  const steps: string[] = [];
  const issue = after.newIssues?.[0];
  if (has('sentry') && issue) steps.push(`Start with Sentry ${issue.shortId}${issue.culprit ? ` in ${issue.culprit}` : ''}${issue.url ? ` (${issue.url})` : ''}: it first appeared after this deploy.`);
  else if (has('logs') && topNew) steps.push(`Start with the new error "${short(topNew.sample, 90)}": it was not in the logs before the deploy.`);
  // A failing endpoint explains a jump in errors better than any log line: it goes first.
  if (has('http')) steps.unshift('The health endpoint fails: check the pod logs and readiness first.');
  if (has('errors') && steps.length === 0 && !(after.signatures ?? []).length) steps.push('The error rate went up without a new error line: look at the error logs since the deploy.');
  else if (has('errors') && steps.length === 0) {
    // No new error: the one that grew most since the deploy is the lead.
    const grown = (after.signatures ?? [])
      .map((s) => ({ s, was: before.signatures?.find((b) => b.sig === s.sig)?.count ?? 0 }))
      .sort((a, b) => b.s.count - b.was - (a.s.count - a.was))[0];
    steps.push(
      grown
        ? `No new error, but "${short(grown.s.sample, 90)}" got more frequent (${grown.was}× before, ${grown.s.count}× after): start there.`
        : 'The errors that already existed got more frequent: compare the top error lines before and after the deploy.',
    );
  }
  if (has('latency')) steps.push('Latency went up: look for a slower query or a slower downstream call in the change.');
  steps.push(`Compare with the change${context.changedFiles ? ` (${context.changedFiles} files)` : ''}${context.mrUrl ? `: ${context.mrUrl}` : ''}. If it keeps getting worse, consider a rollback (your decision: Dev Inbox changes nothing).`);
  return steps.join(' ');
}
