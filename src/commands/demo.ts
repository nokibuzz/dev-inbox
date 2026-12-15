import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';

/**
 * `dev-inbox demo`: a one-minute preview of the local features (agents, jobs, focus, status line).
 * Everything is SYNTHETIC and lives in a temporary DEV_INBOX_HOME, so your real inbox is untouched.
 * The fake events go through the same hook mapping as real Claude Code and Codex events.
 */
interface Step {
  at: number;
  say: string;
  run: (s: Steps) => void;
}
type Steps = {
  claude: (session: string, cwd: string, payload: Record<string, unknown>) => void;
  codex: (cwd: string, message: string) => void;
  job: (id: string, state: 'working' | 'done' | 'failed', exitCode?: number) => void;
  focus: (minutes: number) => void;
};

export const DEMO_STEPS: Step[] = [
  { at: 0, say: 'Claude Code starts work in payments-api', run: (s) => s.claude('demo-a', '/work/payments-api', { hook_event_name: 'UserPromptSubmit' }) },
  { at: 2, say: 'A second Claude Code session starts in infra', run: (s) => s.claude('demo-b', '/work/infra', { hook_event_name: 'PreToolUse', tool_name: 'Edit' }) },
  { at: 4, say: '`npm test` starts through dev-inbox run', run: (s) => s.job('demo-job', 'working') },
  {
    at: 8,
    say: 'Claude in payments-api asks for permission → NOW + desktop alert',
    run: (s) => s.claude('demo-a', '/work/payments-api', { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }),
  },
  { at: 14, say: '`npm test` fails → NOW', run: (s) => s.job('demo-job', 'failed', 1) },
  {
    at: 20,
    say: 'Claude in infra finishes → TODAY "your turn"',
    run: (s) => s.claude('demo-b', '/work/infra', { hook_event_name: 'Stop', last_assistant_message: 'Network policy refactored. 14 files changed, all tests pass.' }),
  },
  { at: 26, say: 'Codex in web-app finishes a turn', run: (s) => s.codex('/work/web-app', 'Added the p99 latency panel. Ready for review.') },
  { at: 32, say: 'You approve the permission: Claude works again (card goes away)', run: (s) => s.claude('demo-a', '/work/payments-api', { hook_event_name: 'PostToolUse', tool_name: 'Bash' }) },
  { at: 38, say: 'Focus starts for 2 minutes: TODAY and DIGEST wait', run: (s) => s.focus(2) },
];

export async function demoCommand(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'dev-inbox-demo-'));
  process.env.DEV_INBOX_HOME = home;
  // The demo shows synthetic agents only: your real Claude Code sessions stay out of it.
  process.env.DEV_INBOX_FEATURE_DISCOVER = 'off';

  console.log(`\nDev Inbox demo · about 40 seconds · all data is SYNTHETIC
Home for this demo: ${home} (your real inbox is not touched)

What happens:`);
  for (const s of DEMO_STEPS) console.log(`  ${String(s.at).padStart(2)}s  ${s.say}`);
  console.log(`\nWatch the agent lines at the top and the NOW and TODAY groups. Keys work as usual (? help, q quit).
While it runs, try in another terminal:
  DEV_INBOX_HOME=${home} node ${process.argv[1]} status`);
  if (stdin.isTTY) {
    const rl = createInterface({ input: stdin, output: stdout });
    await rl.question('\nPress Enter to start. ');
    rl.close();
  }

  const { openLocal } = await import('./common.js');
  const { fromClaudeHook, fromCodexNotify } = await import('../local/hook.js');
  const local = await openLocal();
  const apply = (a: ReturnType<typeof fromClaudeHook>) => {
    if (a.kind === 'update') local.upsertSession(a.update, new Date());
    if (a.kind === 'end') local.endSession(a.id);
  };
  const steps: Steps = {
    claude: (session, cwd, payload) => apply(fromClaudeHook({ session_id: session, cwd, ...payload })),
    codex: (cwd, message) => apply(fromCodexNotify({ type: 'agent-turn-complete', 'thread-id': 'demo-codex', cwd, 'last-assistant-message': message })),
    job: (id, state, exitCode) =>
      local.upsertSession({ id: `run:${id}`, kind: 'job', tool: 'run', title: 'npm test', cwd: '/work/payments-api', command: 'npm test', state, exitCode }, new Date()),
    focus: (minutes) => local.setFocus({ startedAt: new Date().toISOString(), until: new Date(Date.now() + minutes * 60_000).toISOString() }),
  };
  const timers = DEMO_STEPS.map((s) => setTimeout(() => s.run(steps), s.at * 1000));

  const { loadConfig } = await import('../config.js');
  const { tuiCommand } = await import('./tui.js');
  await tuiCommand(await loadConfig(undefined, { demo: true }), { once: false, now: () => new Date(), guide: 'never' });
  timers.forEach(clearTimeout);
  local.close();
  console.log(`Demo finished. Its data stays in ${home} until your system cleans temp files.`);
}
