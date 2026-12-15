import { describe, expect, it } from 'vitest';
import { applyRoster, mapClaudeAgent, parseClaudeAgents, readRoster, resetDiscovery, syncClaudeAgents } from '../src/local/discover.js';
import { fromAgentHook, fromClaudeHook } from '../src/local/hook.js';
import { addCodexHooks, addClaudeHooks, missingClaudeHooks, missingCodexHooks } from '../src/local/install.js';
import { SqliteStore } from '../src/store/sqlite.js';

// Shapes copied from a real `claude agents --json` (2.1.346); ids, names and paths are SYNTHETIC.
const ROSTER = JSON.stringify([
  { pid: 101, cwd: '/work/payments-api', kind: 'interactive', startedAt: 1, sessionId: 'aaa', name: 'Retry fix', status: 'busy' },
  { pid: 102, cwd: '/work/infra', kind: 'interactive', startedAt: 1, sessionId: 'bbb', name: 'Infra', status: 'idle' },
  { pid: 103, cwd: '/work/web', kind: 'background', startedAt: 1, id: 'job1', sessionId: 'ccc', state: 'blocked', status: 'waiting', waitingFor: 'permission prompt' },
]);

const t = (iso: string) => new Date(`2026-12-13T${iso}Z`);

describe('claude agents --json', () => {
  it('maps busy, idle and blocked rows', () => {
    const rows = parseClaudeAgents(ROSTER).map(mapClaudeAgent);
    expect(rows.map((r) => [r?.id, r?.state, r?.waitingFor])).toEqual([
      ['claude-code:aaa', 'working', undefined],
      ['claude-code:bbb', 'idle', undefined],
      ['claude-code:ccc', 'waiting', 'permission'],
    ]);
    expect(rows[0]?.update.title).toBe('Retry fix');
    expect(rows[0]?.update.pid).toBe(101);
  });

  it('rejects output that is not an array', () => {
    expect(() => parseClaudeAgents('{"error":"x"}')).toThrow(/array/);
  });

  it('adds busy and waiting sessions, skips idle ones it never saw, and ends sessions that left the roster', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:gone', kind: 'agent', tool: 'claude-code', title: 'Old', state: 'waiting' }, t('09:00:00'));
    store.upsertSession({ id: 'codex:x', kind: 'agent', tool: 'codex', title: 'Codex', state: 'working' }, t('09:00:00'));
    const found = parseClaudeAgents(ROSTER).map(mapClaudeAgent).filter((d) => d !== undefined);
    const r = applyRoster(store, found, t('10:00:00'));
    const ids = store.sessions().map((s) => `${s.id}=${s.state}`).sort();
    expect(ids).toEqual(['claude-code:aaa=working', 'claude-code:ccc=waiting', 'codex:x=working']);
    expect(r).toEqual({ changed: 2, ended: 1 });
  });

  it('turns a stored "working" into "done" when the roster says idle (no Stop hook)', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:bbb', kind: 'agent', tool: 'claude-code', title: 'Infra', state: 'working', detail: 'editing' }, t('09:00:00'));
    const found = parseClaudeAgents(ROSTER).map(mapClaudeAgent).filter((d) => d !== undefined).filter((d) => d.id === 'claude-code:bbb');
    applyRoster(store, found, t('09:05:00'));
    expect(store.sessions()[0]?.state).toBe('done');
  });

  it('lets a fresh hook write win, and keeps a just-started session that is not in the roster yet', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:aaa', kind: 'agent', tool: 'claude-code', title: 'x', state: 'done' }, t('09:59:58'));
    store.upsertSession({ id: 'claude-code:new', kind: 'agent', tool: 'claude-code', title: 'new', state: 'working' }, t('09:59:50'));
    const found = parseClaudeAgents(ROSTER).map(mapClaudeAgent).filter((d) => d !== undefined).filter((d) => d.id === 'claude-code:aaa');
    applyRoster(store, found, t('10:00:00'));
    expect(store.sessions().map((s) => `${s.id}=${s.state}`).sort()).toEqual(['claude-code:aaa=done', 'claude-code:new=working']);
  });

  it('never throws when claude is missing, and throttles', async () => {
    resetDiscovery();
    const store = new SqliteStore(':memory:');
    let calls = 0;
    const missing = async () => {
      calls++;
      throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
    };
    const r1 = await syncClaudeAgents(store, t('10:00:00'), { run: missing });
    const r2 = await syncClaudeAgents(store, t('10:00:01'), { run: missing });
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/ENOENT/);
    expect(r2).toBe(r1);
    expect(calls).toBe(1);
    await expect(readRoster(async () => ROSTER)).resolves.toHaveLength(3);
    resetDiscovery();
  });
});

