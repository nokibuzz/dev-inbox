import { readFileSync } from 'node:fs';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { devInboxHome } from '../config.js';
import { fromClaudeHook, fromCodexNotify, type HookAction } from '../local/hook.js';
import { captureLocation } from '../local/location.js';
import { openLocal } from './common.js';

/**
 * `dev-inbox hook claude` (stdin JSON) or `dev-inbox hook codex '<json>'`.
 * Prints nothing and always exits 0: stdout of some Claude Code hooks goes into the model's context,
 * and a failing hook must never get in the agent's way. Problems go to ~/.dev-inbox/hook.log.
 */
export async function hookCommand(args: string[]): Promise<void> {
  const [tool, arg] = args;
  try {
    let action: HookAction;
    if (tool === 'claude') action = fromClaudeHook(JSON.parse(readFileSync(0, 'utf8') || '{}') as Record<string, unknown>);
    else if (tool === 'codex') action = fromCodexNotify(JSON.parse(arg ?? args.at(-1) ?? '{}') as Record<string, unknown>);
    else action = { kind: 'ignore', why: `unknown tool ${tool ?? ''}` };
    if (action.kind === 'ignore') return;
    const store = await openLocal();
    if (action.kind === 'end') store.endSession(action.id);
    else store.upsertSession({ ...action.update, location: captureLocation(process.env) }, new Date());
    store.close();
  } catch (err) {
    try {
      appendFileSync(join(devInboxHome(), 'hook.log'), `${new Date().toISOString()} ${tool ?? '?'}: ${err instanceof Error ? err.message : String(err)}\n`);
    } catch {
      // Nowhere to log; stay silent.
    }
  }
}
