import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classify } from '../src/core/rules.js';
import { triage } from '../src/core/triage.js';
import { parseTaskArgs } from '../src/commands/task.js';
import { parseChoice } from '../src/commands/init.js';
import { readInboxDefaults } from '../src/commands/initRest.js';
import { victoriaServer } from '../src/commands/initHealth.js';
import { HealthMonitor, type HealthConfig } from '../src/health/monitor.js';
import { readVictoriaCount, readVictoriaLogs } from '../src/health/probes.js';
import { parseDue, TaskList, taskItems, validateTask, type Task } from '../src/local/tasks.js';
import { restConnection, type RestServer } from '../src/rest/http.js';
import { fromApp } from '../src/sources/argocd.js';
import { argocdSource, icsHttps, icsSource, jiraRestSource, nth } from '../src/sources/catalog.js';
import { icsMeetings } from '../src/sources/ics.js';
import { createAdapter } from '../src/sources/registry.js';
import { pollSource } from '../src/sources/runner.js';
import { defaultConfig, loadConfig } from '../src/config.js';

/** 0.4: tasks, ICS calendars, labeled Jira and Argo CD instances, VictoriaLogs, demo only on request. SYNTHETIC data. */
const NOW = new Date('2026-12-16T10:00:00Z'); // 11:00 in Belgrade (tests run with TZ=Europe/Belgrade)
const ctx = { now: NOW, blockingHours: 4, meetingSoonMinutes: 15, deployStuckMinutes: 30 };

class MemKv {
  data = new Map<string, unknown>();
  get<T>(k: string) {
    return this.data.get(k) as T | undefined;
  }
  put(k: string, v: unknown) {
    this.data.set(k, JSON.parse(JSON.stringify(v)));
  }
}

describe('tasks', () => {
  it('reads due dates in local time, date-only as the end of the day', () => {
    const d = parseDue('2026-12-19', NOW);
    expect(d).toMatchObject({ dateOnly: true });
    expect(new Date((d as { due: string }).due).getHours()).toBe(23);
    const t = parseDue('17:00', NOW) as { due: string; dateOnly: boolean };
    expect(new Date(t.due).getHours()).toBe(17);
    expect(t.dateOnly).toBe(false);
    expect(new Date((parseDue('tomorrow 9:30', NOW) as { due: string }).due).getDate()).toBe(17);
    expect((parseDue('+2h', NOW) as { due: string }).due).toBe('2026-12-16T12:00:00.000Z');
    expect(parseDue('2026-12-19T17:00:00Z', NOW)).toEqual({ due: '2026-12-19T17:00:00.000Z', dateOnly: false });
    expect(parseDue('next friday', NOW)).toHaveProperty('error');
    expect(parseDue('2026-02-30', NOW)).toHaveProperty('error');
    expect(parseDue('25:00', NOW)).toHaveProperty('error');
  });

  it('validates fields: title needed, known priority and severity, http links only', () => {
    expect(validateTask({}, NOW)).toEqual({ error: 'a task needs a title' });
    expect(validateTask({ title: 'x', priority: 'P9' as never }, NOW)).toHaveProperty('error');
    expect(validateTask({ title: 'x', severity: 'huge' as never }, NOW)).toHaveProperty('error');
    expect(validateTask({ title: 'x', link: 'javascript:alert(1)' }, NOW)).toEqual({ error: 'link must start with http:// or https://' });
    const ok = validateTask({ title: ' Write the runbook ', priority: 'p2' as never, severity: 'HIGH' as never, link: 'https://wiki.example.com/x', goal: 'on-call ready', due: 'today' }, NOW);
    expect(ok).toMatchObject({ task: { title: 'Write the runbook', priority: 'P2', severity: 'high', goal: 'on-call ready', dueDateOnly: true } });
  });

  it('adds, edits, finishes and removes; done tasks leave the inbox', () => {
    const list = new TaskList(new MemKv());
    const a = list.add({ title: 'Review the release notes', priority: 'P3' }, NOW) as { task: Task };
    expect(list.open()).toHaveLength(1);
    const e = list.update(a.task.id.slice(0, 4), { due: '15:00', goal: '' }, NOW) as { task: Task };
    expect(e.task.due).toBeDefined();
    expect(e.task.updatedAt).toBe(NOW.toISOString());
    list.done(a.task.id, NOW);
    expect(list.open()).toHaveLength(0);
    expect(taskItems(list.all())).toHaveLength(0);
    list.done(a.task.id, NOW, true);
    expect(taskItems(list.all())[0]).toMatchObject({ id: `tasks:task:${a.task.id}`, kind: 'task', keys: [`task:${a.task.id}`] });
    expect(list.remove(a.task.id, NOW)?.id).toBe(a.task.id);
    expect(list.all()).toHaveLength(0);
  });

  it('ranks by due date and priority: overdue and urgent now, today, later in the digest', () => {
    const item = (t: Partial<Task>) => taskItems([{ id: 'abcd1234', title: 'T', priority: 'P3', createdAt: NOW.toISOString(), ...t }])[0]!;
    const v = (t: Partial<Task>) => classify(item(t), ctx);
    expect(v({ due: '2026-12-16T08:00:00Z' })).toMatchObject({ bucket: 'now', ruleId: 'task-overdue' });
    expect(v({ due: '2026-12-16T10:30:00Z' })).toMatchObject({ bucket: 'now', ruleId: 'task-due-soon', reason: 'Your task is due 11:30 · P3' });
    expect(v({ due: '2026-12-16T15:00:00Z' })).toMatchObject({ bucket: 'today', ruleId: 'task-today' });
    expect(v({ priority: 'P1', due: '2026-12-16T15:00:00Z' })).toMatchObject({ bucket: 'now', ruleId: 'task-due-soon' });
    expect(v({ priority: 'P2' })).toMatchObject({ bucket: 'today' });
    expect(v({ due: '2026-12-19T22:59:00Z', dueDateOnly: true, goal: 'ship refund fix' })).toMatchObject({ bucket: 'digest', reason: 'Your task, due Sat 19 Dec · P3 · goal: ship refund fix' });
    // A date-only task due today is not "overdue" during the day.
    expect(v({ due: '2026-12-16T22:59:00Z', dueDateOnly: true })).toMatchObject({ bucket: 'today', reason: 'Your task, due today · P3' });
  });

  it('task flags: unknown options are refused, a value is required', () => {
    expect(parseTaskArgs(['Fix', 'it', '--priority', 'P1', '--due=today'])).toEqual({ input: { priority: 'P1', due: 'today' }, rest: ['Fix', 'it'] });
    expect(parseTaskArgs(['--prio', 'P1'])).toEqual({ error: 'unknown option --prio' });
    expect(parseTaskArgs(['--goal'])).toEqual({ error: '--goal needs a value' });
  });
});

