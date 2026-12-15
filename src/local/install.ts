/**
 * Pure edits of agent settings, used by `dev-inbox init` after the user says yes.
 * Each function adds only what is missing and never removes or rewrites what is there.
 */
export const CLAUDE_HOOK_EVENTS = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'PermissionDenied',
  'Notification',
  'Stop',
  'StopFailure',
  'Interrupt',
  'SessionEnd',
] as const;

type HookEntry = { matcher?: string; hooks?: { type?: string; command?: string }[] };
export type HookSettings = Record<string, unknown> & { hooks?: Record<string, HookEntry[]> };
export type ClaudeSettings = HookSettings & { statusLine?: unknown };

/** The events every Claude Code with hooks knows. The others came later (seen in 2.1.346). */
export const CLAUDE_BASE_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'SessionEnd'] as const;
/** Oldest version we trust with the newer events: the release that added agent view (2.1.139). Unverified per event. */
export const CLAUDE_NEW_EVENTS_SINCE = [2, 1, 139] as const;

export function claudeEventsFor(version: string | undefined): readonly string[] {
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')?.slice(1).map(Number);
  if (!v) return CLAUDE_BASE_EVENTS;
  for (let i = 0; i < 3; i++) if (v[i]! !== CLAUDE_NEW_EVENTS_SINCE[i]) return v[i]! > CLAUDE_NEW_EVENTS_SINCE[i]! ? CLAUDE_HOOK_EVENTS : CLAUDE_BASE_EVENTS;
  return CLAUDE_HOOK_EVENTS;
}

/** Codex hooks (~/.codex/hooks.json) use the same shape and event names as Claude Code. */
export const CODEX_HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd'] as const;

const isOurs = (command: unknown, tool: 'claude' | 'codex') =>
  typeof command === 'string' && /dev-inbox|cli\.(js|tsx)/.test(command) && command.includes(`hook ${tool}`);

function missingHooks(settings: HookSettings, events: readonly string[], tool: 'claude' | 'codex'): string[] {
  return events.filter((e) => !(settings.hooks?.[e] ?? []).some((entry) => entry.hooks?.some((h) => isOurs(h.command, tool))));
}

function addHooks(settings: HookSettings, command: string, events: readonly string[], tool: 'claude' | 'codex'): { settings: HookSettings; added: string[] } {
  const hooks: Record<string, HookEntry[]> = { ...(settings.hooks ?? {}) };
  const added = missingHooks(settings, events, tool);
  for (const event of added) hooks[event] = [...(hooks[event] ?? []), { hooks: [{ type: 'command', command }] }];
  return { settings: { ...settings, hooks }, added };
}

/** The Dev Inbox hook commands in the settings, without duplicates. */
export function ourHookCommands(settings: HookSettings, tool: 'claude' | 'codex'): string[] {
  const found = new Set<string>();
  for (const entries of Object.values(settings.hooks ?? {})) for (const e of entries) for (const h of e.hooks ?? []) if (isOurs(h.command, tool)) found.add(h.command!);
  return [...found];
}

/** Points every Dev Inbox hook at `command` (node or the repo moved, nvm upgraded). Other hooks stay. */
export function updateHookCommand(settings: HookSettings, command: string, tool: 'claude' | 'codex'): HookSettings {
  const hooks = Object.fromEntries(
    Object.entries(settings.hooks ?? {}).map(([event, entries]) => [
      event,
      entries.map((e) => ({ ...e, hooks: e.hooks?.map((h) => (isOurs(h.command, tool) ? { ...h, command } : h)) })),
    ]),
  );
  return { ...settings, hooks };
}

/** Absolute paths in a hook command that do not exist any more. */
export function missingPaths(command: string, exists: (p: string) => boolean): string[] {
  const tokens = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return tokens.map((t) => t.replace(/^["']|["']$/g, '')).filter((t) => t.startsWith('/') && !exists(t));
}

/** Events that still miss the Dev Inbox hook, e.g. events added in a newer Dev Inbox version. */
export const missingClaudeHooks = (settings: ClaudeSettings, events: readonly string[] = CLAUDE_HOOK_EVENTS) => missingHooks(settings, events, 'claude');
export const hasClaudeHooks = (settings: ClaudeSettings) => missingClaudeHooks(settings).length === 0;
/** Adds the Dev Inbox hook to each event that does not have it yet. Returns the events it added. */
export const addClaudeHooks = (settings: ClaudeSettings, command: string, events: readonly string[] = CLAUDE_HOOK_EVENTS) =>
  addHooks(settings, command, events, 'claude') as { settings: ClaudeSettings; added: string[] };

export const missingCodexHooks = (settings: HookSettings) => missingHooks(settings, CODEX_HOOK_EVENTS, 'codex');
export const hasCodexHooks = (settings: HookSettings) => missingCodexHooks(settings).length === 0;
export const addCodexHooks = (settings: HookSettings, command: string) => addHooks(settings, command, CODEX_HOOK_EVENTS, 'codex');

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
