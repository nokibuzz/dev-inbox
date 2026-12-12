import { fileURLToPath } from 'node:url';

/**
 * `dev-inbox setup <claude|codex|mcp|statusline|tmux>` prints the snippet to add. It never edits your files:
 * hooks run on every agent action, so you should see and place them yourself.
 */
export function selfCommand(): string {
  const entry = fileURLToPath(new URL(`../cli${import.meta.url.endsWith('.ts') ? '.tsx' : '.js'}`, import.meta.url));
  const fromSource = entry.endsWith('.tsx');
  return fromSource ? `npx --prefix ${JSON.stringify(entry.replace(/\/src\/cli\.tsx$/, ''))} tsx ${JSON.stringify(entry)}` : `${JSON.stringify(process.execPath)} ${JSON.stringify(entry)}`;
}

export function setupText(target: string | undefined, self = selfCommand()): string {
  const hook = `${self} hook claude`;
  const events = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'SessionEnd'];
  switch (target) {
    case 'claude':
      return [
        '# Add to ~/.claude/settings.json (merge with any "hooks" you already have).',
        '# The hook prints nothing, always exits 0, and writes only to ~/.dev-inbox/local.db.',
        JSON.stringify({ hooks: Object.fromEntries(events.map((e) => [e, [{ hooks: [{ type: 'command', command: hook }] }]])) }, null, 2),
        self.includes('tsx') ? '\n# Tip: run `npm run build` first; the built CLI starts much faster than tsx on every hook.' : '',
      ].join('\n');
    case 'codex':
      return ['# Add to ~/.codex/config.toml. Codex reports only "turn complete", so Dev Inbox shows Codex as done or not.', `notify = ${JSON.stringify([...splitCmd(self), 'hook', 'codex'])}`].join('\n');
    case 'mcp':
      return ['# Let Claude Code ask Dev Inbox what needs you:', `claude mcp add dev-inbox -- ${self} mcp`].join('\n');
    case 'statusline':
      return ['# Claude Code status line, in ~/.claude/settings.json:', JSON.stringify({ statusLine: { type: 'command', command: `${self} status` } }, null, 2), '', `# tmux: set -g status-right '#(${self} status)'  (more: dev-inbox setup tmux)`].join('\n');
    case 'tmux':
      return [
        '# Add to ~/.tmux.conf, then: tmux source-file ~/.tmux.conf',
        `set -g status-right '#(${self} status)'`,
        'set -g status-interval 5',
        '# prefix + J: jump to the agent that waits longest (its pane comes to the front)',
        `bind-key J run-shell -b '${self} jump'`,
        '# prefix + I: the inbox in a popup',
        `bind-key I display-popup -E -w 90% -h 85% '${self}'`,
      ].join('\n');
    default:
      return 'usage: dev-inbox setup <claude|codex|mcp|statusline|tmux>';
  }
}

export function splitCmd(cmd: string): string[] {
  return [...cmd.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? (JSON.parse(`"${m[1]}"`) as string) : m[2]!));
}
