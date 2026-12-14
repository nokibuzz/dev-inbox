import { describe, expect, it } from 'vitest';
import { cardFacts, explainCard, healthHypothesis, type Llm } from '../src/ai/claude.js';
import type { InboxItem } from '../src/core/item.js';
import { triage } from '../src/core/triage.js';
import { healthAlert, type HealthCheck } from '../src/health/monitor.js';
import { runEval, summarize } from '../evals/health-advice/run.js';

// All data is SYNTHETIC. No test calls the Anthropic API: a fake Llm stands in.
const NOW = new Date('2026-12-13T10:00:00Z');

const fake = (value: unknown, seen: Array<{ model: string; user: string; effort: string }> = []): Llm => ({
  async parse(req) {
    seen.push({ model: req.model, user: req.user, effort: req.effort });
    return { value: value as never, usage: { input: 900, output: 120 }, ms: 5 };
  },
});

describe('model tiers (feature "ai")', () => {
  it('sends only the card summary, masked, to the small model', async () => {
    const item: InboxItem = {
      id: 'gl:pipeline:1',
      source: 'gitlab',
      kind: 'pipeline',
      title: 'Deploy with GITLAB_TOKEN=glpat-' + 'x'.repeat(20),
      status: 'failed',
      mine: true,
      createdAt: '2026-12-13T09:30:00Z',
      ref: 'fix/retry',
      keys: ['pipeline:1'],
    };
    const card = triage([item], NOW).buckets.now[0] ?? triage([item], NOW).buckets.today[0]!;
    const facts = cardFacts(card, NOW);
    expect(facts).toContain('status failed');
    expect(facts).not.toContain('x'.repeat(20));
    const seen: Array<{ model: string; user: string; effort: string }> = [];
    const r = await explainCard(fake({ explanation: 'Your pipeline failed.', next_step: 'Open the job log.', confidence: 'high' }, seen), card, NOW);
    expect(r.value?.next_step).toBe('Open the job log.');
    expect(seen[0]).toMatchObject({ model: 'claude-haiku-5-5', effort: 'low' });
  });

  it('labels the strong model hypothesis in the alert and never changes the verdict', async () => {
    const check: HealthCheck = {
      id: 'x',
      service: 'payments-worker',
      target: 'payments-worker-prod',
      sha: 'a'.repeat(40),
      title: 'PAY-112: Batch settlement writes',
      deployedAt: '2026-12-13T09:54:00Z',
      finishedAt: '2026-12-13T10:00:00Z',
      state: 'problem',
      samples: 1,
      strikes: 1,
      findings: [{ severity: 'problem', probe: 'sentry', text: '1 new Sentry issue: PAYW-7 "DuplicateKeyException"' }],
      summary: '1 new Sentry issue',
      errors: [],
    };
    const seen: Array<{ model: string; user: string; effort: string }> = [];
    const r = await healthHypothesis(fake({ hypothesis: 'Batches are written twice.', evidence: ['PAYW-7'], first_check: 'Look at SettlementWriter.flush retries.', confidence: 'medium' }, seen), check);
    expect(seen[0]!.model).toBe('claude-opus-5-5');
    expect(seen[0]!.user).toContain('[problem] 1 new Sentry issue');
    check.ai = { hypothesis: r.value!.hypothesis, firstCheck: r.value!.first_check, confidence: r.value!.confidence, model: 'claude-opus-5-5' };
    const alert = healthAlert(check);
    expect(alert.priority).toBe('urgent');
    expect(alert.body).toContain('AI hypothesis (check it): Batches are written twice.');
  });

  it('runs the paired health-advice eval: tier 0 numbers, and the model condition with a fake', async () => {
    const tier0 = summarize(await runEval());
    expect(tier0).toMatchObject({ scenarios: 8, verdictRight: 8, falseAlarms: 0, problemScenarios: 5, namesCauseA: 4, modelCalls: 0 });
    // The fake "model" names the currency call: the pipeline counts it, prices it, and calls only for problems.
    const withFake = summarize(
      await runEval(fake({ hypothesis: 'The new currency conversion call is slow.', evidence: [], first_check: 'Time the conversion call.', confidence: 'medium' })),
      'claude-opus-5-5',
    );
    expect(withFake).toMatchObject({ modelCalls: 5, namesCauseB: 5, tokens: { input: 4500, output: 600 } });
    expect(withFake.costUsd).toBeCloseTo((4500 * 4 + 600 * 20) / 1e6);
  });
});
