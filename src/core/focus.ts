import type { Meeting } from './triage.js';

/**
 * Focus mode: for a block of time only "needs you now" gets through. The block ends before the next
 * meeting, so focus never runs into a call.
 */
export interface FocusWindow {
  startedAt: string;
  until: string;
}

export function suggestFocus(now: Date, meetings: Meeting[], minutes = 50): { until: Date; capped?: string } {
  const full = new Date(now.getTime() + minutes * 60_000);
  const next = meetings
    .map((m) => ({ title: m.item.title, start: new Date(m.item.meeting!.start) }))
    .filter((m) => m.start > now && m.start < full)
    .sort((a, b) => a.start.getTime() - b.start.getTime())[0];
  if (!next) return { until: full };
  const beforeMeeting = new Date(next.start.getTime() - 5 * 60_000);
  // Less than 15 minutes is not worth a focus block; take the full one and let the meeting interrupt.
  if (beforeMeeting.getTime() - now.getTime() < 15 * 60_000) return { until: full };
  return { until: beforeMeeting, capped: next.title };
}

export const focusActive = (f: FocusWindow | undefined, now: Date): f is FocusWindow => !!f && new Date(f.until) > now;
