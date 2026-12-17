# 0010: Your own tasks, a calendar by ICS link, several Jira and Argo CD instances, VictoriaLogs

Status: accepted (December 2026)

## Context

The second team round asked for: tasks a developer types in (priority, severity, due date, goal, link), a
calendar from Teams/Outlook without an admin, more than one Jira (a sprint board and an incident board) and more
than one Argo CD (test, prod, a data cluster), VictoriaLogs for health checks with a personal access token, a
choice of health tools in the wizard, and no demo cards in ViperTerm once the inbox is set up.

## Decision

1. **Tasks are local items, not a source.** They are stored in the existing SQLite key-value store (`tasks`),
   become `InboxItem`s of kind `task`, and go through the same rules as everything else (overdue and due soon:
   now; due today or P1/P2: today; the rest: digest). Done tasks are pruned after 14 days. A task link must be
   http(s). `task … --stdin --json` lets ViperTerm send a form as JSON on stdin, so no field ever reaches a
   shell command line.
2. **Calendar by ICS link first.** Outlook (Settings → Calendar → Shared calendars → Publish) and Google both
   publish a secret ICS link that needs no app registration. It is fetched with one GET (REST transport,
   `$raw`) and parsed with ical.js (MPL-2.0, no dependencies), which handles VTIMEZONE (including Windows zone
   names), recurrence and moved occurrences. All-day, cancelled and declined events are dropped; at most 5000
   occurrences are expanded. The link is a secret (`CALENDAR_ICS_URL` in secrets.env). An answer that is not a
   VCALENDAR (often a sign-in page) is reported as such. Microsoft Graph stays for tenants that allow it.
3. **Meetings reach ViperTerm and alerts.** Meetings were kept out of the buckets; the events stream now sends
   today's meetings as cards (`meeting:` ids), and `meetingAlerts` sends "starting soon" once per meeting from
   the inbox and the daemon.
4. **Several instances are numbered sources.** A second Jira is `jira-2` with `JIRA_AUTH_2`, a second Argo CD
   `argocd-2` with `ARGOCD_TOKEN_2`. Each has a label; cards show it ("payments-api (Prod)", "PAY-12 ·
   Incident Management"). With 2–6 boards, "assigned to me" runs per board so the card says which board.
5. **VictoriaLogs over its HTTP API.** `/select/logsql/query` (JSON lines) for error lines and
   `/select/logsql/stats_query` for the count, inside the same before/after comparison as Loki. VictoriaLogs has
   no auth of its own; an optional token goes to the proxy as a bearer token, and the tenant as
   `AccountID`/`ProjectID` headers.
6. **Demo only on request for `events`.** Without a config, `events` streams nothing but `ready` with
   `configured: false` (and local agents and tasks); `--demo` gives synthetic cards. The TUI keeps its demo
   start, because there a person sees the SYNTHETIC banner.

## Consequences

- No new network write paths: still GET only, still read-only.
- The events protocol stays 1; `configured`, `kind` and `task` are additive fields.
- ICS needs the publishing option, which an Exchange admin can turn off; then Graph or nothing.
- None of this is tested against a real Outlook link, a real second Jira or a real VictoriaLogs yet.
