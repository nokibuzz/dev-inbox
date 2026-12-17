import ICAL from 'ical.js';
import { readFile } from 'node:fs/promises';
import { issueKeys, type InboxItem } from '../core/item.js';
import type { PollContext, SourceAdapter, SourceConfig } from './types.js';

/**
 * A calendar from an ICS (iCalendar) link: Outlook and Teams ("Publish a calendar" → ICS link), Google
 * ("Secret address in iCal format"), Apple, Fastmail. No app registration and no sign-in: the secret link
 * is the access, so it is kept in secrets.env (CALENDAR_ICS_URL), never in config.json.
 * One GET per poll. Recurring meetings, moved and cancelled occurrences and the calendar's own time zones
 * are expanded by ical.js. Today's meetings (and the next few hours after midnight) become meeting items.
 */
export interface IcsOptions {
  /** Shown on cards when you have more than one calendar, e.g. "Outlook" or "Team calendar". */
  label?: string;
  /** A local .ics file instead of a link (an export, or tests). */
  file?: string;
  /** Your e-mail: meetings you declined are left out. */
  email?: string;
  /** Hours after now that still count, for meetings just after midnight. Default 3. */
  aheadHours?: number;
}

export interface IcsMeeting {
  uid: string;
  title: string;
  start: Date;
  end: Date;
  attendees: string[];
  agenda?: string;
  url?: string;
  location?: string;
}

const TEAMS_JOIN = /https:\/\/teams\.microsoft\.com\/l\/meetup-join\/[^\s"<>)]+/i;
const ANY_JOIN = /https:\/\/(?:[\w-]+\.)?(?:zoom\.us\/j|meet\.google\.com|teams\.live\.com\/meet|webex\.com\/meet)[^\s"<>)]*/i;

const mailOf = (v: unknown) => (typeof v === 'string' ? v.replace(/^mailto:/i, '').toLowerCase() : '');

/**
 * Meetings in [from, to) from ICS text. All-day events, cancelled ones and (with `email`) declined ones
 * are left out. Unknown time zones are read as local time.
 */
export function icsMeetings(text: string, from: Date, to: Date, opts: { email?: string } = {}): IcsMeeting[] {
  const root = new ICAL.Component(ICAL.parse(text));
  for (const tz of root.getAllSubcomponents('vtimezone')) {
    try {
      ICAL.TimezoneService.register(tz);
    } catch {
      // A time zone ical.js cannot read: its events are read as local time.
    }
  }
  const vevents = root.getAllSubcomponents('vevent');
  const masters = new Map<string, InstanceType<typeof ICAL.Event>>();
  const exceptions: InstanceType<typeof ICAL.Event>[] = [];
  for (const v of vevents) {
    const e = new ICAL.Event(v);
    if (e.isRecurrenceException()) exceptions.push(e);
    else masters.set(e.uid, e);
  }
  for (const x of exceptions) masters.get(x.uid)?.relateException(x);
  // An exception whose master is missing (shared single occurrence) stands on its own.
  const loose = exceptions.filter((x) => !masters.has(x.uid));
  const me = opts.email?.toLowerCase();
  const out: IcsMeeting[] = [];
  const add = (item: InstanceType<typeof ICAL.Event>, start: InstanceType<typeof ICAL.Time>, end: InstanceType<typeof ICAL.Time>) => {
    if (start.isDate) return; // all day: holidays, out of office
    const comp = item.component;
    if (String(comp.getFirstPropertyValue('status') ?? '').toUpperCase() === 'CANCELLED') return;
    if (/^(canceled|cancelled|otkazano):/i.test(item.summary ?? '')) return;
    const attendees = comp.getAllProperties('attendee');
    if (me) {
      const mine = attendees.find((a) => mailOf(a.getFirstValue()) === me);
      if (String(mine?.getParameter('partstat') ?? '').toUpperCase() === 'DECLINED') return;
    }
    const s = start.toJSDate();
    const e = end.toJSDate();
    if (e <= from || s >= to) return;
    const description = String(item.description ?? '');
    const location = String(item.location ?? '') || undefined;
    const url = String(comp.getFirstPropertyValue('url') ?? '') || undefined;
    const join = TEAMS_JOIN.exec(`${location ?? ''} ${description}`)?.[0] ?? ANY_JOIN.exec(`${location ?? ''} ${description}`)?.[0];
    out.push({
      uid: item.uid,
      title: item.summary || '(no title)',
      start: s,
      end: e,
      attendees: attendees.map((a) => mailOf(a.getFirstValue())).filter(Boolean),
      agenda: description.replace(/\s+/g, ' ').trim().slice(0, 500) || undefined,
      url: join ?? (url && /^https?:\/\//i.test(url) ? url : undefined),
      location,
    });
  };
  for (const ev of [...masters.values(), ...loose]) {
    if (!ev.isRecurring()) {
      add(ev, ev.startDate, ev.endDate);
      continue;
    }
    const it = ev.iterator();
    // Long-running series: stop at the window end, and after a hard cap (a broken RRULE must not spin).
    for (let n = 0, next = it.next(); next && n < 5000; n++, next = it.next()) {
      if (next.toJSDate() >= to) break;
      const d = ev.getOccurrenceDetails(next);
      add(d.item, d.startDate, d.endDate);
    }
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}

export function createIcsAdapter(config: SourceConfig): SourceAdapter {
  const id = config.id;
  const opts = (config.options ?? {}) as IcsOptions;
  return {
    id,
    type: 'ics',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      let text: string | undefined;
      if (opts.file) {
        try {
          text = await readFile(opts.file, 'utf8');
        } catch (err) {
          ctx.warn(`cannot read ${opts.file}: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        }
      } else text = await ctx.call<string>('GET ', { $raw: true });
      if (text === undefined) return [];
      if (!/BEGIN:VCALENDAR/i.test(text)) {
        ctx.warn('the link did not return a calendar (ICS): check the link, or a sign-in page answered');
        return [];
      }
      const from = new Date(ctx.now);
      from.setHours(0, 0, 0, 0);
      const to = new Date(Math.max(from.getTime() + 86_400_000, ctx.now.getTime() + (opts.aheadHours ?? 3) * 3_600_000));
      let meetings: IcsMeeting[];
      try {
        meetings = icsMeetings(text, from, to, { email: opts.email });
      } catch (err) {
        ctx.warn(`the calendar could not be read: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
        return [];
      }
      ctx.note?.(`${opts.label ?? 'calendar'}: ${meetings.length} meeting${meetings.length === 1 ? '' : 's'} today`);
      return meetings.map((m): InboxItem => ({
        id: `${id}:meeting:${m.uid}:${m.start.toISOString()}`,
        source: id,
        kind: 'meeting',
        title: m.title,
        url: m.url,
        project: opts.label,
        createdAt: m.start.toISOString(),
        meeting: { start: m.start.toISOString(), end: m.end.toISOString(), attendees: m.attendees, agenda: m.agenda },
        labels: ['calendar'],
        keys: [`meeting:${m.uid}:${m.start.toISOString()}`, ...issueKeys(m.title, m.agenda)],
      }));
    },
  };
}
