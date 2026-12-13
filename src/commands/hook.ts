import { readFileSync } from 'node:fs';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { devInboxHome } from '../config.js';
import { fromAgentHook, fromClaudeHook, fromCodexNotify, type HookAction } from '../local/hook.js';
import { captureLocation } from '../local/location.js';
import { maskSecrets } from '../mask.js';
import { openLocal } from './common.js';

/**
 * `dev-inbox hook claude` (stdin JSON), `dev-inbox hook codex` (Codex hooks, stdin JSON)
 * or `dev-inbox hook codex '<json>'` (the older Codex `notify` setting, JSON as the last argument).
 * Prints nothing and always exits 0: stdout of some Claude Code hooks goes into the model's context,
 * and a failing hook must never get in the agent's way. Problems go to ~/.dev-inbox/hook.log.
 */
export async function hookCommand(args: string[]): Promise<void> {
  const [tool] = args;
  try {
    let action: HookAction;
    if (tool === 'claude') action = fromClaudeHook(JSON.parse(readFileSync(0, 'utf8') || '{}') as Record<string, unknown>);
    else if (tool === 'codex') {
      const fromArg = args.slice(1).find((a) => a.trim().startsWith('{'));
      action = fromArg
        ? fromCodexNotify(JSON.parse(fromArg) as Record<string, unknown>)
        : fromAgentHook(JSON.parse(readFileSync(0, 'utf8') || '{}') as Record<string, unknown>, 'codex');
    }
    else action = { kind: 'ignore', why: `unknown tool ${tool ?? ''}` };
    if (action.kind === 'ignore') return;
    const store = await openLocal();
    const stored = action.kind === 'update' && action.unlessStopped ? store.sessions().find((s) => s.id === action.update.id) : undefined;
    if (action.kind === 'end') store.endSession(action.id);
    else if (stored && (stored.state === 'done' || stored.state === 'failed')) {
      // A reminder of a stop we already know about: keep "done" and its time.
    } else store.upsertSession({ ...action.update, detail: maskSecrets(action.update.detail), location: captureLocation(process.env) }, new Date());
    store.close();
  } catch (err) {
    try {
      appendFileSync(join(devInboxHome(), 'hook.log'), `${new Date().toISOString()} ${tool ?? '?'}: ${err instanceof Error ? err.message : String(err)}\n`);
    } catch {
      // Nowhere to log; stay silent.
    }
  }
}