const ICS = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Synthetic//EN
BEGIN:VTIMEZONE
TZID:Central Europe Standard Time
BEGIN:STANDARD
DTSTART:16010101T030000
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:16010101T020000
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
UID:standup-1
SUMMARY:Team standup
DTSTART;TZID=Central Europe Standard Time:20261201T093000
DTEND;TZID=Central Europe Standard Time:20261201T094500
RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR
DESCRIPTION:Join: https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0?context=abc
ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@example.com
END:VEVENT
BEGIN:VEVENT
UID:standup-1
RECURRENCE-ID;TZID=Central Europe Standard Time:20261216T093000
SUMMARY:Team standup (moved)
DTSTART;TZID=Central Europe Standard Time:20261216T120000
DTEND;TZID=Central Europe Standard Time:20261216T121500
END:VEVENT
BEGIN:VEVENT
UID:review-2
SUMMARY:PAY-12 design review
DTSTART:20261216T140000Z
DTEND:20261216T150000Z
ATTENDEE;PARTSTAT=DECLINED:mailto:me@example.com
END:VEVENT
BEGIN:VEVENT
UID:cancelled-3
SUMMARY:Planning
STATUS:CANCELLED
DTSTART:20261216T130000Z
DTEND:20261216T140000Z
END:VEVENT
BEGIN:VEVENT
UID:holiday-4
SUMMARY:Office closed
DTSTART;VALUE=DATE:20261216
DTEND;VALUE=DATE:20261217
END:VEVENT
END:VCALENDAR
`;

describe('ICS calendar', () => {
  const from = new Date('2026-12-15T23:00:00Z');
  const to = new Date('2026-12-16T23:00:00Z');

  it('expands recurring meetings, applies moved occurrences and the calendar time zone', () => {
    const m = icsMeetings(ICS, from, to);
    expect(m.map((x) => x.title)).toEqual(['Team standup (moved)', 'PAY-12 design review']);
    // 12:00 Central European time is 11:00 UTC.
    expect(m[0]!.start.toISOString()).toBe('2026-12-16T11:00:00.000Z');
  });

  it('leaves out declined, cancelled and all-day events; finds the Teams join link', () => {
    const m = icsMeetings(ICS, new Date('2026-12-16T23:00:00Z'), new Date('2026-12-17T23:00:00Z'), { email: 'Me@Example.com' });
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ title: 'Team standup', start: new Date('2026-12-17T08:30:00Z') });
    expect(m[0]!.url).toMatch(/^https:\/\/teams\.microsoft\.com\/l\/meetup-join\//);
    expect(icsMeetings(ICS, from, to, { email: 'me@example.com' }).map((x) => x.title)).toEqual(['Team standup (moved)']);
  });

  it('polls a link with one GET and makes meeting cards; an HTML page is a clear error', async () => {
    let body = ICS;
    const server: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/calendar' });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/owa/calendar/x/reachcalendar.ics?k=1`;
    try {
      const config = { ...icsSource({ label: 'Outlook' }), server: { transport: 'rest' as const, baseUrl: url } };
      const conn = restConnection(config.server as RestServer);
      const r = await pollSource({ adapter: createAdapter(config), conn, config }, NOW);
      expect(r.stats.errors).toEqual([]);
      expect(r.items.map((i) => i.title)).toEqual(['Team standup (moved)', 'PAY-12 design review']);
      expect(r.items[1]!.keys).toContain('issue:PAY-12');
      const t = triage(r.items, new Date('2026-12-16T10:50:00Z'));
      expect(t.meetings[0]?.verdict.reason).toBe('Starts in 10 min');
      body = '<html>Sign in</html>';
      const bad = await pollSource({ adapter: createAdapter(config), conn, config }, NOW);
      expect(bad.stats.errors.join(' ')).toMatch(/did not return a calendar/);
    } finally {
      server.close();
    }
  });

  it('keeps the link secret and turns webcal into https', () => {
    expect(icsSource({}).server).toMatchObject({ baseUrl: '${CALENDAR_ICS_URL}' });
    expect(icsHttps(' webcal://outlook.office365.com/owa/calendar/a/b/calendar.ics ')).toBe('https://outlook.office365.com/owa/calendar/a/b/calendar.ics');
  });
});

