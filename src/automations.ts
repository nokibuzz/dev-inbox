import { spawn } from 'node:child_process';
import type { Bucket } from './core/rules.js';
import type { Card } from './core/triage.js';

/**
 * Run your own command when a card appears, the way terminal multiplexers let scripts react to events.
 * Opt-in: only from your config file. The command is an argv array (no shell), and card data reaches it
 * only through environment variables, so a ticket title can never become part of a command line.
 *
 * Triggers: "now", "today", "digest", "rule:<rule id>", "kind:<item kind>".
 */
export interface Automation {
  on: string;
  run: string[];
}

export interface NewCard {
  card: Card;
  bucket: Bucket;
}

export function matches(trigger: string, { card, bucket }: NewCard): boolean {
  if (trigger === bucket) return true;
  if (trigger.startsWith('rule:')) return card.verdict.ruleId === trigger.slice(5);
  if (trigger.startsWith('kind:')) return card.lead.kind === trigger.slice(5);
  return false;
}

export function cardEnv({ card, bucket }: NewCard): Record<string, string> {
  return {
    DEV_INBOX_BUCKET: bucket,
    DEV_INBOX_RULE: card.verdict.ruleId,
    DEV_INBOX_KIND: card.lead.kind,
    DEV_INBOX_REASON: card.verdict.reason,
    DEV_INBOX_TITLE: card.title,
    DEV_INBOX_REF: card.lead.ref ?? '',
    DEV_INBOX_URL: card.lead.url ?? '',
    DEV_INBOX_CARD_ID: card.id,
  };
}

/**
 * `claim` (optional) returns false when another Dev Inbox process already ran this automation for this
 * card, so the TUI and the daemon never run it twice.
 */
export function runAutomations(automations: Automation[], cards: NewCard[], spawnFn: typeof spawn = spawn, claim?: (key: string) => boolean): number {
  let started = 0;
  for (const c of cards) {
    for (const [i, a] of automations.entries()) {
      if (!matches(a.on, c) || !Array.isArray(a.run) || a.run.length === 0) continue;
      if (claim && !claim(`automation:${i}:${c.card.id}:${c.card.verdict.ruleId}`)) continue;
      const [cmd, ...args] = a.run;
      try {
        spawnFn(cmd!, args, { stdio: 'ignore', detached: true, shell: false, env: { ...process.env, ...cardEnv(c) } })
          .on('error', () => {})
          .unref();
        started++;
      } catch {
        // A broken automation must not take the inbox down.
      }
    }
  }
  return started;
}
