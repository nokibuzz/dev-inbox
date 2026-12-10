import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import { pollAll, type ConnectedSource, type PollResult } from '../src/sources/runner.js';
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
    expect(frame).toContain('NEEDS YOU NOW (4)');
    expect(frame).toContain('Your pipeline failed on');
    expect(frame).toContain('marko.p has been waiting 26h for your review');
    expect(frame).toContain('prep: acme/payments-api!10');
    expect(frame).toMatch(/DIGEST \(\d+\) · d to show/);
    expect(frame).not.toContain('mentioned you');
    stdin.write('d');
    await tick();
    expect(lastFrame()).toContain('mentioned you');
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
    expect(opened).toEqual(['https://gitlab.example.com/acme/payments-api/-/pipelines/70001']);
    unmount();
    await Promise.all(sources.map((s) => s.conn.close()));
  });
});
