/**
 * SYNTHETIC observability data for post-deploy health (wave 5). One story: payments-worker-prod got
 * PAY-112 six minutes ago. Before: a low error rate and one known slow-query warning. After: the error
 * rate is ten times higher, a new DuplicateKeyException fills the logs, and Sentry has a new issue.
 * Every other service is flat. Values depend on the timestamp, so any window gives a consistent answer.
 */
export const WORKER_DEPLOY_MINUTES_AGO = 6;

export interface HealthStory {
  deployAt: number;
}

export function healthStory(now: Date): HealthStory {
  return { deployAt: now.getTime() - WORKER_DEPLOY_MINUTES_AGO * 60_000 };
}

const isWorker = (q: string) => /payments-worker/.test(q);

/** Error rate (or latency in seconds) at a moment: a small deterministic wobble around the level. */
export function promValue(story: HealthStory, expr: string, tsMs: number): number {
  const wobble = 1 + 0.08 * Math.sin(tsMs / 97_000);
  const latency = /duration|latency|bucket/.test(expr);
  if (!isWorker(expr)) return (latency ? 0.12 : 0.004) * wobble;
  const after = tsMs >= story.deployAt + 60_000;
  if (latency) return (after ? 0.19 : 0.15) * wobble;
  return (after ? 0.21 : 0.02) * wobble;
}

/** Log lines (newest first) between two moments, for a LogQL query. */
export function lokiLinesBetween(story: HealthStory, logql: string, startMs: number, endMs: number, limit: number): Array<{ timestamp: string; line: string; labels: Record<string, string> }> {
  const out: Array<{ timestamp: string; line: string; labels: Record<string, string> }> = [];
  const app = isWorker(logql) ? 'payments-worker' : 'other';
  const at = (ms: number) => new Date(ms).toISOString();
  for (let t = Math.floor(endMs / 20_000) * 20_000; t >= startMs && out.length < limit; t -= 20_000) {
    const n = Math.floor(t / 20_000);
    if (n % 9 === 0) out.push({ timestamp: String(t * 1e6), line: `${at(t)} WARN  SettlementRepository - Slow query on settlement_batches took ${1100 + (n % 300)}ms`, labels: { app } });
    if (app === 'payments-worker' && t >= story.deployAt + 60_000 && n % 2 === 0) {
      out.push({
        timestamp: String(t * 1e6),
        line: `${at(t)} ERROR SettlementWriter - Batch ${80000 + (n % 5000)} failed: DuplicateKeyException: duplicate key value violates unique constraint "settlement_batch_pk"`,
        labels: { app },
      });
    }
  }
  return out.slice(0, limit);
}

export function sentryIssuesFor(story: HealthStory, project: string): Array<Record<string, unknown>> {
  if (!/payments-worker|payments/.test(project)) return [];
  return [
    {
      shortId: 'PAYW-7',
      title: 'DuplicateKeyException: duplicate key value violates unique constraint "settlement_batch_pk"',
      culprit: 'com.acme.settlement.SettlementWriter.flush',
      url: 'https://sentry.example.com/organizations/acme/issues/7/',
      status: 'unresolved',
      occurrences: 43,
      usersImpacted: 0,
      firstSeen: new Date(story.deployAt + 2 * 60_000).toISOString(),
      lastSeen: new Date(story.deployAt + WORKER_DEPLOY_MINUTES_AGO * 60_000 - 20_000).toISOString(),
      projectSlug: 'payments-worker',
    },
    {
      shortId: 'PAYW-3',
      title: 'SocketTimeoutException: Read timed out (rates provider)',
      culprit: 'com.acme.rates.RatesClient.fetch',
      url: 'https://sentry.example.com/organizations/acme/issues/3/',
      status: 'unresolved',
      occurrences: 210,
      usersImpacted: 0,
      firstSeen: new Date(story.deployAt - 9 * 86_400_000).toISOString(),
      lastSeen: new Date(story.deployAt - 3_600_000).toISOString(),
      projectSlug: 'payments-worker',
    },
  ];
}