describe('several Jira and Argo CD instances', () => {
  it('numbers ids and token variables', () => {
    expect(nth('jira', 'JIRA_AUTH', 0)).toEqual({ id: 'jira', envName: 'JIRA_AUTH' });
    expect(nth('argocd', 'ARGOCD_TOKEN', 2)).toEqual({ id: 'argocd-3', envName: 'ARGOCD_TOKEN_3' });
    expect(jiraRestSource({ id: 'jira-2', envName: 'JIRA_AUTH_2', label: 'Incidents', siteUrl: 'https://acme.example.atlassian.net' })).toMatchObject({
      id: 'jira-2',
      server: { headers: { Authorization: 'Basic ${JIRA_AUTH_2}' } },
      options: { label: 'Incidents' },
    });
    expect(argocdSource({ id: 'argocd-2', envName: 'ARGOCD_TOKEN_2', baseUrl: 'https://argo.example.com', label: 'Prod' }).server).toMatchObject({ env: { ARGOCD_API_TOKEN: '${ARGOCD_TOKEN_2}' } });
  });

  it('shows the Argo CD instance on app cards', () => {
    const app = fromApp('argocd-2', { metadata: { name: 'payments-api', namespace: 'argocd' }, spec: { project: 'default' }, status: { health: { status: 'Degraded' }, sync: { status: 'Synced' } } } as never, 'https://argo.example.com', 'Prod cluster');
    expect(app.app?.instance).toBe('Prod cluster');
    expect(classify(app, ctx).reason).toBe('payments-api (Prod cluster) is Degraded, Synced');
  });

  it('reads one or several Jiras, Argo CD instances and VictoriaLogs from a profile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'di-profile-'));
    const file = join(dir, 'team.viperterm-profile.json');
    writeFileSync(
      file,
      JSON.stringify({
        name: 'Acme',
        inbox: {
          jira: [
            { label: 'Spring', site: 'https://acme.example.atlassian.net', boards: [{ id: 777, name: 'Spring board' }] },
            { label: 'Incidents', site: 'https://acme.example.atlassian.net', boards: [888] },
          ],
          argocd: [{ label: 'Test', url: 'https://argo-test.example.com' }, { url: 'https://argo.example.com', search: '-prod' }, { label: 'no url' }],
          victorialogs: { url: 'https://logs.example.com/select/vmui/', serviceField: 'service_name' },
        },
      }),
    );
    const d = readInboxDefaults(file);
    expect(d).toMatchObject({ jira: { label: 'Spring', boards: [{ id: 777, name: 'Spring board' }] }, jiras: [{}, { label: 'Incidents', boards: [{ id: 888 }] }] });
    expect((d as { argocd: unknown[] }).argocd).toEqual([{ label: 'Test', url: 'https://argo-test.example.com' }, { url: 'https://argo.example.com', search: '-prod' }]);
    expect(d).toMatchObject({ victorialogs: { serviceField: 'service_name' } });
    // The old single-object form still works.
    writeFileSync(file, JSON.stringify({ inbox: { jira: { site: 'https://acme.example.atlassian.net', boards: [777] } } }));
    expect(readInboxDefaults(file)).toMatchObject({ jira: { boards: [{ id: 777 }] }, jiras: [{ boards: [{ id: 777 }] }] });
  });

  it('wizard choices: numbers to indexes', () => {
    expect(parseChoice('1, 3', 4)).toEqual([0, 2]);
    expect(parseChoice('3 3 9 x', 4)).toEqual([2]);
    expect(parseChoice('', 4)).toEqual([]);
  });
});

