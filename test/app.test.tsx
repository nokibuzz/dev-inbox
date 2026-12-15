import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import { pollAll, type ConnectedSource, type PollResult } from '../src/sources/runner.js';
import { MemoryStore } from '../src/store/state.js';
import { App } from '../src/ui/App.js';
import { NOW, syntheticSources } from './fixtures.js';

const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

describe('App', () => {
  it('shows sections, reasons, meetings and the synthetic label', async () => {
    const sources: ConnectedSource[] = await syntheticSources();
    const { lastFrame, stdin, unmount } = render(<App synthetic pollSeconds={3600} now={() => NOW} poll={() => pollAll(sources, NOW)} rows={40} />);
    await tick();
    const frame = lastFrame() ?? '';
    expect(frame).toContain('SYNTHETIC SOURCES');
    expect(frame).toContain('NEEDS YOU NOW (6)');
    expect(frame).toContain('Your pipeline failed on');
    expect(frame).toContain('payments-api-prod is Degraded after your deploy');
    expect(frame).toContain('prep: acme/payments-api!10');
    expect(frame).toMatch(/DIGEST \(\d+\) · d to show/);
    expect(frame).not.toContain('Deployed and healthy on web-app-prod');
    stdin.write('d');
    await tick();
    expect(lastFrame()).toContain('Deployed and healthy on web-app-prod');
    unmount();
    await Promise.all(sources.map((s) => s.conn.close()));
  });

  it('polls once on mount even when props are new functions every render', async () => {
    let calls = 0;
    const poll = async (): Promise<PollResult> => (calls++, { items: [], stats: [] });
    const { unmount, rerender } = render(<App synthetic pollSeconds={3600} poll={poll} />);
    await tick(50);
    rerender(<App synthetic pollSeconds={3600} poll={async () => (calls++, { items: [], stats: [] })} />);
    await tick(50);
    expect(calls).toBe(1);
    unmount();
  });

  it('opens the selected card only through the injected opener', async () => {
    const opened: string[] = [];
    const sources = await syntheticSources();
    const { stdin, unmount } = render(<App synthetic pollSeconds={3600} now={() => NOW} poll={() => pollAll(sources, NOW)} openUrl={(u) => opened.push(u)} />);
    await tick();
    stdin.write('o');
    await tick(20);
    expect(opened).toEqual(['https://gitlab.example.com/acme/infra/-/merge_requests/21']);
    unmount();
    await Promise.all(sources.map((s) => s.conn.close()));
  });

  it('hides a card on x, lists it under h with why, and restores it on u', async () => {
    const sources = await syntheticSources();
    const store = new MemoryStore();
    const { lastFrame, stdin, unmount } = render(<App synthetic pollSeconds={3600} now={() => NOW} poll={() => pollAll(sources, NOW)} store={store} />);
    await tick();
    expect(lastFrame()).toContain('NEEDS YOU NOW (6)');
    stdin.write('x');
    await tick(30);
    expect(lastFrame()).toContain('NEEDS YOU NOW (5)');
    expect(lastFrame()).toContain('1 hidden (h)');
    expect(lastFrame()).toContain('Done until it changes: OPS-70');
    expect(store.list()).toHaveLength(1);
    stdin.write('h');
    await tick(30);
    expect(lastFrame()).toContain('HIDDEN BY YOU');
    expect(lastFrame()).toContain('done: Pipeline on main failed after you merged');
    stdin.write('u');
    await tick(30);
    stdin.write('h');
    await tick(30);
    expect(lastFrame()).toContain('NEEDS YOU NOW (6)');
    expect(store.list()).toHaveLength(0);
    unmount();
    await Promise.all(sources.map((s) => s.conn.close()));
  });

  it('shows local agents, holds everything but "now" during focus, and lists what arrived after', async () => {
    const sources = await syntheticSources();
    let focus: { startedAt: string; until: string } | undefined;
    const sessions = [
      { id: 'a', kind: 'agent' as const, tool: 'claude-code', title: 'api', state: 'waiting' as const, waitingFor: 'permission' as const, cwd: '/w/api', detail: 'Permission to use Bash', startedAt: NOW.toISOString(), since: new Date(NOW.getTime() - 4 * 60_000).toISOString(), updatedAt: NOW.toISOString() },
      { id: 'b', kind: 'job' as const, tool: 'run', title: 'npm test', command: 'npm test', state: 'working' as const, startedAt: NOW.toISOString(), since: NOW.toISOString(), updatedAt: NOW.toISOString() },
    ];
    const { lastFrame, stdin, unmount } = render(
      <App synthetic pollSeconds={3600} localSeconds={3600} now={() => NOW} poll={() => pollAll(sources, NOW)} local={() => ({ sessions, focus })} setFocus={(f) => (focus = f)} />,
    );
    await tick();
    expect(lastFrame()).toContain('◐ Claude Code · api waiting for permission 4m · Permission to use Bash');
    expect(lastFrame()).toContain('● `npm test` working');
    expect(lastFrame()).toContain('NEEDS YOU NOW (7)');
    expect(lastFrame()).toContain('Claude Code in api needs your permission (4 min)');
    stdin.write('f');
    await tick(30);
    expect(focus?.until).toBe('2026-12-09T09:50:00.000Z'); // 10:50 local: the 11:00 review is 60 min away, so no cap
    expect(lastFrame()).toContain('FOCUS until 10:50');
    expect(lastFrame()).toContain('TODAY (9) · held while you focus');
    expect(lastFrame()).not.toContain('Your MR has merge conflicts');
    stdin.write('f');
    await tick(30);
    expect(focus).toBeUndefined();
    expect(lastFrame()).toContain('ARRIVED WHILE YOU FOCUSED');
    stdin.write('c');
    await tick(30);
    expect(lastFrame()).not.toContain('ARRIVED WHILE YOU FOCUSED');
    unmount();
    await Promise.all(sources.map((s) => s.conn.close()));
  });

  it('filters by text with / and clears with Esc', async () => {
    const sources = await syntheticSources();
    const { lastFrame, stdin, unmount } = render(<App synthetic pollSeconds={3600} now={() => NOW} poll={() => pollAll(sources, NOW)} />);
    await tick();
    stdin.write('/');
    await tick(20);
    for (const ch of 'PAY-1') {
      stdin.write(ch);
      await tick(10);
    }
    stdin.write('\r');
    await tick(30);
    const filtered = lastFrame() ?? '';
    expect(filtered).toContain('/PAY-1');
    expect(filtered).toContain('PAY-101: Add idempotency key');
    expect(filtered).not.toContain('WEB-215');
    stdin.write('\u001b');
    await tick(60);
    expect(lastFrame()).toContain('WEB-215');
    unmount();
    await Promise.all(sources.map((s) => s.conn.close()));
  });

  it('notifies about new cards only after the first poll', async () => {
    const seen: string[][] = [];
    let items: PollResult['items'] = [];
    const { stdin, unmount } = render(
      <App synthetic pollSeconds={3600} now={() => NOW} poll={async () => ({ items, stats: [] })} onNewCards={(c) => seen.push(c.map((x) => x.card.verdict.ruleId))} />,
    );
    await tick(150);
    items = [{ id: 'p', source: 'gitlab', kind: 'pipeline', mine: true, status: 'failed', title: 'x', createdAt: NOW.toISOString(), keys: ['b'] }];
    stdin.write('r');
    await tick(150);
    expect(seen).toEqual([['my-ci-failed']]);
    unmount();
  });
});
