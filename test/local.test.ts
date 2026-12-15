import { CLAUDE_HOOK_EVENTS } from '../src/local/install.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { describe, expect, it } from 'vitest';
import { cardEnv, matches, runAutomations } from '../src/automations.js';
import { defaultConfig } from '../src/config.js';
import { focusActive, suggestFocus } from '../src/core/focus.js';
import { classify } from '../src/core/rules.js';
import { triage } from '../src/core/triage.js';
import { createInboxServer, renderInbox } from '../src/commands/mcp.js';
import { setupText } from '../src/commands/setup.js';
import { formatStatus } from '../src/commands/status.js';
import { fromClaudeHook, fromCodexNotify } from '../src/local/hook.js';
import { isLive, sessionItems, type SessionRow } from '../src/local/sessions.js';
import { SqliteStore } from '../src/store/sqlite.js';
import { toSnapshot } from '../src/store/snapshot.js';
import { applyState } from '../src/store/state.js';
import { hoursAgo, item, NOW } from './fixtures.js';

const ctx = { now: NOW, blockingHours: 24, meetingSoonMinutes: 15, deployStuckMinutes: 30 };
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const session = (p: Partial<SessionRow>): SessionRow => ({
  id: 's1',
  kind: 'agent',
  tool: 'claude-code',
  title: 'api',
  state: 'working',
  cwd: '/work/api',
  startedAt: minsAgo(30),
  since: minsAgo(5),
  updatedAt: minsAgo(1),
  ...p,
});

