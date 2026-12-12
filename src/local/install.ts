/**
 * Pure edits of agent settings, used by `dev-inbox init` after the user says yes.
 * Each function adds only what is missing and never removes or rewrites what is there.
 */
export const CLAUDE_HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'SessionEnd'] as const;

type HookEntry = { matcher?: string; hooks?: { type?: string; command?: string }[] };
export type ClaudeSettings = Record<string, unknown> & { hooks?: Record<string, HookEntry[]>; statusLine?: unknown };

const isOurs = (command: unknown) => typeof command === 'string' && /dev-inbox|cli\.(js|tsx)/.test(command) && command.includes('hook claude');

export function hasClaudeHooks(settings: ClaudeSettings): boolean {
  return CLAUDE_HOOK_EVENTS.every((e) => (settings.hooks?.[e] ?? []).some((entry) => entry.hooks?.some((h) => isOurs(h.command))));
}

/** Adds the Dev Inbox hook to each event that does not have it yet. Returns the events it added. */
export function addClaudeHooks(settings: ClaudeSettings, command: string): { settings: ClaudeSettings; added: string[] } {
  const hooks: Record<string, HookEntry[]> = { ...(settings.hooks ?? {}) };
  const added: string[] = [];
  for (const event of CLAUDE_HOOK_EVENTS) {
    const list = [...(hooks[event] ?? [])];
    if (list.some((entry) => entry.hooks?.some((h) => isOurs(h.command)))) continue;
    list.push({ hooks: [{ type: 'command', command }] });
    hooks[event] = list;
    added.push(event);
  }
  return { settings: { ...settings, hooks }, added };
}

/** Sets the status line only when none is set: an existing one belongs to the user. */
export function addStatusLine(settings: ClaudeSettings, command: string): { settings: ClaudeSettings; added: boolean } {
  if (settings.statusLine) return { settings, added: false };
  return { settings: { ...settings, statusLine: { type: 'command', command } }, added: true };
}

export const hasStatusLine = (settings: ClaudeSettings) => JSON.stringify(settings.statusLine ?? '').includes(' status');

/** Codex reads one top-level `notify`. Insert it before the first [table]; keep an existing one. */
export function addCodexNotify(toml: string, argv: string[]): { toml: string; added: boolean; conflict: boolean } {
  if (/^\s*notify\s*=/m.test(toml)) return { toml, added: false, conflict: !hasCodexNotify(toml) };
  const line = `notify = ${JSON.stringify(argv)}`;
  const lines = toml.split('\n');
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  if (firstTable < 0) return { toml: `${toml.replace(/\n*$/, '')}${toml.trim() ? '\n' : ''}${line}\n`, added: true, conflict: false };
  lines.splice(firstTable, 0, line, '');
  return { toml: lines.join('\n'), added: true, conflict: false };
}

export const hasCodexNotify = (toml: string) => /^\s*notify\s*=.*hook["', ]+codex/m.test(toml);
