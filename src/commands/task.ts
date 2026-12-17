import { formatTask, TaskList, type TaskInput } from '../local/tasks.js';
import { openLocal } from './common.js';

const USAGE = `usage:
  dev-inbox task add <title> [--priority P1-P4] [--severity low|medium|high|critical]
                     [--due 2026-12-19|"2026-12-19 17:00"|today|tomorrow|17:00|+3d|+2h|+30m]
                     [--goal text] [--link https://…] [--description text]
  dev-inbox task edit <id> [the same options; "" clears one]
  dev-inbox task done <id> [--undo]
  dev-inbox task rm <id>
  dev-inbox task list [--all] [--json]
  dev-inbox task show <id> --json
  add/edit --stdin: read the fields as JSON (what ViperTerm sends). --json: answer as JSON.`;

const FLAGS = ['priority', 'severity', 'due', 'goal', 'link', 'description', 'title'] as const;

/** Flags to fields. Unknown flags are an error, so a typo never saves a half task. */
export function parseTaskArgs(args: string[]): { input: TaskInput; rest: string[] } | { error: string } {
  const input: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json' || a === '--stdin' || a === '--all' || a === '--undo') continue;
    if (a.startsWith('--')) {
      const [name, inline] = a.slice(2).split('=', 2) as [string, string | undefined];
      if (!(FLAGS as readonly string[]).includes(name)) return { error: `unknown option --${name}` };
      const value = inline ?? args[++i];
      if (value === undefined) return { error: `--${name} needs a value` };
      input[name] = value;
    } else rest.push(a);
  }
  return { input: input as TaskInput, rest };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function taskCommand(args: string[], now: Date): Promise<number> {
  const [sub, ...more] = args;
  const json = args.includes('--json');
  const out = (ok: boolean, body: Record<string, unknown>, text: string) => {
    if (json) console.log(JSON.stringify({ ok, ...body }));
    else (ok ? console.log : console.error)(text);
    return ok ? 0 : 1;
  };
  if (!sub || !['add', 'edit', 'done', 'rm', 'remove', 'list', 'ls', 'show'].includes(sub)) {
    console.error(USAGE);
    return 2;
  }
  const parsed = parseTaskArgs(more);
  if ('error' in parsed) return out(false, { error: parsed.error }, `${parsed.error}\n\n${USAGE}`);
  let input = parsed.input;
  if (args.includes('--stdin')) {
    try {
      const body = JSON.parse(await readStdin()) as Record<string, unknown>;
      input = { ...input, ...body } as TaskInput;
    } catch {
      return out(false, { error: 'stdin is not JSON' }, 'stdin is not JSON');
    }
  }
  const local = await openLocal();
  try {
    const tasks = new TaskList(local);
    switch (sub) {
      case 'add': {
        if (input.title === undefined && parsed.rest.length) input.title = parsed.rest.join(' ');
        const r = tasks.add(input, now);
        return 'error' in r ? out(false, { error: r.error }, r.error) : out(true, { task: r.task }, `Added ${formatTask(r.task, now)}`);
      }
      case 'edit': {
        const id = parsed.rest[0];
        if (!id) return out(false, { error: 'which task? dev-inbox task edit <id>' }, USAGE);
        const r = tasks.update(id, input, now);
        return 'error' in r ? out(false, { error: r.error }, r.error) : out(true, { task: r.task }, `Saved ${formatTask(r.task, now)}`);
      }
      case 'done': {
        const t = parsed.rest[0] ? tasks.done(parsed.rest[0], now, args.includes('--undo')) : undefined;
        return t ? out(true, { task: t }, `${t.doneAt ? 'Done' : 'Open again'}: ${t.title}`) : out(false, { error: `no task ${parsed.rest[0] ?? ''}`.trim() }, `no task ${parsed.rest[0] ?? ''}`);
      }
      case 'rm':
      case 'remove': {
        const t = parsed.rest[0] ? tasks.remove(parsed.rest[0], now) : undefined;
        return t ? out(true, { task: t }, `Removed: ${t.title}`) : out(false, { error: `no task ${parsed.rest[0] ?? ''}`.trim() }, `no task ${parsed.rest[0] ?? ''}`);
      }
      case 'show': {
        const t = parsed.rest[0] ? tasks.find(parsed.rest[0]) : undefined;
        return t ? out(true, { task: t }, formatTask(t, now)) : out(false, { error: `no task ${parsed.rest[0] ?? ''}`.trim() }, `no task ${parsed.rest[0] ?? ''}`);
      }
      default: {
        const list = args.includes('--all') ? tasks.all() : tasks.open();
        if (json) console.log(JSON.stringify({ ok: true, tasks: list }));
        else console.log(list.length ? list.map((t) => formatTask(t, now)).join('\n') : 'No open tasks. Add one: dev-inbox task add "Write the payments runbook" --due tomorrow --priority P2');
        return 0;
      }
    }
  } finally {
    local.close();
  }
}
