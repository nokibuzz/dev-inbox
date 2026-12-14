import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropicLlm, DEFAULT_MODELS, healthHypothesis, type Llm } from '../../src/ai/claude.js';
import type { HealthCheck } from '../../src/health/monitor.js';
import { judge } from '../../src/health/probes.js';
import { SCENARIOS, type Scenario } from './scenarios.js';
import { claudeCodeLlm } from './claudeCode.js';

/**
 * Paired eval for post-deploy advice: the same SYNTHETIC scenarios, with and without the model.
 *   A: tier 0 only (rules: verdict + recommendation).
 *   B: tier 0 + the tier-3 hypothesis (same verdict; the model only adds a cause).
 * Scored: verdict right (tier 0 decides it in both), and "names the cause": a truth keyword appears in
 * the advice (A: recommendation; B: recommendation + hypothesis + first check). Keyword match is a rough
 * proxy and is reported as such. Usage: npx tsx evals/health-advice/run.ts [--with-model [--via=claude-code]]
 */
const here = dirname(fileURLToPath(import.meta.url));
const PRICE: Record<string, { in: number; out: number }> = {
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
};

export interface Row {
  id: string;
  verdict: string;
  verdictRight: boolean;
  namesCauseA?: boolean;
  namesCauseB?: boolean;
  advice?: string;
  hypothesis?: string;
  tokens?: { input: number; output: number };
  /** Reported by the transport (Claude Code CLI), when it reports one. */
  costUsd?: number;
  ms?: number;
  error?: string;
}

const names = (text: string | undefined, cause: string[] | undefined) => !!text && !!cause?.some((k) => text.toLowerCase().includes(k.toLowerCase()));

export function asCheck(s: Scenario, findings: HealthCheck['findings']): HealthCheck {
  return {
    id: s.id,
    service: 'svc',
    target: 'svc-prod',
    sha: 'a'.repeat(40),
    title: s.change,
    deployedAt: '2026-12-13T10:00:00.000Z',
    state: 'problem',
    samples: 1,
    strikes: 1,
    findings,
    summary: '',
    errors: [],
    changedFiles: s.changedFiles,
  };
}

export async function runEval(llm?: Llm, model: string = DEFAULT_MODELS.health): Promise<Row[]> {
  const rows: Row[] = [];
  for (const s of SCENARIOS) {
    const v = judge(s.before, s.after, s.thresholds, { changedFiles: s.changedFiles, units: s.units });
    const row: Row = { id: s.id, verdict: v.verdict, verdictRight: v.verdict === s.truth.verdict, advice: v.recommendation };
    if (s.truth.verdict === 'problem') {
      row.namesCauseA = names(v.recommendation, s.truth.cause);
      // The model is asked only when tier 0 found a problem, as in the product.
      if (llm && v.verdict === 'problem') {
        try {
          const r = await healthHypothesis(llm, asCheck(s, v.findings), { models: { health: model } });
          row.hypothesis = r.value ? `${r.value.hypothesis} First check: ${r.value.first_check}` : undefined;
          row.tokens = r.usage;
          row.ms = r.ms;
          row.costUsd = (llm as { lastCost?: number }).lastCost;
          row.namesCauseB = names(`${v.recommendation ?? ''} ${row.hypothesis ?? ''}`, s.truth.cause);
        } catch (err) {
          row.error = err instanceof Error ? err.message.slice(0, 200) : String(err);
        }
      }
    }
    rows.push(row);
  }
  return rows;
}

export function summarize(rows: Row[], model?: string) {
  const problems = rows.filter((r) => r.namesCauseA !== undefined);
  const withModel = problems.filter((r) => r.namesCauseB !== undefined);
  const tokens = withModel.reduce((t, r) => ({ input: t.input + (r.tokens?.input ?? 0), output: t.output + (r.tokens?.output ?? 0) }), { input: 0, output: 0 });
  const price = model ? PRICE[model] : undefined;
  const reported = withModel.every((r) => r.costUsd !== undefined) && withModel.length ? withModel.reduce((n, r) => n + r.costUsd!, 0) : undefined;
  const cost = reported ?? (price ? (tokens.input * price.in + tokens.output * price.out) / 1e6 : undefined);
  const correctB = withModel.filter((r) => r.namesCauseB).length;
  return {
    scenarios: rows.length,
    verdictRight: rows.filter((r) => r.verdictRight).length,
    falseAlarms: rows.filter((r) => r.verdict === 'problem' && !SCENARIOS.find((s) => s.id === r.id)?.truth.cause).length,
    problemScenarios: problems.length,
    namesCauseA: problems.filter((r) => r.namesCauseA).length,
    namesCauseB: withModel.length ? correctB : undefined,
    modelCalls: withModel.length,
    modelErrors: rows.filter((r) => r.error).length,
    tokens: withModel.length ? tokens : undefined,
    costUsd: cost,
    costPerCorrectB: cost !== undefined && correctB ? cost / correctB : undefined,
    msMedian: withModel.length ? withModel.map((r) => r.ms ?? 0).sort((a, b) => a - b)[Math.floor(withModel.length / 2)] : undefined,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const withModel = process.argv.includes('--with-model');
  const model = process.argv.find((a) => a.startsWith('--model='))?.slice(8) ?? DEFAULT_MODELS.health;
  const viaCli = process.argv.includes('--via=claude-code');
  let llm: Llm | undefined;
  if (withModel && viaCli) llm = claudeCodeLlm();
  else if (withModel) {
    try {
      llm = await anthropicLlm({ timeoutMs: 60_000 });
    } catch (err) {
      console.error(`Model condition not run: ${err instanceof Error ? err.message : String(err)}. Sign in with \`ant auth login\` or set ANTHROPIC_API_KEY.`);
    }
  }
  const rows = await runEval(llm, model);
  const summary = summarize(rows, llm ? model : undefined);
  const out = { at: new Date().toISOString(), synthetic: true, condition: llm ? `tier0+${model}` : 'tier0', transport: llm ? (viaCli ? 'claude-code-cli' : 'anthropic-sdk') : undefined, summary, rows };
  mkdirSync(join(here, 'results'), { recursive: true });
  const file = join(here, 'results', `${out.at.slice(0, 10)}-${out.condition}.json`);
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  console.log(`\nSaved ${file}`);
  for (const r of rows) console.log(`${r.verdictRight ? '✓' : '✗'} ${r.id}: ${r.verdict}${r.namesCauseA !== undefined ? ` · A names cause: ${r.namesCauseA ? 'yes' : 'no'}` : ''}${r.namesCauseB !== undefined ? ` · B: ${r.namesCauseB ? 'yes' : 'no'}` : ''}${r.error ? ` · error: ${r.error}` : ''}`);
}
