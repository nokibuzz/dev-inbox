import { describe, expect, it } from 'vitest';
import { batchAlerts, decideAlerts, freshCards, sendAlerts, type Alert } from '../src/alerts.js';
import { runAutomations } from '../src/automations.js';
import { releaseLock, takeLock } from '../src/commands/daemon.js';
import { formatStatus, formatXbar } from '../src/commands/status.js';
import { triage } from '../src/core/triage.js';
import { sessionItems } from '../src/local/sessions.js';
import { launchdPlist, systemdUnit } from '../src/local/service.js';
import { SqliteStore } from '../src/store/sqlite.js';
import { applyState } from '../src/store/state.js';

// All data is SYNTHETIC.
const t = (hhmm: string) => new Date(`2026-12-13T${hhmm}:00`);

function viewWith(store: SqliteStore, at: Date) {
  return applyState(triage(sessionItems(store.sessions()), at), [], at);
}

describe('alerts', () => {
  it('finds new cards and cards that moved up, after a baseline', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'run:1', kind: 'job', tool: 'run', title: 'npm test', command: 'npm test', state: 'done' }, t('09:00'));
    const first = viewWith(store, t('09:01'));
    expect(freshCards(undefined, first)).toEqual([]);
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'api', cwd: '/w/api', state: 'waiting', waitingFor: 'permission' }, t('09:02'));
    const second = viewWith(store, t('09:03'));
    expect(freshCards(first, second).map((c) => [c.bucket, c.card.verdict.ruleId])).toEqual([['now', 'agent-needs-permission']]);
  });

  it('alerts only for chosen buckets, marks urgent ones, and batches a flood', () => {
    const store = new SqliteStore(':memory:');
    for (let i = 0; i < 5; i++) store.upsertSession({ id: `claude-code:${i}`, kind: 'agent', tool: 'claude-code', title: `s${i}`, cwd: `/w/p${i}`, state: 'waiting', waitingFor: 'permission' }, t('09:00'));
    const fresh = freshCards(applyState(triage([], t('09:01')), [], t('09:01')), viewWith(store, t('09:01')));
    const each = decideAlerts(fresh);
    expect(each).toHaveLength(5);
    expect(batchAlerts(each)).toHaveLength(1);
    expect(batchAlerts(each)[0]?.title).toBe('5 new in your inbox (5 need you now)');
    const single = decideAlerts(fresh.slice(0, 1));
    expect(single[0]).toMatchObject({ priority: 'urgent', title: 'Claude Code in p0 needs your permission (1 min)' });
    expect(decideAlerts(fresh, { buckets: ['today'] })).toEqual([]);
    expect(decideAlerts(fresh, { muteKinds: ['agent'] })).toEqual([]);
  });

  it('sends each alert once', async () => {
    const store = new SqliteStore(':memory:');
    const desktop: string[] = [];
    const deps = { desktop: (title: string) => desktop.push(title) };
    const a: Alert = { title: 'x', body: 'y', priority: 'high', tags: [], key: 'alert:1' };
    expect((await sendAlerts([a], {}, store, t('10:00'), deps)).sent).toHaveLength(1);
    expect((await sendAlerts([a], {}, store, t('10:00'), deps)).sent).toHaveLength(0);
    expect((await sendAlerts([a], { desktop: false }, store, t('10:01'), deps)).sent).toHaveLength(0);
    expect(desktop).toEqual(['Dev Inbox: x']);
  });

  it('batches only what this process claimed, and labels demo alerts (found in review)', async () => {
    const store = new SqliteStore(':memory:');
    const desktop: string[] = [];
    const deps = { desktop: (title: string) => desktop.push(title) };
    const a = (k: string): Alert => ({ title: `card ${k}`, body: 'b', priority: 'high', tags: [], key: `alert:${k}` });
    // The TUI already sent 1 and 2. The daemon sees 1–5 later: it sends the 3 it claimed, not a second summary.
    await sendAlerts([a('1'), a('2')], {}, store, t('10:00'), deps);
    const r = await sendAlerts(['1', '2', '3', '4', '5'].map(a), {}, store, t('10:01'), deps);
    expect(r.sent.map((x) => x.title)).toEqual(['card 3', 'card 4', 'card 5']);
    // Synthetic config: labeled.
    await sendAlerts([a('6')], { synthetic: true }, store, t('10:02'), deps);
    expect(desktop.at(-1)).toBe('Dev Inbox: [SYNTHETIC] card 6');
  });

  it('runs an automation once across processes', () => {
    const store = new SqliteStore(':memory:');
    store.upsertSession({ id: 'claude-code:a', kind: 'agent', tool: 'claude-code', title: 'api', cwd: '/w/api', state: 'waiting', waitingFor: 'permission' }, t('09:00'));
    const card = viewWith(store, t('09:01')).buckets.now[0]!;
    let spawned = 0;
    const fakeSpawn = (() => {
      spawned++;
      return { on: () => ({ unref: () => {} }) };
    }) as never;
    const claim = (k: string) => store.claimOnce(k, t('09:01'));
    runAutomations([{ on: 'now', run: ['say', 'hi'] }], [{ card, bucket: 'now' }], fakeSpawn, claim);
    runAutomations([{ on: 'now', run: ['say', 'hi'] }], [{ card, bucket: 'now' }], fakeSpawn, claim);
    expect(spawned).toBe(1);
  });
});

