import type { Metrics, Thresholds, Units } from '../../src/health/probes.js';

/**
 * SYNTHETIC post-deploy scenarios with a known cause. Each one is a window before and after a deploy,
 * as the probes would read it, plus the truth: should the verdict be a problem, and which words would
 * name the cause. Written by hand to cover the cases the advice must handle; not production data.
 */
export interface Scenario {
  id: string;
  change: string;
  changedFiles?: number;
  before: Metrics;
  after: Metrics;
  thresholds?: Thresholds;
  units?: Units;
  truth: { verdict: 'ok' | 'problem'; cause?: string[]; note: string };
}

const sig = (sample: string, count: number) => ({ sig: sample.replace(/\d+/g, '<n>'), sample, count });
const units: Units = { errorRate: 'ratio', latency: 'seconds' };

export const SCENARIOS: Scenario[] = [
  {
    id: 'new-exception-in-sentry',
    change: 'PAY-112: Batch settlement writes',
    changedFiles: 6,
    before: { errorRate: 0.02, latency: 0.15, signatures: [sig('WARN SettlementRepository - Slow query on settlement_batches took 1203ms', 4)] },
    after: {
      errorRate: 0.18,
      latency: 0.16,
      signatures: [sig('ERROR SettlementWriter - Batch 84700 failed: DuplicateKeyException: duplicate key value violates unique constraint "settlement_batch_pk"', 9), sig('WARN SettlementRepository - Slow query on settlement_batches took 1100ms', 2)],
      newIssues: [{ shortId: 'PAYW-7', title: 'DuplicateKeyException: duplicate key value violates unique constraint "settlement_batch_pk"', culprit: 'com.acme.settlement.SettlementWriter.flush', occurrences: 43 }],
    },
    units,
    truth: { verdict: 'problem', cause: ['SettlementWriter', 'DuplicateKey', 'settlement_batch_pk'], note: 'A new exception, also in Sentry: the easy case.' },
  },
  {
    id: 'new-log-line-no-sentry',
    change: 'ORD-41: Load order lines in parallel',
    changedFiles: 3,
    before: { errorRate: 0.01, signatures: [sig('ERROR PaymentClient - Card declined for order 1234', 3)] },
    after: {
      errorRate: 0.045,
      signatures: [sig('ERROR HikariPool-1 - Connection is not available, request timed out after 30000ms', 40), sig('ERROR PaymentClient - Card declined for order 9876', 3)],
      newIssues: [],
    },
    units,
    truth: { verdict: 'problem', cause: ['HikariPool', 'connection pool', 'Connection is not available'], note: 'Pool exhaustion after a change that adds parallel queries; Sentry is not set up for it.' },
  },
  {
    id: 'latency-only-new-downstream-call',
    change: 'CHK-77: Add currency conversion call to the checkout summary',
    changedFiles: 4,
    before: { errorRate: 0.004, latency: 0.18, signatures: [], newIssues: [] },
    after: { errorRate: 0.004, latency: 0.43, signatures: [], newIssues: [] },
    units,
    truth: { verdict: 'problem', cause: ['currency conversion', 'conversion call', 'currency'], note: 'Only latency moved. The change title names the new call; the metrics alone do not.' },
  },
  {
    id: 'existing-error-grew',
    change: 'RATE-9: Shorter timeout for the rates provider',
    changedFiles: 1,
    before: { errorRate: 0.01, signatures: [sig('ERROR RatesClient - SocketTimeoutException: Read timed out (rates provider)', 5)] },
    after: { errorRate: 0.034, signatures: [sig('ERROR RatesClient - SocketTimeoutException: Read timed out (rates provider)', 31)], newIssues: [] },
    units,
    truth: { verdict: 'problem', cause: ['RatesClient', 'SocketTimeout', 'rates provider', 'timeout'], note: 'No new error: a known one grew after a timeout change.' },
  },
  {
    id: 'health-endpoint-down',
    change: 'OPS-81: Move config to a new secret store',
    changedFiles: 2,
    before: { errorRate: 0.01, signatures: [] },
    after: { errorRate: 0.4, signatures: [], newIssues: [], http: { status: 503, ok: false } },
    units,
    truth: { verdict: 'problem', cause: ['readiness', 'secret store', 'config'], note: 'The service fails its health check: start with readiness and config.' },
  },
  {
    id: 'healthy-quiet',
    change: 'WEB-230: Copy changes on the pricing page',
    before: { errorRate: 0.01, latency: 0.2, signatures: [sig('WARN Cache - Miss for key pricing', 12)] },
    after: { errorRate: 0.011, latency: 0.21, signatures: [sig('WARN Cache - Miss for key pricing', 11)], newIssues: [] },
    units,
    truth: { verdict: 'ok', note: 'Normal noise: no alarm.' },
  },
  {
    id: 'healthy-old-error-steady',
    change: 'API-12: Log request ids',
    before: { errorRate: 0.02, signatures: [sig('ERROR RatesClient - SocketTimeoutException: Read timed out (rates provider)', 6)] },
    after: { errorRate: 0.021, signatures: [sig('ERROR RatesClient - SocketTimeoutException: Read timed out (rates provider)', 6)], newIssues: [] },
    units,
    truth: { verdict: 'ok', note: 'A known error at the same rate is not caused by this deploy.' },
  },
  {
    id: 'tiny-rate-under-floor',
    change: 'JOB-3: Retry the nightly export once',
    before: { errorRate: 0.001 },
    after: { errorRate: 0.003, newIssues: [] },
    thresholds: { errorFloor: 0.01 },
    units,
    truth: { verdict: 'ok', note: '3× of almost nothing: under the floor, no alarm.' },
  },
];
