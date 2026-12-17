# Dev Inbox

**A terminal inbox for developers and their coding agents.**

Dev Inbox answers three questions, all in one place:

1. **Who is waiting on me?** Colleagues who wait for your review or approval, *and* your Claude Code or Codex
   sessions that wait for your permission.
2. **Did something of mine break?** Your pipeline, your merge after it reached `main`, the Argo CD app that runs
   your commit, and the long command you started an hour ago.
3. **What is my day?** Today's meetings, with the MRs and tickets you should look at before each one.
4. **Is my deploy really fine?** After your change goes out, Dev Inbox watches Grafana and Sentry for a while and
   tells you "healthy, compared with before" or "problem: look here first".

It reads GitLab, Jira, Argo CD and Google Calendar through their official **MCP** servers, merges related
notifications into one card, and sorts every card into **needs you now**, **today** or **digest**. Every card
says *why* in one sentence: "Marko P has been waiting 26h for your review".

```
Dev Inbox SYNTHETIC SOURCES  gitlab 20 · jira 3 · calendar 1 · argocd 1 calls · 41 items → 24 cards · 10:00

11:00–11:45 PAY-101 refund idempotency: design review · 3 people · prep: acme/payments-api!10
◐ Claude Code · payments-api waiting for permission 2m · Claude needs your permission to use Bash

NEEDS YOU NOW (8)
› AGENT   Claude Code in payments-api needs your permission (2m)    payments-api
  HEALTH  payments-worker-prod after your deploy: errors 9.3×, ne…  PAY-112: Batch settlement writes +2
  DEPLOY  payments-api-prod is Degraded after your deploy           PAY-99: Cache exchange rates for 60 seconds
  CI      Your pipeline failed on dev.user/pay-102-retry-kafka      PAY-102: Retry Kafka producer on transient… +3
  REVIEW  Marko P has been waiting 26h for your review · 5 files …  PAY-101: Add idempotency key to refund…
TODAY (9)
  REVIEW  Codex MR to review · 1 file · CI passed                   WEB-220: Show a retry banner when checkout…
  MR      Waiting 31h for review by marko.p                         PAY-111: Handle a null currency in the…
  DEPLOY  Not deployed 1h after the pipeline passed                 AUTH-30: Upgrade the JWT library
```

