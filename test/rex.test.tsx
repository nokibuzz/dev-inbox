import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import { actionArgv } from '../src/actions.js';
import { pickSession } from '../src/commands/jump.js';
import { diffTicks, parseDuration, type Tick } from '../src/commands/watch.js';
import { triage } from '../src/core/triage.js';
import { runJump } from '../src/local/jump.js';
import { captureLocation, jumpPlan } from '../src/local/location.js';
import type { SessionRow } from '../src/local/sessions.js';
import { SqliteStore } from '../src/store/sqlite.js';
import { applyState, MemoryStore, snoozeUntilEvent } from '../src/store/state.js';
import { App } from '../src/ui/App.js';
import { resolveKeys } from '../src/ui/keys.js';
import { resolveTheme, THEMES } from '../src/ui/theme.js';
import { item, NOW } from './fixtures.js';

const tick = (ms = 120) => new Promise((r) => setTimeout(r, ms));
const session = (p: Partial<SessionRow>): SessionRow => ({
  id: 's1',
  kind: 'agent',
  tool: 'claude-code',
  title: 'api',
  state: 'working',
  cwd: '/work/api',
  startedAt: NOW.toISOString(),
  since: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
  ...p,
});

describe('jump to the agent', () => {
  it('captures the terminal from the environment', () => {
    expect(captureLocation({ TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'w0t1p0:ABC-123', TMUX: '/tmp/tmux-501/default,123,0', TMUX_PANE: '%3' })).toEqual({
      app: 'iTerm.app',
      itermSession: 'ABC-123',
      tmuxSocket: '/tmp/tmux-501/default',
      tmuxPane: '%3',
    });
    expect(captureLocation({ HOME: '/x' })).toBeUndefined();
  });

  it('plans tmux, WezTerm, kitty and plain macOS apps as argv commands', () => {
    const tmux = jumpPlan({ app: 'Apple_Terminal', tmuxPane: '%3', tmuxSocket: '/tmp/s' }, '/w', 'darwin')!;
    expect(tmux.label).toBe('tmux pane %3 in Terminal');
    expect(tmux.commands).toEqual([
      ['open', '-a', 'Terminal'],
      ['tmux', '-S', '/tmp/s', 'switch-client', '-t', '%3'],
      ['tmux', '-S', '/tmp/s', 'select-window', '-t', '%3'],
      ['tmux', '-S', '/tmp/s', 'select-pane', '-t', '%3'],
    ]);
    expect(jumpPlan({ weztermPane: '7' }, undefined, 'linux')!.commands).toEqual([['wezterm', 'cli', 'activate-pane', '--pane-id', '7']]);
    expect(jumpPlan({ kittyWindow: '2', kittySocket: 'unix:/tmp/k' }, undefined, 'linux')!.commands).toEqual([['kitty', '@', '--to', 'unix:/tmp/k', 'focus-window', '--match', 'id:2']]);
    expect(jumpPlan({ app: 'vscode' }, '/work/api', 'darwin')!.commands).toEqual([['code', '/work/api']]);
    // The iTerm session id goes in as an argument, never into the script text.
    const iterm = jumpPlan({ itermSession: 'X"; do shell script "rm' }, undefined, 'darwin')!;
    expect(iterm.commands[0]![3]).toBe('X"; do shell script "rm');
    expect(iterm.commands[0]![2]).not.toContain('shell script');
    expect(jumpPlan(undefined, '/w')).toBeUndefined();
  });

  it('only the last command decides success', () => {
    const ran: string[] = [];
    const ok = runJump({ label: 'x', commands: [['a'], ['b']] }, (argv) => (ran.push(argv[0]!), argv[0] === 'b'));
    expect([ok, ran]).toEqual([true, ['a', 'b']]);
  });

  it('picks the agent waiting longest, then failed jobs', () => {
    const list = [
      session({ id: 'w', state: 'working' }),
      session({ id: 'late', state: 'waiting', since: '2026-12-09T08:50:00Z' }),
      session({ id: 'early', state: 'waiting', since: '2026-12-09T08:10:00Z' }),
      session({ id: 'f', kind: 'job', state: 'failed', command: 'npm test' }),
    ];
    expect(pickSession(list)?.id).toBe('early');
    expect(pickSession(list, 'npm')?.id).toBe('f');
  });

  it('keeps the location in SQLite', () => {
    const db = new SqliteStore(':memory:');
    db.upsertSession({ id: 'a', kind: 'agent', tool: 'claude-code', state: 'waiting', location: { tmuxPane: '%1' } }, NOW);
    db.upsertSession({ id: 'a', kind: 'agent', tool: 'claude-code', state: 'working' }, NOW);
    expect(db.sessions()[0]!.location).toEqual({ tmuxPane: '%1' });
  });
});

