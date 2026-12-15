import { z } from 'zod';
import type { Card } from '../core/triage.js';
import type { HealthCheck } from '../health/monitor.js';
import { maskSecrets } from '../mask.js';

/**
 * Model tiers (wave 6), off by default (feature "ai"). Tier 0 (rules) decides everything: buckets,
 * health verdicts, alerts. The model only explains and suggests, and its text is always labeled.
 *   Tier 1, explain a card: a small model (Claude Haiku 5.5).
 *   Tier 3, a cause for a health problem: a strong model (Claude Opus 5.5) plus a human who decides.
 * What is sent: the card's summary lines (reason, title, refs, statuses, health findings), masked.
 * Never tokens, never raw source data, never log files beyond the top error lines.
 */
export interface AiConfig {
  models?: { explain?: string; health?: string };
  /** Per call. Default 30 s. */
  timeoutMs?: number;
}

export const DEFAULT_MODELS = { explain: 'claude-haiku-5-5', health: 'claude-opus-5-5' } as const;

export const Explanation = z.object({
  explanation: z.string().describe('Two or three plain sentences: what this card is about and why it is in this bucket.'),
  next_step: z.string().describe('One concrete next step for the developer, or "I don\'t know" when the data does not show one.'),
  confidence: z.enum(['high', 'medium', 'low']),
});
export type Explanation = z.infer<typeof Explanation>;

export const Hypothesis = z.object({
  hypothesis: z.string().describe('The most likely cause in one or two sentences, phrased as a hypothesis.'),
  evidence: z.array(z.string()).describe('The findings that support it, quoted from the input.'),
  first_check: z.string().describe('The first thing to check to confirm or reject it.'),
  confidence: z.enum(['high', 'medium', 'low']),
});
export type Hypothesis = z.infer<typeof Hypothesis>;

/** The parse call the code needs; the SDK client in production, a fake in tests and evals. */
export interface Llm {
  parse<T>(req: {
    model: string;
    system: string;
    user: string;
    schema: z.ZodType<T>;
    effort: 'low' | 'medium' | 'high';
    /** Thinking is on for these models and counts against it: leave room, or the answer is cut off. */
    maxTokens: number;
  }): Promise<{ value: T | undefined; usage: { input: number; output: number }; ms: number }>;
}

/** The Anthropic SDK behind the Llm interface. Credentials: ANTHROPIC_API_KEY or an `ant auth login` profile. */
export async function anthropicLlm(cfg: AiConfig = {}): Promise<Llm> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const { zodOutputFormat } = await import('@anthropic-ai/sdk/helpers/zod');
  const client = new Anthropic({ timeout: cfg.timeoutMs ?? 90_000, maxRetries: 1 });
  return {
    async parse({ model, system, user, schema, effort, maxTokens }) {
      const started = Date.now();
      const res = await client.messages.parse({
        model,
        max_tokens: maxTokens,
        system,
        output_config: { effort, format: zodOutputFormat(schema) },
        messages: [{ role: 'user', content: user }],
      });
      // A refusal or a cut-off answer has no parsed output: the caller shows nothing rather than half a text.
      const value = res.stop_reason === 'end_turn' ? (res.parsed_output ?? undefined) : undefined;
      return { value: value as never, usage: { input: res.usage.input_tokens, output: res.usage.output_tokens }, ms: Date.now() - started };
    },
  };
}

// The system prompts stay byte-for-byte the same between calls (stable prefix for caching).
const EXPLAIN_SYSTEM = `You explain one card of a developer's inbox (Dev Inbox). The card was put in its bucket by fixed rules; do not second-guess the bucket.
Use only the facts in the card. Do not invent people, times, links or system state. If the facts do not support an answer, say "I don't know".
Write for a senior developer: short, plain sentences, no filler.`;

const HEALTH_SYSTEM = `You help a developer after a deploy. Fixed rules already decided that the service has a problem; your job is a hypothesis about the cause, not a verdict.
Use only the findings given: metrics before and after the deploy, new error lines, new Sentry issues, and the change title. Quote the findings you rely on.
Do not invent files, functions or numbers. If the findings do not point to a cause, say so and give the first thing to check. Never recommend an action that changes systems; a rollback is the developer's decision.`;

/** The card as text: summary lines only, masked. */
export function cardFacts(card: Card, now: Date): string {
  const lines = [
    `Bucket rule: ${card.verdict.ruleId} (${card.verdict.bucket})`,
    `Reason shown: ${card.verdict.reason}`,
    `Title: ${card.title}`,
    ...card.items.map(({ item }) => {
      const age = Math.round((now.getTime() - Date.parse(item.waiting?.since ?? item.createdAt)) / 60_000);
      const parts = [
        `${item.kind} from ${item.source}`,
        item.ref ? `ref ${item.ref}` : '',
        item.status ? `status ${item.status}` : '',
        item.waiting ? `${item.waiting.who} waits for ${item.waiting.for}` : '',
        item.mr?.files !== undefined ? `${item.mr.files} files` : '',
        item.mr?.ci ? `CI ${item.mr.ci}` : '',
        item.mr?.agent ? `made by ${item.mr.agent}` : '',
        item.session ? `agent ${item.session.state}${item.session.detail ? `: ${item.session.detail}` : ''}` : '',
        item.deploy?.app ? `app ${item.deploy.app.name} ${item.deploy.app.health}/${item.deploy.app.sync}` : '',
        item.health ? `health ${item.health.state}: ${item.health.summary}` : '',
        `${age} min old`,
      ].filter(Boolean);
      return `- ${parts.join(', ')}`;
    }),
  ];
  return maskSecrets(lines.join('\n'));
}

export function healthFacts(c: HealthCheck): string {
  const lines = [
    `Change: ${c.title}${c.changedFiles !== undefined ? ` (${c.changedFiles} files changed)` : ''}`,
    `Runs on: ${c.target}, deployed ${c.deployedAt}`,
    'Findings:',
    ...c.findings.map((f) => `- [${f.severity}] ${f.text}`),
  ];
  return maskSecrets(lines.join('\n'));
}

export async function explainCard(llm: Llm, card: Card, now: Date, cfg: AiConfig = {}) {
  return llm.parse({ model: cfg.models?.explain ?? DEFAULT_MODELS.explain, system: EXPLAIN_SYSTEM, user: cardFacts(card, now), schema: Explanation, effort: 'low', maxTokens: 8000 });
}

export async function healthHypothesis(llm: Llm, check: HealthCheck, cfg: AiConfig = {}) {
  return llm.parse({ model: cfg.models?.health ?? DEFAULT_MODELS.health, system: HEALTH_SYSTEM, user: healthFacts(check), schema: Hypothesis, effort: 'medium', maxTokens: 16000 });
}
