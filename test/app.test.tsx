import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import type { InboxEvent } from '../src/core/event.js';
import { App } from '../src/ui/App.js';

const event: InboxEvent = {
  id: 'gitlab:todo:1',
  source: 'gitlab',
  kind: 'review_requested',
  title: 'Add idempotency key to refund endpoint',
  project: 'acme/payments-api',
  url: 'https://gitlab.example.com/acme/payments-api/-/merge_requests/10',
  author: 'ana.k',
  createdAt: '2026-12-09T08:00:00Z',
  target: { type: 'merge_request', ref: 'acme/payments-api!10' },
};

describe('App', () => {
  it('labels synthetic data and lists events', async () => {
    const { lastFrame, unmount } = render(
      <App
        synthetic
        pollSeconds={3600}
        now={() => new Date('2026-12-09T09:00:00Z')}
        fetchAll={async () => ({ events: [event], stats: [{ source: 'gitlab', toolCalls: 5, bytes: 10, ms: 3, errors: [] }] })}
      />,
    );
    await new Promise((r) => setTimeout(r, 50));
    const frame = lastFrame() ?? '';
    expect(frame).toContain('SYNTHETIC DATA');
    expect(frame).toContain('REVIEW');
    expect(frame).toContain('1h');
    expect(frame).toContain('acme/payments-api!10');
    unmount();
  });

  it('polls once on mount even when props are new functions every render', async () => {
    let calls = 0;
    const { unmount, rerender } = render(
      <App synthetic pollSeconds={3600} fetchAll={async () => (calls++, { events: [], stats: [] })} />,
    );
    await new Promise((r) => setTimeout(r, 50));
    rerender(<App synthetic pollSeconds={3600} fetchAll={async () => (calls++, { events: [], stats: [] })} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(1);
    unmount();
  });
});
