import { basename } from 'node:path';
import type { SessionUpdate } from '../store/sqlite.js';

/**
 * Turns a coding agent's hook payload into a session update. Pure, so it is easy to test,
 * and defensive: unknown events and fields are ignored, never fatal (a hook must not break the agent).
 *
 * Claude Code: JSON on stdin; see https://code.claude.com/docs/en/hooks
 * Codex: `notify` passes one JSON argument; only `agent-turn-complete` is documented.
 */
export type HookAction =
  /** `unlessStopped`: skip when the stored session is already done or failed. */
  | { kind: 'update'; update: SessionUpdate; unlessStopped?: boolean }
  | { kind: 'end'; id: string }
  | { kind: 'ignore'; why: string };

const clip = (s: unknown, n = 140) => (typeof s === 'string' && s.trim() ? s.replace(/\s+/g, ' ').trim().slice(0, n) : undefined);

export const fromClaudeHook = (payload: Record<string, unknown>): HookAction => fromAgentHook(payload, 'claude-code');

/**
 * Claude Code and Codex hooks share the event names and the payload basics
 * (session_id, cwd, hook_event_name, tool_name, last_assistant_message), so one mapping serves both.
 */
export function fromAgentHook(payload: Record<string, unknown>, tool: 'claude-code' | 'codex'): HookAction {
  const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined;
  if (!sessionId) return { kind: 'ignore', why: 'no session_id' };
  const id = `${tool}:${sessionId}`;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
  const name = tool === 'codex' ? 'Codex' : 'Claude Code';
  const base = { id, kind: 'agent' as const, tool, cwd, title: clip(payload.session_title, 80) ?? (cwd ? basename(cwd) : name) };
  const event = String(payload.hook_event_name ?? '');

  switch (event) {
    case 'UserPromptSubmit':
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionDenied':
    case 'SubagentStart':
    case 'SubagentStop':
      // A denied permission or a failed tool does not stop the agent: it keeps working.
      return { kind: 'update', update: { ...base, state: 'working' } };
    case 'PermissionRequest':
      return {
        kind: 'update',
        update: { ...base, state: 'waiting', waitingFor: 'permission', detail: payload.tool_name ? `Permission to use ${String(payload.tool_name)}` : 'Permission needed' },
      };
    case 'Notification': {
      const type = String(payload.notification_type ?? '');
      if (type === 'permission_prompt') return { kind: 'update', update: { ...base, state: 'waiting', waitingFor: 'permission', detail: clip(payload.message) } };
      // idle_prompt comes about a minute after a turn ends: it repeats "done", it is not a new question.
      if (type === 'idle_prompt') return { kind: 'update', update: { ...base, state: 'waiting', waitingFor: 'input', detail: clip(payload.message) }, unlessStopped: true };
      if (['agent_needs_input', 'elicitation_dialog', 'elicitation_url_dialog'].includes(type))
        return { kind: 'update', update: { ...base, state: 'waiting', waitingFor: 'input', detail: clip(payload.message) } };
      // Background sessions (agent view) report completion as a notification, not always as Stop.
      if (type === 'agent_completed') return { kind: 'update', update: { ...base, state: 'done', detail: clip(payload.message) } };
      return { kind: 'ignore', why: `notification ${type || 'without type'}` };
    }
    case 'Stop':
      return { kind: 'update', update: { ...base, state: 'done', detail: clip(payload.last_assistant_message) } };
    case 'StopFailure':
      // The turn ended with an error (API error, quota…): the agent stopped and needs you.
      return { kind: 'update', update: { ...base, state: 'failed', detail: clip(payload.error ?? payload.message ?? payload.reason) ?? 'Stopped with an error' } };
    case 'Interrupt':
      // You interrupted it, so you are at that terminal: not "working" any more, but nothing to alert.
      return { kind: 'update', update: { ...base, state: 'done', detail: 'Interrupted' } };
    case 'SessionEnd':
      return { kind: 'end', id };
    default:
      return { kind: 'ignore', why: `event ${event || 'unknown'}` };
  }
}

export function fromCodexNotify(payload: Record<string, unknown>): HookAction {
  if (payload.type !== 'agent-turn-complete') return { kind: 'ignore', why: `codex ${String(payload.type ?? 'unknown')}` };
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
  const thread = typeof payload['thread-id'] === 'string' ? payload['thread-id'] : cwd;
  if (!thread) return { kind: 'ignore', why: 'no thread-id or cwd' };
  return {
    kind: 'update',
    update: {
      id: `codex:${thread}`,
      kind: 'agent',
      tool: 'codex',
      cwd,
      title: cwd ? basename(cwd) : 'Codex',
      state: 'done',
      detail: clip(payload['last-assistant-message']),
    },
  };
}