describe('agent hooks', () => {
  const base = { session_id: 's1', cwd: '/work/payments-api' };
  it('maps the newer Claude Code events', () => {
    expect(fromClaudeHook({ ...base, hook_event_name: 'StopFailure', error: 'API Error: 529 overloaded' })).toMatchObject({
      kind: 'update',
      update: { state: 'failed', detail: 'API Error: 529 overloaded' },
    });
    expect(fromClaudeHook({ ...base, hook_event_name: 'PermissionDenied', tool_name: 'Bash' })).toMatchObject({ update: { state: 'working' } });
    expect(fromClaudeHook({ ...base, hook_event_name: 'Notification', notification_type: 'agent_completed', message: 'Done' })).toMatchObject({ update: { state: 'done' } });
    expect(fromClaudeHook({ ...base, hook_event_name: 'Interrupt' })).toMatchObject({ update: { state: 'done', detail: 'Interrupted' } });
  });

  it('maps Codex hooks with the same events under a codex id', () => {
    expect(fromAgentHook({ ...base, hook_event_name: 'PermissionRequest', tool_name: 'shell' }, 'codex')).toMatchObject({
      update: { id: 'codex:s1', tool: 'codex', state: 'waiting', waitingFor: 'permission', detail: 'Permission to use shell' },
    });
    expect(fromAgentHook({ ...base, hook_event_name: 'Stop', last_assistant_message: 'All green' }, 'codex')).toMatchObject({ update: { state: 'done', detail: 'All green' } });
    expect(fromAgentHook({ ...base, hook_event_name: 'SessionEnd' }, 'codex')).toEqual({ kind: 'end', id: 'codex:s1' });
  });

  it('adds only the missing hook events and keeps the user\'s own hooks', () => {
    const old = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node /x/dev-inbox/dist/cli.js hook claude' }] }], PreToolUse: [{ hooks: [{ type: 'command', command: 'my-linter' }] }] } };
    expect(missingClaudeHooks(old)).not.toContain('Stop');
    const r = addClaudeHooks(old, 'dev-inbox hook claude');
    expect(r.added).toContain('StopFailure');
    expect(r.added).not.toContain('Stop');
    expect(r.settings.hooks?.PreToolUse?.map((e) => e.hooks?.[0]?.command)).toEqual(['my-linter', 'dev-inbox hook claude']);
    const codex = addCodexHooks({}, 'dev-inbox hook codex');
    expect(missingCodexHooks(codex.settings)).toEqual([]);
    expect(missingClaudeHooks(codex.settings)).toContain('Stop');
  });
});

import { enrichSessions, formatChanges, parseShortstat } from '../src/local/changes.js';
import { sessionItems } from '../src/local/sessions.js';
import { triage } from '../src/core/triage.js';

describe('agent changes', () => {
  it('parses git --shortstat and formats it', () => {
    expect(parseShortstat(' 4 files changed, 120 insertions(+), 30 deletions(-)\n')).toEqual({ files: 4, insertions: 120, deletions: 30 });
    expect(parseShortstat(' 1 file changed, 1 insertion(+)\n')).toEqual({ files: 1, insertions: 1, deletions: 0 });
    expect(formatChanges({ for: 'x', repo: true, branch: 'fix/retry', files: 4, insertions: 120, deletions: 30, untracked: 2 })).toBe('fix/retry · 4 files +120 −30 · 2 new');
    expect(formatChanges({ for: 'x', repo: true, branch: 'main', files: 0, insertions: 0, deletions: 0, untracked: 0 })).toBe('main · no uncommitted changes');
    expect(formatChanges({ for: 'x', repo: false, files: 0, insertions: 0, deletions: 0, untracked: 0 })).toBeUndefined();
  });

  it('reads changes once per stop and shows them on the card', async () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'a', cwd: '/work/payments-api', state: 'done' }, t('10:00:00'));
    store.upsertSession({ id: 'claude-code:b', kind: 'agent', tool: 'claude-code', title: 'b', cwd: '/work/infra', state: 'working' }, t('10:00:00'));
    let calls = 0;
    const git = async (_cmd: string, args: string[]) => {
      calls++;
      if (args.includes('--show-toplevel')) return '/work/payments-api\n';
      if (args.includes('rev-parse')) return 'fix/retry\n';
      if (args.includes('diff')) return ' 3 files changed, 40 insertions(+), 5 deletions(-)\n';
      return 'src/new.ts\n';
    };
    expect(await enrichSessions(store, git)).toBe(1);
    expect(await enrichSessions(store, git)).toBe(0);
    expect(calls).toBe(4); // branch, diff, new files, repository folder (for the MR join)
    const items = sessionItems(store.sessions());
    expect(items[0]?.ref).toBe('claude-code · payments-api · fix/retry · 3 files +40 −5 · 1 new');
    expect(items[0]?.keys).toContain('ref:payments-api:fix/retry');
  });

  it('puts an agent that stopped with an error in NOW', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'a', cwd: '/work/payments-api', state: 'failed', detail: 'API Error' }, t('10:00:00'));
    const view = triage(sessionItems(store.sessions()), t('10:05:00'));
    expect(view.buckets.now[0]?.verdict).toMatchObject({ ruleId: 'agent-failed', reason: 'Claude Code in payments-api stopped with an error (5 min ago)' });
  });
});
