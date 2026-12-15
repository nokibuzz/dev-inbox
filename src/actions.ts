import { spawn } from 'node:child_process';
import { cardEnv, matches, type NewCard } from './automations.js';

/**
 * Your own commands in the command palette, run on the selected card:
 * { "name": "Grafana", "run": ["open", "https://grafana.example.com/d/app?var-app={project}"], "when": "kind:deploy" }
 * `run` is an argv array (no shell). Placeholders {url} {ref} {title} {project} {id} {cwd} are replaced inside
 * arguments; the same data is in DEV_INBOX_* environment variables.
 */
export interface CustomAction {
  name: string;
  run: string[];
  /** Same triggers as automations: "now", "today", "digest", "rule:<id>", "kind:<kind>". Default: every card. */
  when?: string;
}

const PLACEHOLDER = /\{(url|ref|title|project|id|cwd)\}/g;

export function actionArgv(action: CustomAction, c: NewCard): string[] {
  const values: Record<string, string> = {
    url: c.card.lead.url ?? '',
    ref: c.card.lead.ref ?? '',
    title: c.card.title,
    project: c.card.lead.project ?? '',
    id: c.card.id,
    cwd: c.card.lead.session?.cwd ?? '',
  };
  return action.run.map((arg) => arg.replace(PLACEHOLDER, (_m, k: string) => values[k] ?? ''));
}

export const actionApplies = (action: CustomAction, c: NewCard) => !action.when || matches(action.when, c);

export function runCustomAction(action: CustomAction, c: NewCard, spawnFn: typeof spawn = spawn): boolean {
  const [cmd, ...args] = actionArgv(action, c);
  if (!cmd) return false;
  try {
    spawnFn(cmd, args, { stdio: 'ignore', detached: true, shell: false, env: { ...process.env, ...cardEnv(c) } })
      .on('error', () => {})
      .unref();
    return true;
  } catch {
    return false;
  }
}

/** Copies text with the platform's clipboard tool. */
export function copyText(text: string, spawnFn: typeof spawn = spawn): boolean {
  const [cmd, ...args] =
    process.platform === 'darwin' ? ['pbcopy'] : process.platform === 'win32' ? ['clip'] : process.env.WAYLAND_DISPLAY ? ['wl-copy'] : ['xclip', '-selection', 'clipboard'];
  try {
    const child = spawnFn(cmd!, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {});
    child.stdin?.end(text);
    return true;
  } catch {
    return false;
  }
}
