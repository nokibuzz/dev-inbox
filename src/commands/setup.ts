import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { devInboxHome } from '../config.js';
import { CLAUDE_HOOK_EVENTS, CODEX_HOOK_EVENTS } from '../local/install.js';
import { launchdPath, launchdPlist, startCommands, systemdPath, systemdUnit } from '../local/service.js';

/**
 * `dev-inbox setup <claude|codex|mcp|statusline|tmux|service|xbar>` prints the snippet to add. It never edits your files:
 * hooks run on every agent action, so you should see and place them yourself.
 */
export function selfCommand(): string {
  const entry = fileURLToPath(new URL(`../cli${import.meta.url.endsWith('.ts') ? '.tsx' : '.js'}`, import.meta.url));
  const fromSource = entry.endsWith('.tsx');
  return fromSource ? `npx --prefix ${JSON.stringify(entry.replace(/\/src\/cli\.tsx$/, ''))} tsx ${JSON.stringify(entry)}` : `${JSON.stringify(process.execPath)} ${JSON.stringify(entry)}`;
}

export function setupText(target: string | undefined, self = selfCommand()): string {
  const hook = `${self} hook claude`;
  const events = CLAUDE_HOOK_EVENTS;
  switch (target) {
    case 'claude':
      return [
        '# Add to ~/.claude/settings.json (merge with any "hooks" you already have).',
        '# The hook prints nothing, always exits 0, and writes only to ~/.dev-inbox/local.db.',
        JSON.stringify({ hooks: Object.fromEntries(events.map((e) => [e, [{ hooks: [{ type: 'command', command: hook }] }]])) }, null, 2),
        self.includes('tsx') ? '\n# Tip: run `npm run build` first; the built CLI starts much faster than tsx on every hook.' : '',
      ].join('\n');
    case 'codex':
      return [
        '# Merge into ~/.codex/hooks.json, then trust the hooks once in Codex with /hooks.',
        '# Codex then reports working, waiting for approval and done.',
        JSON.stringify({ hooks: Object.fromEntries(CODEX_HOOK_EVENTS.map((e) => [e, [{ hooks: [{ type: 'command', command: `${self} hook codex` }] }]])) }, null, 2),
        '',
        '# Older Codex without hooks: add this line to ~/.codex/config.toml instead (reports "turn done" only).',
        `notify = ${JSON.stringify([...splitCmd(self), 'hook', 'codex'])}`,
      ].join('\n');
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
    case 'service': {
      const argv = splitCmd(self);
      const env = process.env.DEV_INBOX_HOME ? { DEV_INBOX_HOME: process.env.DEV_INBOX_HOME } : undefined;
      const start = startCommands().map((c) => c.join(' '));
      if (process.platform === 'darwin')
        return [`# Save as ${launchdPath()}, then run:`, ...start.map((c) => `#   ${c}`), '# (or let `dev-inbox wizard` do it)', launchdPlist(argv, { logPath: join(devInboxHome(), 'daemon.log'), env })].join('\n');
      if (process.platform === 'linux') return [`# Save as ${systemdPath()}, then run:`, ...start.map((c) => `#   ${c}`), systemdUnit(argv, { env })].join('\n');
      return `# Run this at login with your system's scheduler:\n${self} daemon --quiet`;
    }
    case 'xbar':
    case 'swiftbar':
      return [
        '# Menu-bar line on macOS with SwiftBar (free) or xbar. Save as an executable script in its plugin folder,',
        '# for example ~/swiftbar/dev-inbox.10s.sh (refresh every 10 s):',
        '#!/bin/sh',
        `exec ${self} status --xbar`,
      ].join('\n');
    default:
      return 'usage: dev-inbox setup <claude|codex|mcp|statusline|tmux|service|xbar>';
  }
}

export function splitCmd(cmd: string): string[] {
  return [...cmd.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? (JSON.parse(`"${m[1]}"`) as string) : m[2]!));
}
