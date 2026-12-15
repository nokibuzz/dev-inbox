import { spawnSync } from 'node:child_process';
import type { JumpPlan } from './location.js';

export type Runner = (argv: string[]) => boolean;

const defaultRunner: Runner = (argv) => spawnSync(argv[0]!, argv.slice(1), { stdio: 'ignore', timeout: 3000 }).status === 0;

/**
 * Runs a jump plan. Earlier steps may fail on purpose (e.g. tmux switch-client when no client is attached),
 * so only the last command decides success.
 */
export function runJump(plan: JumpPlan, run: Runner = defaultRunner): boolean {
  let ok = false;
  for (const argv of plan.commands) ok = run(argv);
  return ok;
}