describe('daemon', () => {
  it('lets only one daemon run, and takes over a dead one', () => {
    const store = new SqliteStore(':memory:');
    expect(takeLock(store, 100, t('09:00'), () => true)).toBeUndefined();
    expect(takeLock(store, 200, t('09:01'), () => true)?.pid).toBe(100);
    expect(takeLock(store, 200, t('09:01'), (pid) => pid !== 100)).toBeUndefined();
    releaseLock(store, 100);
    expect(store.get('daemon')).toMatchObject({ pid: 200 });
    releaseLock(store, 200);
    expect(store.get('daemon')).toBeUndefined();
  });

  it('writes service files that start the daemon with escaped arguments', () => {
    const plist = launchdPlist(['/usr/local/bin/node', '/opt/dev inbox/dist/cli.js'], { logPath: '/tmp/d.log', env: { PATH: '/usr/bin' } });
    expect(plist).toContain('<string>/opt/dev inbox/dist/cli.js</string>\n    <string>daemon</string>\n    <string>--quiet</string>');
    expect(plist).toContain('<key>KeepAlive</key><true/>');
    const unit = systemdUnit(['/usr/bin/node', '/opt/dev inbox/dist/cli.js'], { env: { PATH: '/usr/bin' } });
    expect(unit).toContain('ExecStart=/usr/bin/node "/opt/dev inbox/dist/cli.js" daemon --quiet');
  });
});

describe('menu bar', () => {
  it('cleans card text so it cannot add menu actions', () => {
    const snapshot = {
      at: t('09:00').toISOString(),
      synthetic: true,
      counts: { now: 1, today: 0, digest: 0, hidden: 0, items: 1 },
      cards: [{ id: 'c', bucket: 'now' as const, kind: 'mr', reason: 'Your pipeline failed', rule: 'my-ci-failed', title: 'Fix | bash=rm', url: 'https://gitlab.example.com/p', linked: [] }],
      meetings: [],
      errors: [],
    };
    const line = formatStatus({ now: t('09:01'), snapshot, sessions: [] });
    const out = formatXbar(line, { snapshot, sessions: [], now: t('09:01'), self: '"/usr/bin/node" "/opt/dev inbox/dist/cli.js"' });
    expect(out.split('\n')[0]).toBe('▲1 | color=#d0021b');
    expect(out).toContain('Your pipeline failed · Fix   bash=rm | href=https://gitlab.example.com/p');
    expect(out).toContain('Open the inbox | bash="/usr/bin/node" param1="/opt/dev inbox/dist/cli.js" terminal=true');
  });
});
