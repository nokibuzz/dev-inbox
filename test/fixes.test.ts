import { describe, expect, it } from 'vitest';
import { safePollSeconds } from '../src/config.js';
import type { InboxItem } from '../src/core/item.js';
import { triage } from '../src/core/triage.js';
import { fromClaudeHook } from '../src/local/hook.js';
import { claudeEventsFor, CLAUDE_BASE_EVENTS, CLAUDE_HOOK_EVENTS, missingPaths, ourHookCommands, updateHookCommand } from '../src/local/install.js';
import { sessionItems } from '../src/local/sessions.js';
import { maskSecrets } from '../src/mask.js';
import { branchIssueKeys } from '../src/sources/gitlab.js';
import { createJiraAdapter } from '../src/sources/jira.js';
import { pollSource, type ConnectedSource } from '../src/sources/runner.js';
import type { SourceAdapter } from '../src/sources/types.js';
import { formatStatus } from '../src/commands/status.js';
import { SqliteStore } from '../src/store/sqlite.js';
import { applyState, stateFor } from '../src/store/state.js';

// Regression tests for the December 2026 audit. All data is SYNTHETIC.
const t = (hhmm: string) => new Date(`2026-12-13T${hhmm}:00Z`);

describe('audit fixes', () => {
  it('"done" on one permission request does not hide the next one from the same session', () => {
    const store = new SqliteStore(':memory:');
    const ask = (at: Date) => store.upsertSession({ id: 'claude-code:s1', kind: 'agent', tool: 'claude-code', title: 'api', cwd: '/w/api', state: 'waiting', waitingFor: 'permission' }, at);
    ask(t('09:00'));
    const first = triage(sessionItems(store.sessions()), t('09:01'));
    const card = first.buckets.now[0]!;
    const states = [stateFor(card, 'done', t('09:01'))];
    store.upsertSession({ id: 'claude-code:s1', kind: 'agent', tool: 'claude-code', state: 'working' }, t('09:02'));
    ask(t('12:00'));
    const later = applyState(triage(sessionItems(store.sessions()), t('12:01')), states, t('12:01'));
    expect(later.buckets.now.map((c) => c.verdict.ruleId)).toEqual(['agent-needs-permission']);
  });

  it('keeps the last good items when a call fails, and marks them stale', async () => {
    let fail = false;
    const adapter: SourceAdapter = {
      id: 'gl',
      type: 'test',
      async poll(ctx) {
        const v = await ctx.call<{ n: number }>('list', {});
        return v ? [{ id: 'gl:1', source: 'gl', kind: 'mr', title: 'MR', createdAt: t('09:00').toISOString(), keys: [] } as InboxItem] : [];
      },
    };
    const conn = { client: undefined as never, close: async () => {}, callJson: async <T,>() => (fail ? Promise.reject(new Error('502 Bad Gateway')) : { value: { n: 1 } as T, bytes: 10 }) };
    const s: ConnectedSource = { adapter, conn };
    expect((await pollSource(s, t('09:00'))).items).toHaveLength(1);
    fail = true;
    const r = await pollSource(s, t('09:01'));
    expect(r.items).toHaveLength(1);
    expect(r.stats.stale).toBe(true);
    expect(r.stats.errors.join(' ')).toMatch(/502.*showing data from/);
  });

  it('marks a source down when the connection is lost, and reconnects later', async () => {
    const adapter: SourceAdapter = { id: 'x', type: 't', poll: async (ctx) => ((await ctx.call('a')) ? [] : []) };
    const conn = { client: undefined as never, close: async () => {}, callJson: () => Promise.reject(new Error('Not connected')) };
    const s: ConnectedSource = { adapter, conn };
    await pollSource(s, t('09:00'));
    expect(s.down).toMatch(/Not connected/);
    expect(s.reconnectAt).toBeGreaterThan(Date.now());
    const again = await pollSource(s, t('09:00'));
    expect(again.stats.toolCalls).toBe(0);
    expect(again.stats.errors[0]).toMatch(/not connected .* next try in/);
  });

  it('never polls faster than every 10 seconds', () => {
    expect(safePollSeconds(0)).toBe(10);
    expect(safePollSeconds(Number('5s'))).toBe(60);
    expect(safePollSeconds(30)).toBe(30);
  });

  it('sorts items without a time instead of crashing', () => {
    const items = [
      { id: 'a', source: 'argocd', kind: 'app', title: 'a', keys: ['app:a'], app: { name: 'a', health: 'Degraded', sync: 'Synced' } },
      { id: 'b', source: 'argocd', kind: 'app', title: 'b', keys: ['app:b'], app: { name: 'b', health: 'Degraded', sync: 'Synced' } },
    ] as unknown as InboxItem[];
    expect(() => triage(items, t('10:00'))).not.toThrow();
  });

  it('reads Jira issues with no priority or reporter', async () => {
    const adapter = createJiraAdapter({ id: 'jira', type: 'jira', server: { transport: 'stdio', command: 'x' } });
    const issue = { key: 'OPS-1', fields: { summary: 'Fix', status: { name: 'To Do' }, priority: null, reporter: null, updated: t('09:00').toISOString() } };
    const items = await adapter.poll({
      now: t('10:00'),
      warn: () => {},
      call: async <T,>(tool: string) => (tool === 'getJiraCurrentUser' ? { accountId: 'me' } : { issues: [issue] }) as T,
    });
    expect(items.map((i) => [i.kind, i.priority, i.mine])).toEqual([
      ['issue', undefined, true],
      ['approval', undefined, true],
    ]);
  });

  it('does not say "not deployed" when no Argo CD source is set up', () => {
    const item = {
      id: 'deploy:1',
      source: 'gitlab',
      kind: 'deploy',
      title: 'PAY-1',
      createdAt: t('08:00').toISOString(),
      keys: ['sha:1'],
      deploy: { sha: '1', branch: 'main', mergedAt: t('08:00').toISOString(), pipeline: { status: 'success', finishedAt: t('08:10').toISOString() } },
    } as InboxItem;
    expect(triage([item], t('12:00')).buckets.today[0]?.verdict.ruleId).toBe('deploy-stuck');
    const off = triage([item], t('12:00'), undefined, { deployTracking: false });
    expect(off.buckets.digest[0]?.verdict.reason).toBe('Pipeline passed on main');
  });

  it('does not read versions in branch names as ticket keys', () => {
    expect(branchIssueKeys('renovate/node-22.x')).toEqual([]);
    expect(branchIssueKeys('fix/utf-8-names')).toEqual([]);
    expect(branchIssueKeys('feature/PAY-102-retry')).toEqual(['issue:PAY-102']);
    expect(branchIssueKeys('pay-102-retry')).toEqual(['issue:PAY-102']);
  });

  it('masks secrets in command lines', () => {
    expect(maskSecrets('psql postgres://app:hunter2@db:5432/x')).toBe('psql postgres://app:***@db:5432/x');
    expect(maskSecrets('deploy --token abc123 --env prod')).toBe('deploy --token *** --env prod');
    expect(maskSecrets('API_KEY=xyz npm start')).toBe('API_KEY=*** npm start');
    expect(maskSecrets('curl -H "Authorization: Bearer abcdefghijkl"')).toBe('curl -H "Authorization: Bearer ***"');
    // Built at runtime so no token-shaped string sits in the repo (secret scanners would flag it).
    expect(maskSecrets(`echo ${'glpat-'}${'x'.repeat(20)}`)).toBe('echo ***');
    expect(maskSecrets('npm test -- --watch')).toBe('npm test -- --watch');
  });

  it('status line counts failing sources and failed agents', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'a', state: 'failed' }, t('09:55'));
    const line = formatStatus({ now: t('10:00'), snapshot: { at: t('09:59').toISOString(), cards: [], errors: ['jira: 502', 'jira: showing data from 09:58'] }, sessions: store.sessions() });
    expect(line.text).toBe('▲1 now · 0 today · ⚠ 1 source failing');
  });

  it('treats idle_prompt as a reminder, not a new question', () => {
    const a = fromClaudeHook({ session_id: 's', cwd: '/w', hook_event_name: 'Notification', notification_type: 'idle_prompt' });
    expect(a).toMatchObject({ kind: 'update', unlessStopped: true });
    const b = fromClaudeHook({ session_id: 's', cwd: '/w', hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    expect(b).not.toHaveProperty('unlessStopped');
  });

  it('notifies once across inbox windows', () => {
    const store = new SqliteStore(':memory:');
    expect(store.claimOnce('notify:card:abc', t('10:00'))).toBe(true);
    expect(store.claimOnce('notify:card:abc', t('10:00'))).toBe(false);
  });

  it('finds moved hook commands and repoints them', () => {
    const settings = {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: '"/old/node" "/old/dev-inbox/dist/cli.js" hook claude' }, { type: 'command', command: 'say done' }] }],
      },
    };
    const [cmd] = ourHookCommands(settings, 'claude');
    expect(missingPaths(cmd!, (p) => p !== '/old/node')).toEqual(['/old/node']);
    const next = updateHookCommand(settings, '"/new/node" "/new/dev-inbox/dist/cli.js" hook claude', 'claude');
    expect(next.hooks?.Stop?.[0]?.hooks?.map((h) => h.command)).toEqual(['"/new/node" "/new/dev-inbox/dist/cli.js" hook claude', 'say done']);
  });

  it('adds the newer Claude Code events only on new enough versions', () => {
    expect(claudeEventsFor('2.1.346 (Claude Code)')).toBe(CLAUDE_HOOK_EVENTS);
    expect(claudeEventsFor('2.1.139 (Claude Code)')).toBe(CLAUDE_HOOK_EVENTS);
    expect(claudeEventsFor('2.0.99')).toBe(CLAUDE_BASE_EVENTS);
    expect(claudeEventsFor(undefined)).toBe(CLAUDE_BASE_EVENTS);
  });
});
