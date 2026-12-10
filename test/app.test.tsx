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
    const { lastFrame, stdin, unmount } = render(<App synthetic pollSeconds={3600} now={() => NOW} poll={() => pollAll(sources, NOW)} />);
    await tick();
    const frame = lastFrame() ?? '';
    expect(frame).toContain('SYNTHETIC DATA');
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
});