describe('VictoriaLogs', () => {
  it('parses JSON lines and stats answers', () => {
    expect(readVictoriaLogs([{ _msg: 'Timeout after 5003ms', _time: 't' }, { _msg: '' }])).toEqual({ value: ['Timeout after 5003ms'] });
    expect(readVictoriaLogs({ oops: 1 })).toHaveProperty('error');
    expect(readVictoriaCount({ status: 'success', data: { resultType: 'vector', result: [{ metric: {}, value: [1, '42'] }] } })).toBe(42);
    expect(readVictoriaCount({ data: { result: [] } })).toBe(0);
    expect(readVictoriaCount(undefined)).toBeUndefined();
  });

  it('builds the server from the UI link, with an optional token and tenant', () => {
    expect(victoriaServer('https://logs.example.com/select/vmui/?#/?query=*', { token: true, accountId: '12', projectId: '3' })).toEqual({
      transport: 'rest',
      baseUrl: 'https://logs.example.com',
      headers: { Authorization: 'Bearer ${VICTORIALOGS_TOKEN}', AccountID: '12', ProjectID: '3' },
      timeoutMs: 20_000,
    });
    expect(victoriaServer('https://logs.example.com/')).toMatchObject({ headers: {} });
  });

  it('a health check reads error lines and the exact count over REST (GET only, the window in start/end)', async () => {
    const seen: string[] = [];
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      seen.push(`${req.method} ${url.pathname} ${url.searchParams.get('query')} ${req.headers.authorization ?? ''}`);
      if (url.pathname === '/select/logsql/query') {
        res.writeHead(200, { 'content-type': 'application/stream+json' });
        res.end('{"_msg":"Timeout after 5003ms for order 81723"}\n{"_msg":"Timeout after 120ms for order 1"}\n');
      } else if (url.pathname === '/select/logsql/stats_query') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: [{ metric: { __name__: 'errors' }, value: [0, '30'] }] } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const cfg: HealthConfig = { servers: { victorialogs: { transport: 'rest', baseUrl: base, headers: { Authorization: 'Bearer t0k' } } }, services: [{ name: 'payments-api', match: 'payments', victorialogs: { query: 'service_name:="payments-api" i(error)' } }] };
      const mon = new HealthMonitor(cfg, new MemKv());
      const errors: string[] = [];
      const m = await mon.measure(cfg.services[0]!, new Date('2026-12-16T09:45:00Z'), new Date('2026-12-16T10:00:00Z'), errors, true);
      await mon.close();
      expect(errors).toEqual([]);
      expect(m.errorLinesPerMin).toBe(2); // 30 errors in 15 minutes, from stats, not the 2 sampled lines
      expect(m.signatures?.[0]?.count).toBe(2);
      expect(seen.every((s) => s.startsWith('GET /select/logsql/'))).toBe(true);
      expect(seen.some((s) => s.includes('| stats count() errors'))).toBe(true);
      expect(seen[0]).toContain('Bearer t0k');
    } finally {
      server.close();
    }
  });
});

describe('demo only on request', () => {
  it('without a config the stream has no sources and is not synthetic; --demo still gives the demo', async () => {
    const prev = process.env.DEV_INBOX_HOME;
    process.env.DEV_INBOX_HOME = mkdtempSync(join(tmpdir(), 'di-home-'));
    try {
      const c = await loadConfig(undefined, { noDemo: true });
      expect(c).toMatchObject({ synthetic: false, unconfigured: true, sources: [] });
      expect(c.health).toBeUndefined();
      expect((await loadConfig(undefined, { demo: true, noDemo: true })).synthetic).toBe(true);
      expect((await loadConfig()).synthetic).toBe(true); // the TUI keeps its demo-first start
      // A settings-only file is not set up either.
      writeFileSync(join(process.env.DEV_INBOX_HOME, 'config.json'), JSON.stringify({ pollSeconds: 30 }));
      expect(await loadConfig(undefined, { noDemo: true })).toMatchObject({ unconfigured: true, sources: [], pollSeconds: 30 });
      expect(defaultConfig().sources.length).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) delete process.env.DEV_INBOX_HOME;
      else process.env.DEV_INBOX_HOME = prev;
    }
  });
});