describe('snooze until something happens', () => {
  it('hides the card until its rule changes, and stores it', () => {
    const before = triage([item({ id: 'mr', kind: 'mr', mine: true, status: 'no-reviewer', title: 'PAY-1 fix', keys: ['issue:PAY-1'], createdAt: new Date(NOW.getTime() - 30 * 3_600_000).toISOString() })], NOW);
    const card = before.buckets.today[0]!;
    const db = new SqliteStore(':memory:');
    db.set(snoozeUntilEvent(card, 'status', NOW));
    const stored = db.list();
    expect(stored[0]).toMatchObject({ untilEvent: 'status', ruleId: card.verdict.ruleId });
    expect(applyState(before, stored, NOW).hidden[0]?.why).toMatch(/^until ".*" changes$/);
    // A reviewer appears: the rule changes, the card comes back marked.
    const after = triage([item({ id: 'mr', kind: 'mr', mine: true, status: 'approved', title: 'PAY-1 fix', keys: ['issue:PAY-1'] })], NOW);
    const shown = applyState(after, stored, NOW);
    expect(shown.hidden).toEqual([]);
    expect(shown.resurfaced.size).toBe(1);
  });

  it('"until it needs me now" ignores changes that are not urgent', () => {
    const t = triage([item({ id: 'mr', kind: 'mr', mine: true, status: 'conflict', title: 'X', keys: ['k'] })], NOW);
    const s = snoozeUntilEvent(t.buckets.today[0]!, 'now', NOW);
    expect(applyState(t, [s], NOW).hidden).toHaveLength(1);
    const urgent = triage([item({ id: 'p', kind: 'pipeline', mine: true, status: 'failed', title: 'X', keys: ['k'], createdAt: NOW.toISOString() })], NOW);
    expect(applyState(urgent, [s], NOW).buckets.now).toHaveLength(1);
    // Never forever: after 3 days it is back anyway.
    expect(applyState(t, [s], new Date(NOW.getTime() + 4 * 86_400_000)).hidden).toEqual([]);
  });
});

describe('keys, themes and actions', () => {
  it('merges your keys, unbinds with null, reports unknown actions', () => {
    const { keys, errors } = resolveKeys({ n: 'move-down', j: null, G: 'action:Grafana', z: 'fly' });
    expect([keys.n, keys.j, keys.G]).toEqual(['move-down', undefined, 'action:Grafana']);
    expect(errors).toEqual(['keys.z: unknown action "fly"']);
  });

  it('resolves themes with overrides, and NO_COLOR wins', () => {
    expect(resolveTheme({ base: 'ocean', now: '#ff0000' }, {}).theme).toMatchObject({ now: '#ff0000', today: THEMES.ocean!.today });
    expect(resolveTheme('nope', {}).error).toMatch(/unknown theme/);
    expect(resolveTheme('ocean', { NO_COLOR: '1' }).theme).toEqual({});
  });

  it('fills placeholders inside argv without a shell', () => {
    const card = triage([item({ id: 'a', kind: 'mr', title: 'Fix; rm -rf /', ref: 'acme/api!1', url: 'https://x/1', project: 'acme/api', keys: ['k'] })], NOW).buckets.digest[0]!;
    expect(actionArgv({ name: 'g', run: ['open', 'https://grafana/d?app={project}', '{title}'] }, { card, bucket: 'digest' })).toEqual(['open', 'https://grafana/d?app=acme/api', 'Fix; rm -rf /']);
  });
});

describe('wait and events', () => {
  it('parses durations', () => {
    expect([parseDuration('90s'), parseDuration('30m'), parseDuration('2h'), parseDuration('5'), parseDuration('x')]).toEqual([90_000, 1_800_000, 7_200_000, 5000, undefined]);
  });

  it('reports session and card changes between two ticks', () => {
    const t1: Tick = { at: NOW, sessions: [session({ state: 'working' })], view: applyState(triage([item({ id: 'mr', kind: 'mr', mine: true, status: 'conflict', title: 'X', keys: ['k'] })], NOW), [], NOW) };
    const t2: Tick = {
      at: NOW,
      sessions: [session({ state: 'waiting', waitingFor: 'permission' })],
      view: applyState(triage([item({ id: 'p', kind: 'pipeline', mine: true, status: 'failed', title: 'CI', keys: ['k2'], createdAt: NOW.toISOString() })], NOW), [], NOW),
    };
    const events = diffTicks(t1, t2);
    expect(events.map((e) => e.type)).toEqual(['session', 'card.added', 'card.removed']);
    expect(events[0]).toMatchObject({ state: 'waiting', waitingFor: 'permission', where: 'api' });
    expect(diffTicks(t2, t2)).toEqual([]);
  });
});