> **Status: work in progress, not released.** The GitLab, Jira, Argo CD, calendar, Grafana and Sentry data in
> the demo is **synthetic**: local MCP servers that use the official tool names. Local agents, jobs, focus, alerts
> and the CLI are real. Real servers are not tested yet (see [Sources](#sources)). Ranking and health verdicts use
> rules only. An optional model can explain a card; it is off by default.

## Try it in one minute

Needs Node.js 22 or newer.

```bash
git clone https://github.com/nokibuzz/dev-inbox.git && cd dev-inbox
npm install && npm run build
node dist/cli.js demo
```

`demo` runs a scripted 40-second story with **synthetic** data in a temporary folder:

1. Two Claude Code sessions start.
2. One of them asks for permission. You get a desktop notification and a card in *needs you now*.
3. `npm test` fails.
4. The other session finishes.
5. Focus starts.

Your real inbox is not touched.

The plain inbox with demo data: `node dist/cli.js --demo` (add `DEV_INBOX_NOW=2026-12-09T09:00:00Z` for the
same view every run).

## Set it up for real

```bash
node dist/cli.js wizard    # a menu: pick one part (Jira, GitLab, Argo CD, calendar, alerts, Teams, health, agent hooks); also /wizard in the inbox
node dist/cli.js wizard jira   # only that part
node dist/cli.js wizard --profile team.viperterm-profile.json   # with your team's defaults (hosts, boards, groups)
node dist/cli.js doctor    # what works (✓), what to fix (✗), what is off (–), not tested (? with --offline)
node dist/cli.js doctor --copy   # the same, redacted (no hosts, e-mails, tokens, home path), for a bug report
node dist/cli.js           # the inbox
```

The first time you open the inbox, a short **guide** walks you through it: what Dev Inbox watches, the three
groups, how to clear cards, your agents, focus, and the commands. Press `s` to skip it. Type `/guide` in the
inbox (or run `dev-inbox guide`) to see it again.

The `wizard` is a menu, not a long questionnaire. Every part shows its state (✓ works, ✗ needs a fix, – off,
· not set up) and what it holds (your boards, your Argo CD names). Pick one with ↑/↓ and Enter (or its number),
answer only its questions, and it is saved at once. `dev-inbox wizard <part>` opens one part directly
(`code`, `jira`, `deploys`, `calendar`, `agents`, `alerts`, `teams`, `health`, `service`); `--all` asks every part
in order. It shows where to create each token, reads tokens without echo, and writes:

- `~/.dev-inbox/config.json`: your sources and settings. No secrets.
- `~/.dev-inbox/secrets.env` (mode 600): tokens. The config refers to them as `${GITLAB_TOKEN}`.

The wizard changes `~/.claude/settings.json` (hooks, status line) and `~/.codex/hooks.json` (Codex hooks; approve
them once with `/hooks` in Codex) only after you say yes, and it makes a backup first.

**Test right away.** After you type a Jira or GitLab token, the wizard runs the real read-only poll once and shows
what it verified: the account, each board or group, and how many items came back. If the test fails, you get the
reason (login rejected, board not found, rate limit, a sign-in page instead of the API) and three choices: try
another token, keep the source off, or save it anyway. A Jira token rejected by the site is tried once more on the
Atlassian API gateway, so classic and scoped tokens both work without a question.

**Jira: paste the links you follow.** A board (`…/boards/128`), a dashboard (`…/jira/dashboards/12345`), a saved
filter (`…?filter=10042`) or a search (`…?jql=…`): copy it from the address bar. The site comes from the link. You
name each one ("Payments sprint", "Incidents"), and that name is the **category** every card shows; a card about an issue
on none of them says `Jira · other`. A dashboard is read through the filters of its gadgets (once an hour); if none
is found, doctor says so and asks for the board or filter link instead.

**Several Jira sites, several Argo CD instances.** After the first Jira, the wizard offers another one and asks
what to call it ("Incident Management"). Argo CD works the same way: each instance gets a name ("Test cluster",
"Prod") and its own token. The same Atlassian account can be reused for a second Jira on the same site.

**Calendar (`dev-inbox wizard calendar`).** Pick one or more: an Outlook or Google calendar link (ICS, no admin and no app registration),
Google Calendar through MCP, or Teams/Outlook through Microsoft Graph. See [docs/calendar-ics.md](docs/calendar-ics.md).

**Health checks (`dev-inbox wizard health`).** Pick one or more: Grafana (Prometheus and Loki), Sentry, VictoriaLogs (with an optional
personal access token and tenant), or an HTTP health endpoint.

**Team defaults.** `--profile <file>` reads the `inbox` section of a ViperTerm team profile: Jira site and board
ids (one Jira or a list, each with a name), GitLab URL and groups, Argo CD instances, the VictoriaLogs URL,
Microsoft tenant and app id. Press Enter to accept each default. Profiles never carry
tokens: a profile with a token field is refused. In ViperTerm, **Setup** in the Inbox panel passes the active
profile for you.

**Running it again** is safe. For each source you set up before it asks: **keep**, **reconfigure** or **turn off**
(turned off shows as `–` in doctor, not `✗`). Leave a token empty and it offers to **set that source up later**: the
source is saved but stays off until you add the token.

**Doctor tests real queries.** For each source it connects, checks the tools, and runs the source's read-only
poll once, the same calls the inbox makes. A server that lists its tools but refuses the query (a 401 from Jira,
for example) shows as `✗ … query failed`, with a hint: sign-in rejected, no permission, not found, or no answer
(VPN). `--offline` skips the network and marks configured sources `? not tested`.

```
Dev Inbox doctor
  ✓ node             v22.23.2
  ✓ config           ~/.dev-inbox/config.json
  ✓ oauth            on (default) · off: dev-inbox feature oauth off
  ✓ gitlab           REST · signed in as dev · my MRs: 2 · assigned: 1 · review requests: 3 · 6 items · 410 ms
  ✗ jira             REST · failed (1/1 calls): HTTP 401 Unauthorized (/rest/api/3/myself) → login rejected: Atlassian e-mail or API token wrong, expired or revoked
  – google-calendar  not set up · meeting strip and meeting prep off
  ✓ claude hooks     agent status on
  – codex notify     not installed · Codex status off
```

## Features

### Triage

- **One card per change.** A red pipeline, its MR, the GitLab to-do and the Jira ticket share keys
  (`PAY-102`, the branch, the MR), so they become one card with `+3` linked items.
- **A reason on every card,** from ordered rules: first match wins, and each verdict names its rule.
- **Done means "done until it changes".** `x` hides a card. If anything in it changes, it comes back
  marked `↺`.
- **Snooze for a time or until something happens** (`s`, `S`, `e`). With `e` the card comes back when its
  status changes (the pipeline finished, a reviewer appeared), when it needs you now, or after your next meeting.
- **Nothing disappears silently.** `h` lists every hidden card and why it is hidden.

### Deploy follow-through

Each of your merges from the last 24 hours is followed to the pipeline on `main` and to the Argo CD app that
runs the commit (matched by image tag or sync revision):

- "Pipeline on main failed after you merged OPS-70" goes to *needs you now*.
- "payments-api-prod is Degraded after your deploy" goes to *needs you now*.
- "Not deployed 1h after the pipeline passed" goes to *today*.
- "Deployed and healthy" goes to the *digest*.

### Your coding agents and long commands

- **Claude Code sessions show up with no setup.** Dev Inbox reads `claude agents --json` (Claude Code 2.1.139
  or newer) every few seconds: every interactive and background session, working, waiting or idle. A session
  that ended without saying so disappears by itself.
- **Hooks make it instant and add detail,** for Claude Code and for Codex (`~/.codex/hooks.json`): working,
  waiting for your permission, done, or stopped with an error (API error, quota). A session that needs your
  permission is a *needs you now* card, like a blocked colleague. The hooks print nothing, always exit 0, and
  never store your prompt.
- **See what the agent changed.** When an agent stops, its card shows the branch, files changed, +/− lines and
  new files (`git diff --shortstat`, read-only), so you know at once whether a review is waiting.
- **`a` lists every agent and job,** also the working ones. `Enter` jumps to one.
- **`run -- <command>`** runs any command as usual and reports it. If it fails, you get a card. Ctrl+C is
  recorded as "interrupted", not as a failure. Secrets in the command line (`--token`, `KEY=…`, passwords
  in URLs) are masked before they are stored.
- **Jump to the agent.** `g` on an agent or job card (or `dev-inbox jump` from anywhere) brings its terminal
  pane to the front. This works with tmux panes, iTerm2 sessions, WezTerm panes, kitty windows (remote control
  on) and VS Code windows. Other terminals only get the app activated.

### After a deploy: is it really healthy?

Argo CD says *Healthy* when the pods run. It does not say whether your change broke something. When a deploy of
your change is seen (an Argo CD sync, or the pipeline passing when you have no Argo CD), Dev Inbox watches the
service for 15 minutes and compares it with the hour before:

- **Error rate and latency** from Prometheus, through the Grafana MCP server.
- **Error lines in Loki:** the same error with different numbers and ids counts as one. A line that was not
  there before the deploy is a lead.
- **New Sentry issues** first seen after the deploy.
- **Error lines in VictoriaLogs** (LogsQL), the same grouping as Loki. A personal access token is optional: it is
  sent as a bearer token to the proxy in front of VictoriaLogs (vmauth or similar).
- **An HTTP health endpoint**, if you give one.

Then one desktop notification (demo data, **synthetic**):

```
Check payments-worker-prod: problem 6 min after your deploy                       (urgent)
PAY-112: Batch settlement writes
error rate 19% (before 2.0%, 9.3×) · 1 new error line in the logs, top: "ERROR SettlementWriter - Batch 80340
failed: DuplicateKeyException: …" (8×) · 1 new Sentry issue: PAYW-7 "DuplicateKeyException: …" (43 events)
→ Start with Sentry PAYW-7 in com.acme.settlement.SettlementWriter.flush (<Sentry link>): it first appeared
after this deploy. Compare with the change: <MR link>. If it keeps getting worse, consider a rollback (your
decision: Dev Inbox changes nothing).
```

or "payments-worker-prod is healthy 15 min after your deploy" with "error rate 1.1% (before 1.0%) · latency 210 ms
(before 200 ms)". A clear signal (a new Sentry issue, a failing endpoint, two bad looks in a row) ends the watch
early. **"Healthy" needs the whole picture:** every configured probe read, and a baseline to compare with. A
probe that failed, an answer Dev Inbox does not understand, or no baseline gives "Could not check: check
needed", never "all good". The verdict
joins the deploy card (`HEALTH`) and the timeline. Set it up with `dev-inbox wizard health`; `dev-inbox health test`
runs every probe now, without a deploy, to see that the config works.

```json
"health": {
  "servers": { "grafana": { "transport": "stdio", "command": "mcp-grafana", "args": ["--disable-write", "--enabled-tools", "datasource,prometheus,loki"],
                            "env": { "GRAFANA_URL": "https://grafana.example.com", "GRAFANA_SERVICE_ACCOUNT_TOKEN": "${GRAFANA_SERVICE_ACCOUNT_TOKEN}" } } },
  "services": [{
    "name": "payments-api", "match": "payments-api",
    "prometheus": { "datasourceUid": "prom", "errorRate": "(sum(rate(http_server_requests_seconds_count{application=\"payments-api\",status=~\"5..\"}[5m])) or vector(0)) / sum(rate(http_server_requests_seconds_count{application=\"payments-api\"}[5m]))", "units": { "errorRate": "ratio" } },
    "loki": { "datasourceUid": "loki", "query": "{app=\"payments-api\"} |~ \"(?i)(error|exception)\"" }
  }]
}
```

The wizard fills in Spring Boot (Micrometer) queries and finds the datasource UIDs for you.

### Reviews

- **Size and CI on review cards:** "Marko P has been waiting 26h for your review · 5 files · CI passed".
- **Agent-made MRs** (branches `claude/`, `codex/`, `cursor/`, `copilot/`, `devin/`, `jules/`, bot authors, or
  your own prefixes) get their own reason: "Codex MR to review", or "Claude Code opened this for you: check it,
  then ask a reviewer".
- **`v`, the review queue:** reviews you owe, smallest first, then oldest, failing CI last, with a rough time
  estimate (5 min plus 3 per file). `dev-inbox reviews` prints it.
- **Waiting on others:** "Waiting 31h for review by marko.p". `n` copies a polite nudge with the link.
- **Agent and MR on one card:** an agent that finished on `claude/pay-111` and the MR from that branch merge.

### Your day

- **Timeline** (`dev-inbox timeline`, or *Today's timeline* in the palette): agent sessions with what they
  changed, merges, deploys and their health, reviews you finished, meetings.
- **Standup** (`dev-inbox standup --copy`): yesterday, today and blockers, from recorded data only. Monday looks
  back to Friday.
- **Morning brief and end-of-day summary** as notifications at the times you pick in the wizard, or any time
  with `dev-inbox brief`.

Dev Inbox records while the inbox, the daemon or `poll` runs. It does not invent a day it did not see.

### Your tasks

Work that lives in no tool: add it yourself, with a priority (P1–P4), a severity, a due date (and time), a goal, a
link and a description. Tasks are stored on this machine (the local SQLite store), never sent anywhere.

```bash
dev-inbox task add "Write the payments runbook" --priority P2 --severity high --due "tomorrow 15:00" --goal "on-call can follow it"
dev-inbox task list            # open tasks; --all with the done ones; --json for scripts
dev-inbox task done 1a2b       # an id prefix of 3+ characters is enough; --undo opens it again
dev-inbox task edit 1a2b --due +2d
dev-inbox task rm 1a2b
```

`--due` takes `2026-12-19`, `2026-12-19 15:00`, `today`, `tomorrow 9:30`, `17:00`, `+2d`, `+3h`, `+30m`. Overdue or
due within the hour (or P1/critical and due today) goes to *needs you now*; due today, or P1/P2 without a date, to
*today*; the rest to the digest. In ViperTerm, **+ Task** in the Inbox panel does the same (`task add --stdin
--json`: the form's fields go in as JSON, never through the shell).

### Meetings from your calendar

Today's meetings show from any calendar source, and a meeting starting soon is a desktop alert (once), also when
only the daemon runs. Cancelled meetings, all-day events and meetings you declined are left out. A Teams, Zoom,
Meet or Webex link in the invite opens with the card.

### Alerts when the inbox is closed

- **`dev-inbox daemon`:** the inbox without a window. It polls, keeps the status line fresh, sends alerts, runs
  automations, daily briefs and health checks. The wizard can install it as a launchd agent (macOS) or a systemd
  user service (Linux); `dev-inbox setup service` prints the file instead.
- **Each alert goes out once,** even with the inbox and the daemon both running. More than three at once become
  one summary.
- **Menu bar:** `dev-inbox setup xbar` for xbar or SwiftBar (`status --xbar`).
- **Teams:** the same alerts can go to your **private chat with Flow bot** through a **Teams Workflows webhook**
  (Apps → Workflows → "Send webhook alerts to a chat" → Post in: Chat with Flow bot). Personal alerts never go to a
  group chat. The wizard asks for the URL (hidden; stored in `secrets.env` as `TEAMS_WEBHOOK_URL`) and can send a
  test card. Each alert is sent at most once: a send with no answer is not repeated, so the chat never gets
  duplicates. Doctor separates *accepted by Teams Workflows* (HTTP 202) from *delivered*: Workflows does not report
  delivery, so check the Flow bot chat after the test. Demo data
  never goes to Teams.
- `dev-inbox alert test` sends a test alert to the desktop and, when set up, to Teams. Alerts from demo data are
  labeled `[SYNTHETIC]`.

### Optional: Claude explains (off by default)

Rules decide everything: buckets, health verdicts, alerts. With the `ai` feature on, a model can add text, and
the text is always labeled:

- **`w` on a card:** Claude Haiku 5.5 says in two or three sentences why the card is here and what to do next.
- **Health problems:** Claude Opus 5.5 adds a hypothesis about the cause and the first thing to check, below
  the rule's own advice, on the HEALTH card and in `dev-inbox health`. The alert does not wait for it, and it
  never changes the verdict.

```bash
dev-inbox feature ai on   # needs `ant auth login` or ANTHROPIC_API_KEY; models in config "ai.models"
```

Only the card's summary lines are sent (reason, title, refs, statuses, health findings), with secrets masked.

### Focus

`f` starts a 50-minute block that ends 5 minutes before your next meeting. During it, only *needs you now*
gets through. Afterwards, "arrived while you focused" shows what came in. `dev-inbox focus 25` starts a block
from any terminal.

### Scriptable

```bash
dev-inbox wait agent payments-api && say "Claude needs you"   # blocks until the agent stops working
dev-inbox wait job --timeout 30m || notify-send "tests failed"  # exit 1 if the job failed, 124 on timeout
dev-inbox wait card OPS-70 --rule deploy-healthy                # until your deploy is healthy
dev-inbox events | jq -c 'select(.type == "card.added" and .bucket == "now")'   # JSON lines
dev-inbox status                    # ▲6 now · 7 today · ◐ 1 agent waiting · focus 32m
```

- **Events stream** (`dev-inbox events`, protocol 1): the first line is `{"type":"ready","version":…,"protocol":1}`,
  then `session`, `card.added`, `card.changed`, `card.removed`, and `source` lines when a source starts or stops
  failing (`{"type":"source","id":"jira","ok":false,"error":"…401…"}`). ViperTerm's inbox panel reads it.
- **Version check** (`dev-inbox version --json`): version, events protocol and the commands this checkout has,
  so a tool can tell an old checkout before it relies on it.
- **MCP server** (`dev-inbox mcp`): your agents can ask what needs you (`get_inbox`, `get_card`) and report
  their own state (`report_status`). Answers are short summaries with links.
- **Status line** for the Claude Code statusline, tmux or starship. It reads a snapshot, so it never calls a server.
- **tmux:** `dev-inbox setup tmux` prints a status line, `prefix J` to jump to the waiting agent, and
  `prefix I` to open the inbox in a popup.

### Make it yours

- **Command palette** (`:`): every action and your own commands, with type-to-filter.
- **Your commands** run on the selected card. They are argv arrays, never run in a shell.
- **Keys:** rebind any key, or unbind it with `null`.
- **Themes:** `default`, `ocean`, `solarized`, `dracula`, `mono`, or your own colors. `NO_COLOR` is respected.
- **Automations:** run a command when a card appears, for example `say` when a deploy goes unhealthy.
- **Desktop alerts** for new *needs you now* cards (see above).

```json
{
  "theme": { "base": "ocean", "now": "#ff5555" },
  "keys": { "G": "action:Grafana", "S": null },
  "actions": [
    { "name": "Grafana", "run": ["open", "https://grafana.example.com/d/apps?var-app={project}"], "when": "kind:deploy" },
    { "name": "Open in VS Code", "run": ["code", "{cwd}"], "when": "kind:agent" }
  ],
  "automations": [{ "on": "rule:deploy-unhealthy", "run": ["say", "Deploy is unhealthy"] }]
}
```

Placeholders `{url}` `{ref}` `{title}` `{project}` `{id}` `{cwd}` are replaced inside arguments. The same data
is in `DEV_INBOX_*` environment variables.

## Keys

| Key | Action | Key | Action |
|---|---|---|---|
| `j` / `k` | move | `h` | hidden cards and why (`u` restores) |
| `o`, `Enter` | open link (agent cards: jump) | `d` | show or hide the digest |
| `g` | jump to the agent's terminal | `f` | focus on / off |
| `a` | all agents and jobs (`Enter` jumps) | `v` | review queue, smallest first |
| `n` | copy a nudge for your MR | `w` | why is this here? (feature `ai`) |
| `x` | done until it changes | `/` | filter by text |
| `s` / `S` | snooze 2h / until tomorrow 09:00 | `:` | command palette |
| `e` | snooze until something happens | `y` | copy link or ref |
| `r` | poll now | `?` | all keys, including yours |
| `/guide` | the guide again | `/wizard` | setup wizard (returns to the inbox) |

## Sources

| Source | How | Status |
|---|---|---|
| GitLab (REST, default) | GitLab REST API, personal access token (`read_api`). My MRs, assigned, waiting for my review (reviewer assignment plus approvals), CI, deploy follow-through | Built, tested against a fake GitLab server; **not tested on a real server yet** |
| Jira (REST, default) | Jira Cloud REST API, personal API token (classic or scoped). Assigned to me, approvals, and your boards (board filter, open sprint, columns). Several sites or boards, each with your name for it | Built, tested against a fake Jira server; **not tested on a real site yet** |
| Teams, Outlook | Microsoft Graph, delegated read-only scopes, device code sign-in. Teams mentions and 1:1 messages, unread mail, today's meetings. Needs an app registration by your admin: [docs/microsoft.md](docs/microsoft.md) | Built, tested against a fake Graph server; **not tested with a real tenant yet** |
| Teams alerts | Teams Workflows webhook (outbound only) | Built, tested against a fake endpoint; **not tested with a real flow yet** |
| GitLab (MCP) | Official GitLab MCP server (`/api/v4/mcp`), personal access token | Older option, still supported. The wizard offers to switch to REST |
| Jira (MCP) | Atlassian Rovo MCP server, API token (your admin must allow it) | Older option, still supported. The wizard offers "Switch to Jira REST" |
| Argo CD | `argocd-mcp` (read-only mode), API token. Several instances, each with a name shown on cards | Built, **not tested on a real server** |
| Calendar link (ICS) | The ICS link Outlook or Google publishes for your calendar, read with one GET. Recurring meetings and time zones through ical.js | Built, tested with a synthetic calendar and a fake server; **not tested with a real Outlook link yet** |
| VictoriaLogs | LogsQL HTTP API (`/select/logsql/query`, `stats_query`), optional bearer token, `AccountID`/`ProjectID` tenant | Built, tested against a fake server; **not tested with a real VictoriaLogs yet** |
| Your tasks | Local, `dev-inbox task` | Working |
| Google Calendar | Official Calendar MCP server, OAuth (your own Google Cloud client, read-only scopes) | Built, tested against a fake OAuth server only |
| GitHub | Official GitHub MCP server, notifications only | Experimental |
| Claude Code | `claude agents --json` (no setup) plus optional hooks, local | Working (session list tested on 2.1.346) |
| Codex | Hooks (`~/.codex/hooks.json`, trust once with `/hooks`), or the older `notify` | Hooks mapped from the docs, **not tested live** |
| Grafana (Prometheus, Loki) | `mcp-grafana` 2.7.0, read-only (`--disable-write`), service account token | Tool names checked against the binary, **not tested with a real Grafana** |
| Sentry | `@sentry/mcp-server` 4.8.0 (`search_issues`, skill `inspect`), auth token or `sentry auth login` | Tool schema checked, **not tested with a real account** |
| Codex Cloud | `codex cloud` is experimental, no stable task status | Planned |
| Anything else | `declarative` source: map any MCP tool's JSON with config only | Working |

**OAuth is behind a feature flag,** on by default. `dev-inbox login <source>` is the only step that opens a
browser. Polling refreshes tokens without a browser. If OAuth causes trouble, switch it off: only the OAuth
sources stop, and the rest keeps working.

```bash
dev-inbox feature oauth off            # saved in config.json
DEV_INBOX_FEATURE_OAUTH=off dev-inbox  # this run only (the environment wins)
```

**No access to a source?** Turn it off. `doctor` then lists it as off, not as broken, and the rest keeps working.

```bash
dev-inbox source                       # on/off per configured source
dev-inbox source argocd off            # saved in config.json; `on` brings it back
```

### A source without code

The calendar source is only config. Any MCP server can become a source the same way:

```json
{
  "id": "calendar",
  "type": "declarative",
  "server": { "transport": "http", "url": "https://calendarmcp.googleapis.com/mcp/v1", "oauth": { "clientId": "…", "clientSecret": "${GOOGLE_CLIENT_SECRET}" } },
  "options": {
    "calls": [{
      "tool": "list_events",
      "args": { "calendarId": "primary", "startTime": "{todayStartLocal}", "endTime": "{todayEndLocal}" },
      "items": "events",
      "kind": "meeting",
      "map": {
        "id": "{id}", "title": "{summary}", "url": "{htmlLink}", "createdAt": "{start.dateTime}",
        "meeting": { "start": "{start.dateTime}", "end": "{end.dateTime}", "attendees": "{attendees[].email}", "agenda": "{description}" }
      }
    }]
  }
}
```

## Privacy and safety

- **Read-only.** Dev Inbox never writes to GitLab, Jira, Argo CD, Grafana, Sentry or your calendar. `x` and
  snooze change only local state. The calendar OAuth asks for read-only scopes only. Grafana runs with
  `--disable-write`, Sentry with the `inspect` skill. A health problem suggests a rollback; it never runs one.
- **Alerts stay on your machine** (desktop notifications), secrets masked. Alerts from demo data are labeled
  `[SYNTHETIC]`.
- **The `ai` feature is off by default.** On, it sends card summaries (masked) to the Anthropic API.
- **Secrets stay local:** `secrets.env` and `oauth/*.json` have mode 600. The config holds only `${NAME}`
  references. `doctor` warns when the files can be read by other users.
- **Agent hooks** print nothing, always exit 0, never store your prompt, and clip messages to 140 characters.
  Secrets in agent messages and `run` command lines are masked. The local database is private (mode 600).
- **Your commands** (actions, automations) are argv arrays without a shell. Card text cannot become a command.
- **No telemetry.** Network calls go only to the sources, probes and alert channels you configure.
- **Demo data is labeled.** The header says `SYNTHETIC SOURCES` whenever any source is synthetic.

## How it works

```
GitLab MCP ──┐                                     ┌─ NEEDS YOU NOW  "Marko P has been waiting 26h for your review"
Jira MCP ────┤                                     │
Argo CD MCP ─┼─► adapters ─► items ─► correlate ──┼─ TODAY          "Your MR has merge conflicts"
Calendar MCP ┤   (code or    (one     (shared      │
agent hooks ─┘    config)    model)    keys)       └─ DIGEST         "Deployed and healthy"
                                         └─► rules: first match wins, every verdict has a reason
```

- **Dev Inbox is an MCP host, with a REST transport.** It uses MCP servers where they work, and direct read-only
  REST (Jira, GitLab, Microsoft Graph) where an MCP server needs admin settings or licences a developer does not
  have. Both share one poll loop, doctor and event stream ([ADR 0009](docs/adr/0009-rest-sources-teams-and-microsoft-graph.md)).
- **Adapters decide every tool call in code** and run them in parallel. No model pages through a source.
  One poll of the demo is 25 tool calls across four sources (MR size and CI are optional calls: a server
  without them still gives complete cards).
- **The daemon runs the same pipeline** without a window. The inbox and `poll` run health checks only while no
  daemon does; verdicts and alert claims are shared through the local database, so nothing goes out twice.
- **Local first:** state, sessions and snapshots live in SQLite through Node's built-in `node:sqlite`, so there
  is no native dependency.

Design decisions are in [docs/adr](docs/adr).

## Command line

| Command | What it does |
|---|---|
| `dev-inbox` | The inbox. `--demo` for synthetic data, `--once` for one JSON poll |
| `wizard` (or `init`) / `doctor` | Setup wizard / health check |
| `guide` | The inbox with the guide open |
| `demo` | 40-second scripted preview |
| `run -- <cmd>` | Run a command and report it |
| `wait <agent\|job\|card>` | Block until it happens |
| `events` | Stream changes as JSON lines (`--text` for people). Without a setup it stays empty (`ready` says `configured: false`); `--demo` streams synthetic cards |
| `jump [match]` | Bring an agent's terminal to the front |
| `status` | One line for status bars (`--xbar` for the menu bar) |
| `focus [min\|off]` | Start or stop focus |
| `task add\|list\|done\|edit\|rm\|show` | Your own tasks (`--json`, `--stdin` for scripts and ViperTerm) |
| `poll` | One headless poll (cron, launchd) |
| `daemon` | The inbox without a window: alerts, briefs, automations, health checks |
| `alert test` | Send a test desktop alert |
| `reviews` | Reviews you owe, smallest first |
| `timeline [yesterday]` / `standup` / `brief` | Your day: what happened, a standup to paste, the daily brief |
| `health [test]` | Post-deploy checks, or test the probes now |
| `mcp` | MCP server for your agents |
| `login` / `logout <source>` | OAuth sign-in |
| `feature [name] [on\|off]` | Feature flags |
| `setup <claude\|codex\|mcp\|statusline\|tmux\|service\|xbar>` | Print a snippet to add (edits nothing) |
| `hook <claude\|codex>` | Called by agent hooks |

## Development

```bash
npm run dev          # TUI from source (tsx)
npm test             # vitest, with TZ=Europe/Belgrade
npm run typecheck
npm run build
```

`DEV_INBOX_HOME` moves all state to another folder. `DEV_INBOX_NOW` pins the clock. `DEV_INBOX_SEED` changes
the synthetic data.

## Roadmap

- ✅ MCP host, adapters (code and declarative), correlation, rules, local state
- ✅ Deploy follow-through (merge → pipeline → Argo CD)
- ✅ Agents and jobs, focus, status line, MCP server
- ✅ Setup wizard, first-run guide, doctor, OAuth (feature flag), jump, wait/events, snooze until an event, palette,
  keys, themes
- ✅ Agent status without hooks (`claude agents --json`), Codex hooks, what an agent changed, agents view
- ✅ Hardening from an audit: stale cards kept when a source fails, reconnect with backoff, safe concurrent
  hooks, no duplicate notifications across windows
- ✅ Alerts when the inbox is closed: daemon (desktop alerts), launchd/systemd, menu bar
- ✅ Review loop: size and CI, agent-made MRs, review queue, nudges, agent ↔ MR by branch
- ✅ Daily flow: timeline, standup, morning brief, end-of-day summary
- ✅ Post-deploy health: Prometheus, Loki, Sentry, HTTP, compared with before the deploy, with advice
- ✅ Model tiers behind a flag (off): explain a card (Haiku), a cause for health problems (Opus); paired eval
  ([evals/health-advice](evals/health-advice/REPORT.md): advice names the cause in 4/5 synthetic problems
  with rules only, 5/5 with Opus 5.5, $0.019 per correct answer)
- ✅ Jira and GitLab over REST (personal tokens, boards, review state from approvals), Teams alerts (Workflows
  webhook), Teams and Outlook through Microsoft Graph, team defaults from a ViperTerm profile
- ✅ Your own tasks (priority, severity, due date, goal), calendar by ICS link with meeting alerts, several Jira
  and Argo CD instances with names, VictoriaLogs health checks, demo only on request in `events`
- Next: test against real Jira, GitLab, Microsoft 365, Argo CD, Google Calendar, Outlook ICS, Grafana, Sentry and
  VictoriaLogs
- Learned suggestions from what you mark done or snooze; plain-language rules
- GIF, `npx` release
- Later, as its own project: a terminal app with the inbox and agent status built in

## License

[Apache-2.0](LICENSE)
