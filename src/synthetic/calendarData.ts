/**
 * SYNTHETIC calendar events for the local day of `now`, shaped like
 * Google Calendar MCP `list_events` (`{ events: [{ id, summary, description, start: { dateTime }, end, attendees, htmlLink }] }`).
 */
export interface CalEvent {
  id: string;
  status: 'confirmed' | 'cancelled';
  summary: string;
  description?: string;
  htmlLink: string;
  start: { dateTime: string };
  end: { dateTime: string };
  attendees: Array<{ email: string; displayName: string; responseStatus: string }>;
}

const who = (id: string) => ({ email: `${id}@example.com`, displayName: id.replace('.', ' '), responseStatus: 'accepted' });

export function generateCalendar(now: Date): CalEvent[] {
  const at = (h: number, m: number) => {
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    return d;
  };
  const ev = (id: string, summary: string, h: number, m: number, minutes: number, people: string[], description?: string, status: CalEvent['status'] = 'confirmed'): CalEvent => {
    const start = at(h, m);
    return {
      id,
      status,
      summary,
      description,
      htmlLink: `https://calendar.example.com/event?eid=${id}`,
      start: { dateTime: start.toISOString() },
      end: { dateTime: new Date(start.getTime() + minutes * 60_000).toISOString() },
      attendees: people.map(who),
    };
  };
  return [
    ev('standup', 'Daily standup', 9, 30, 15, ['dev.user', 'ana.k', 'marko.p', 'jelena.s', 'nikola.v'], 'Yesterday, today, blockers.'),
    ev('pay101', 'PAY-101 refund idempotency: design review', 11, 0, 45, ['dev.user', 'marko.p', 'ana.k'], 'Agenda: 1) where to store idempotency keys 2) retry semantics 3) rollout plan'),
    ev('arch', 'Architecture guild', 12, 30, 30, ['dev.user', 'nikola.v'], 'Cancelled this week', 'cancelled'),
    ev('planning', 'Sprint 51 planning', 14, 0, 60, ['dev.user', 'ana.k', 'marko.p', 'jelena.s', 'nikola.v', 'team.lead'], 'Carry-over, capacity, and the priority of PAY-108.'),
    ev('oneonone', '1:1 with team lead', 16, 30, 30, ['dev.user', 'team.lead']),
  ];
}