describe('agent hooks', () => {
  const base = { session_id: 'abc', cwd: '/work/api', transcript_path: '/x.jsonl' };

  it('maps the Claude Code lifecycle to working, waiting and done', () => {
    const state = (p: Record<string, unknown>) => {
      const a = fromClaudeHook({ ...base, ...p });
      return a.kind === 'update' ? [a.update.state, a.update.waitingFor] : [a.kind];
    };
    expect(state({ hook_event_name: 'UserPromptSubmit', prompt: 'secret prompt' })).toEqual(['working', undefined]);
    expect(state({ hook_event_name: 'PreToolUse', tool_name: 'Bash' })).toEqual(['working', undefined]);
    expect(state({ hook_event_name: 'PermissionRequest', tool_name: 'Bash' })).toEqual(['waiting', 'permission']);
    expect(state({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission' })).toEqual(['waiting', 'permission']);
    expect(state({ hook_event_name: 'Notification', notification_type: 'idle_prompt' })).toEqual(['waiting', 'input']);
    expect(state({ hook_event_name: 'Notification', notification_type: 'auth_success' })).toEqual(['ignore']);
    expect(state({ hook_event_name: 'Stop', last_assistant_message: 'All tests pass.' })).toEqual(['done', undefined]);
    expect(state({ hook_event_name: 'SessionEnd', reason: 'other' })).toEqual(['end']);
    expect(state({ hook_event_name: 'SomethingNew' })).toEqual(['ignore']);
    expect(fromClaudeHook({ hook_event_name: 'Stop' }).kind).toBe('ignore');
  });

  it('never stores the prompt, and clips long messages', () => {
    const a = fromClaudeHook({ ...base, hook_event_name: 'UserPromptSubmit', prompt: 'my secret prompt' });
    expect(JSON.stringify(a)).not.toContain('secret');
    const long = fromClaudeHook({ ...base, hook_event_name: 'Stop', last_assistant_message: 'x'.repeat(5000) });
    expect(long.kind === 'update' && long.update.detail!.length).toBe(140);
  });

  it('reads Codex turn-complete notifications', () => {
    const a = fromCodexNotify({ type: 'agent-turn-complete', 'thread-id': 't1', cwd: '/work/web', 'last-assistant-message': 'Done.' });
    expect(a).toMatchObject({ kind: 'update', update: { id: 'codex:t1', tool: 'codex', state: 'done', title: 'web' } });
    expect(fromCodexNotify({ type: 'other' }).kind).toBe('ignore');
  });
});

describe('sessions store', () => {
  it('moves `since` only when the state changes, and ends sessions', () => {
    const store = new SqliteStore(':memory:');
    const u = { id: 'a', kind: 'agent' as const, tool: 'claude-code', cwd: '/w/api', title: 'api' };
    store.upsertSession({ ...u, state: 'working' }, new Date(minsAgo(10)));
    store.upsertSession({ ...u, state: 'working' }, new Date(minsAgo(5)));
    expect(store.sessions()[0]?.since).toBe(minsAgo(10));
    store.upsertSession({ ...u, state: 'waiting', waitingFor: 'permission', detail: 'Bash' }, new Date(minsAgo(2)));
    const [s] = store.sessions();
    expect([s?.state, s?.waitingFor, s?.since, s?.startedAt]).toEqual(['waiting', 'permission', minsAgo(2), minsAgo(10)]);
    store.endSession('a');
    expect(store.sessions()).toEqual([]);
    store.setFocus({ startedAt: minsAgo(1), until: minsAgo(-30) });
    expect(store.focus()?.until).toBe(minsAgo(-30));
    store.setFocus(undefined);
    expect(store.focus()).toBeUndefined();
    store.close();
  });

  it('forgets stale sessions and jobs whose process is gone', () => {
    expect(isLive(session({ updatedAt: hoursAgo(7) }), NOW)).toBe(false);
    expect(isLive(session({ state: 'waiting', updatedAt: hoursAgo(7) }), NOW)).toBe(true);
    expect(isLive(session({ kind: 'job', pid: 999_999 }), NOW, () => false)).toBe(false);
    expect(isLive(session({ kind: 'job', pid: 1 }), NOW, () => true)).toBe(true);
  });
});

describe('agent and job rules', () => {
  const v = (s: Partial<SessionRow>) => {
    const [i] = sessionItems([session(s)]);
    return i ? classify(i, ctx) : undefined;
  };
  it('an agent waiting for permission is blocking you: now', () => {
    expect(v({ state: 'waiting', waitingFor: 'permission', since: minsAgo(4) })).toMatchObject({ bucket: 'now', reason: 'Claude Code in api needs your permission (4 min)' });
  });
  it('waiting for input or just finished: today; finished long ago: digest; working: not a card', () => {
    expect(v({ state: 'waiting', waitingFor: 'input' })?.bucket).toBe('today');
    expect(v({ state: 'done', since: minsAgo(20) })).toMatchObject({ bucket: 'today', reason: 'Claude Code finished in api, your turn (20 min ago)' });
    expect(v({ state: 'done', since: hoursAgo(5) })?.bucket).toBe('digest');
    expect(v({ state: 'working' })).toBeUndefined();
  });
  it('a failed job is news for an hour, then a today item', () => {
    const job = { kind: 'job' as const, tool: 'run', command: 'npm test', startedAt: minsAgo(9), state: 'failed' as const, exitCode: 1 };
    expect(v({ ...job, since: minsAgo(5) })).toMatchObject({ bucket: 'now', reason: '`npm test` failed (exit 1) after 4 min' });
    expect(v({ ...job, since: hoursAgo(3) })?.ruleId).toBe('job-failed-earlier');
    expect(v({ ...job, state: 'done', exitCode: 0, since: minsAgo(5) })).toMatchObject({ bucket: 'digest', reason: '`npm test` finished in 4 min' });
  });
});

describe('status line', () => {
  it('counts remote cards from the snapshot and live sessions, and says when data is stale', () => {
    const snapshot = { at: minsAgo(3), cards: [{ bucket: 'now', kind: 'review' }, { bucket: 'today', kind: 'mr' }, { bucket: 'now', kind: 'agent' }] };
    const line = formatStatus({
      now: NOW,
      snapshot,
      sessions: [session({ state: 'waiting', waitingFor: 'permission' }), session({ id: 's2', state: 'working' })],
      focus: { startedAt: minsAgo(10), until: minsAgo(-25) },
    });
    expect(line.text).toBe('▲2 now · 1 today · ◐ 1 agent waiting · ● 1 working · focus 25m');
    expect(formatStatus({ now: NOW, snapshot: { ...snapshot, at: minsAgo(40) }, sessions: [] }).text).toContain('stale 40m');
    expect(formatStatus({ now: NOW, sessions: [] }).text).toBe('▲0 now · run dev-inbox to poll');
  });
});

describe('focus', () => {
  const meeting = (minutesFromNow: number) => ({
    item: item({ id: `m${minutesFromNow}`, kind: 'meeting', title: 'Planning', meeting: { start: minsAgo(-minutesFromNow), end: minsAgo(-minutesFromNow - 30), attendees: [] } }),
    verdict: { bucket: 'today' as const, reason: '', ruleId: '', rank: 0 },
    related: [],
  });
  it('ends five minutes before the next meeting, unless that leaves too little', () => {
    expect(suggestFocus(NOW, [], 50).until.toISOString()).toBe(minsAgo(-50));
    expect(suggestFocus(NOW, [meeting(40)], 50)).toEqual({ until: new Date(minsAgo(-35)), capped: 'Planning' });
    expect(suggestFocus(NOW, [meeting(15)], 50).capped).toBeUndefined();
    expect(focusActive({ startedAt: minsAgo(5), until: minsAgo(-5) }, NOW)).toBe(true);
    expect(focusActive({ startedAt: minsAgo(60), until: minsAgo(5) }, NOW)).toBe(false);
  });
});

describe('automations', () => {
  const t = triage([item({ id: 'ci', kind: 'pipeline', mine: true, status: 'failed', ref: '$(rm -rf ~)', title: '"; rm -rf ~; "', keys: ['b'] })], NOW);
  const fresh = { card: t.buckets.now[0]!, bucket: 'now' as const };
  it('matches buckets, rules and kinds', () => {
    expect(['now', 'rule:my-ci-failed', 'kind:pipeline'].map((on) => matches(on, fresh))).toEqual([true, true, true]);
    expect(['today', 'rule:other', 'kind:mr'].map((on) => matches(on, fresh))).toEqual([false, false, false]);
  });
  it('passes card data only through env, never through argv or a shell', () => {
    const calls: Array<{ cmd: string; args: string[]; opts: { shell?: boolean; env?: Record<string, string> } }> = [];
    const fake = ((cmd: string, args: string[], opts: { shell?: boolean; env?: Record<string, string> }) => {
      calls.push({ cmd, args, opts });
      return { on: () => ({ unref: () => {} }) };
    }) as unknown as typeof import('node:child_process').spawn;
    expect(runAutomations([{ on: 'now', run: ['say', 'CI is red'] }, { on: 'today', run: ['nope'] }], [fresh], fake)).toBe(1);
    expect(calls[0]?.cmd).toBe('say');
    expect(calls[0]?.args).toEqual(['CI is red']);
    expect(calls[0]?.opts.shell).toBe(false);
    expect(calls[0]?.opts.env?.DEV_INBOX_TITLE).toBe('"; rm -rf ~; "');
    expect(cardEnv(fresh).DEV_INBOX_RULE).toBe('my-ci-failed');
  });
});

describe('MCP server mode', () => {
  const view = applyState(
    triage(
      [
        item({ id: 'ci', kind: 'pipeline', mine: true, status: 'failed', ref: 'me/x', url: 'https://gitlab.example.com/p/1', keys: ['b'] }),
        item({ id: 'r', kind: 'review', title: 'PAY-1: thing', waiting: { who: 'Ana', since: hoursAgo(2), for: 'review' }, keys: ['mr'] }),
        item({ id: 'm', kind: 'mention', author: 'Bo', keys: ['x'] }),
      ],
      NOW,
    ),
    [],
    NOW,
  );
  const snapshot = toSnapshot(view, new Date(minsAgo(3)), true);

  it('renders a short summary with reasons, refs and ids', () => {
    const text = renderInbox({ snapshot, sessions: [session({ state: 'waiting', waitingFor: 'permission' })], now: NOW, buckets: ['now', 'today'], limit: 10 });
    expect(text).toContain('Dev Inbox (SYNTHETIC DATA) · snapshot 3 min old · 1 now, 1 today, 1 digest');
    expect(text).toContain('- Your pipeline failed on me/x: ');
    expect(text).toContain('Ana is waiting for your review (2h)');
    expect(text).not.toContain('Bo mentioned you');
    expect(text).toContain('Claude Code in api: waiting (permission)');
    expect(renderInbox({ sessions: [], now: NOW, buckets: ['now'], limit: 5 })).toMatch(/no snapshot yet/);
  });

  it('serves get_inbox, get_card and report_status over MCP', async () => {
    const local = new SqliteStore(':memory:');
    const state = new SqliteStore(':memory:');
    state.saveSnapshot(snapshot);
    const server = createInboxServer(defaultConfig(), local, state, '/work/api');
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const client = new Client({ name: 'test-agent', version: '1' });
    await client.connect(a);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['get_card', 'get_inbox', 'report_status']);
    expect(tools.find((t) => t.name === 'get_inbox')?.annotations?.readOnlyHint).toBe(true);
    const inbox = (await client.callTool({ name: 'get_inbox', arguments: {} })).content as Array<{ text: string }>;
    expect(inbox[0]?.text).toContain('NEEDS YOU NOW (1)');
    const id = snapshot.cards[0]!.id;
    const card = (await client.callTool({ name: 'get_card', arguments: { id } })).content as Array<{ text: string }>;
    expect(card[0]?.text).toContain('rule: my-ci-failed');
    expect((await client.callTool({ name: 'get_card', arguments: { id: 'nope' } })).isError).toBe(true);
    await client.callTool({ name: 'report_status', arguments: { state: 'waiting', waiting_for: 'input', summary: 'Pick a migration name' } });
    expect(local.sessions()[0]).toMatchObject({ id: 'mcp:test-agent:/work/api', tool: 'test-agent', state: 'waiting', detail: 'Pick a migration name' });
    await client.close();
  });
});

describe('setup', () => {
  it('prints hooks for every lifecycle event with a quoted command, and edits nothing', () => {
    const text = setupText('claude', '"/usr/bin/node" "/opt/dev inbox/dist/cli.js"');
    const json = JSON.parse(text.slice(text.indexOf('{'))) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    expect(Object.keys(json.hooks)).toEqual([...CLAUDE_HOOK_EVENTS]);
    expect(Object.keys(json.hooks)).toEqual(expect.arrayContaining(['PermissionRequest', 'StopFailure', 'SessionEnd']));
    expect(json.hooks.Stop?.[0]?.hooks[0]?.command).toBe('"/usr/bin/node" "/opt/dev inbox/dist/cli.js" hook claude');
    const codex = setupText('codex', '"/usr/bin/node" "/opt/dev inbox/dist/cli.js"');
    expect(codex).toContain('"PermissionRequest"');
    expect(codex).toContain('hook codex');
    expect(codex).toContain('notify = ["/usr/bin/node","/opt/dev inbox/dist/cli.js","hook","codex"]');
    expect(setupText('nope')).toMatch(/^usage/);
  });
});