describe('App: palette, snooze menu, custom keys', () => {
  const items = [item({ id: 'mr', kind: 'mr', mine: true, status: 'conflict', title: 'PAY-7 conflict', url: 'https://x/7', keys: ['k'] })];
  const poll = async () => ({ items, stats: [] });

  it('opens the palette with ":" and runs a filtered action', async () => {
    const ran: string[] = [];
    const { stdin, lastFrame, unmount } = render(
      <App synthetic pollSeconds={3600} now={() => NOW} poll={poll} customActions={[{ name: 'Grafana', run: ['open', '{url}'] }]} runAction={(a) => (ran.push(a.name), true)} />,
    );
    await tick();
    stdin.write(':');
    await tick();
    expect(lastFrame()).toContain('Command palette');
    expect(lastFrame()).toContain('▸ Grafana');
    for (const ch of 'graf') stdin.write(ch);
    await tick();
    stdin.write('\r');
    await tick();
    expect(ran).toEqual(['Grafana']);
    expect(lastFrame()).toContain('Ran Grafana');
    unmount();
  });

  it('snoozes until the status changes from the "e" menu', async () => {
    const store = new MemoryStore();
    const { stdin, lastFrame, unmount } = render(<App synthetic pollSeconds={3600} now={() => NOW} poll={poll} store={store} />);
    await tick();
    stdin.write('e');
    await tick();
    expect(lastFrame()).toContain('Until its status changes');
    stdin.write('1');
    await tick();
    expect(store.list()[0]).toMatchObject({ untilEvent: 'status' });
    expect(lastFrame()).toContain('1 hidden');
    unmount();
  });

  it('uses your keymap and jumps from agent cards', async () => {
    const jumps: string[] = [];
    const agent = [{ ...session({ state: 'waiting', waitingFor: 'permission' as const, location: { tmuxPane: '%9' } }) }];
    const { stdin, lastFrame, unmount } = render(
      <App
        synthetic
        pollSeconds={3600}
        now={() => NOW}
        poll={async () => ({ items: [], stats: [] })}
        local={() => ({ sessions: agent })}
        keys={{ ...resolveKeys({ g: null, J: 'jump' }).keys }}
        jumpTo={(s) => (jumps.push(s.location?.tmuxPane ?? ''), 'Jumped to tmux pane %9')}
      />,
    );
    await tick();
    stdin.write('g');
    await tick();
    expect(jumps).toEqual([]);
    stdin.write('J');
    await tick();
    expect(jumps).toEqual(['%9']);
    expect(lastFrame()).toContain('Jumped to tmux pane %9');
    unmount();
  });
});

describe('guide and slash commands', () => {
  const poll = async () => ({ items: [], stats: [] });

  it('opens on first run, walks the steps, and can be skipped', async () => {
    let done = 0;
    const { stdin, lastFrame, unmount } = render(<App synthetic pollSeconds={3600} now={() => NOW} poll={poll} showGuide onGuideDone={() => done++} />);
    await tick();
    expect(lastFrame()).toContain('Welcome to Dev Inbox');
    expect(lastFrame()).toContain('SYNTHETIC');
    stdin.write('\r');
    await tick();
    expect(lastFrame()).toContain('What it watches');
    expect(lastFrame()).toContain('2/8');
    stdin.write('s');
    await tick();
    expect(done).toBe(1);
    expect(lastFrame()).toContain('NEEDS YOU NOW');
    unmount();
  });

  it('runs /guide and /wizard from the filter line', async () => {
    const commands: string[] = [];
    const { stdin, lastFrame, unmount } = render(<App synthetic pollSeconds={3600} now={() => NOW} poll={poll} onCommand={(c) => commands.push(c)} />);
    await tick();
    stdin.write('/');
    await tick();
    for (const ch of 'guide') stdin.write(ch);
    await tick();
    expect(lastFrame()).toContain('Enter runs /guide');
    stdin.write('\r');
    await tick();
    expect(lastFrame()).toContain('Welcome to Dev Inbox');
    stdin.write('s');
    await tick();
    stdin.write('/');
    await tick();
    for (const ch of 'wizard') stdin.write(ch);
    await tick();
    stdin.write('\r');
    await tick();
    expect(commands).toEqual(['wizard']);
    unmount();
  });
});
