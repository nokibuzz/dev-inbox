# Dev Inbox

A terminal inbox for developers. It answers three questions: **who is waiting on me**, **did something of
mine break** (including after merge: pipeline, Argo CD sync and health), and **what is my day**. It reads
GitLab, Jira, Argo CD and your calendar through **MCP** and ranks everything into *needs you now*, *today*
and *digest*, with a one-sentence reason for every item.

Dev Inbox is an **MCP host**: it uses the official GitLab, Atlassian, Argo CD and Google Calendar MCP servers
instead of writing its own connectors. Any other MCP server can become a source with config only.

> **Status: milestone 2 of 6, in progress.** All data is **synthetic**: local MCP servers that use the
> official tool names. Ranking is tier 0 only (rules, no model). Nothing has been tried against a real
> GitLab, Jira or calendar yet.

## Quick start

```bash
npm install
npm run dev                 # TUI against synthetic GitLab, Jira, calendar and Argo CD MCP servers
npm run dev:once            # one poll, the triaged view as JSON
DEV_INBOX_NOW=2026-12-09T09:00:00Z npm run dev   # fixed clock: the same view every run
npm test
```

Keys: `j`/`k` move, `o` open in browser, `x` done (until it changes), `s` snooze 2h, `S` snooze until
tomorrow 09:00, `h` show what is hidden and why (`u` restores), `d` show digest, `r` refresh, `q` quit.

State lives in `~/.dev-inbox/` (`state-synthetic.db` for the demo). Nothing is written back to GitLab or Jira.

## How it works

```
GitLab MCP ─┐                                   ┌─ NEEDS YOU NOW  "marko.p has been waiting 26h for your review"
Jira MCP ───┼─► adapters ─► items ─► correlate ─┼─ TODAY          "Your MR has merge conflicts"
Calendar ───┘   (code or    (one    (keys →     └─ DIGEST         "jelena.s mentioned you"
MCP             config)     model)   cards) ─► tier-0 rules, first match wins, every verdict has a reason
```

- **Adapters** decide every tool call in code and batch them in parallel. No model pages through a source.
  One poll is 16 tool calls across four sources.
- **Correlation** merges a red pipeline, its MR, the GitLab to-do and the Jira ticket into one card,
  through shared keys (`PAY-102`, the branch, the MR).
- **Meetings** link to related cards for prep, for example a design review that mentions PAY-101.
- **Deploy follow-through**: each of my merges from the last 24h is followed to the pipeline on `main` and
  to the Argo CD app that runs that commit (matched by image tag or sync revision). "payments-api-prod is
  Degraded after your deploy" lands in *needs you now*; "Deployed and healthy" goes to the digest.
- **Done means done until it changes.** If a card changes after you mark it done, it comes back marked `↺`.

## Adding a source without code

A `declarative` source maps any MCP tool's JSON to inbox items. The calendar source is defined this way:

```json
{
  "id": "calendar",
  "type": "declarative",
  "server": { "transport": "http", "url": "https://…" },
  "options": {
    "calls": [{
      "tool": "list_events",
      "args": { "calendarId": "primary", "timeMin": "{todayStart}", "timeMax": "{todayEnd}" },
      "items": "items",
      "kind": "meeting",
      "map": {
        "id": "{id}", "title": "{summary}", "url": "{htmlLink}", "createdAt": "{start.dateTime}",
        "meeting": { "start": "{start.dateTime}", "end": "{end.dateTime}", "attendees": "{attendees[].displayName}", "agenda": "{description}" }
      }
    }]
  }
}
```

Run with `npm run dev -- --config my-config.json`. See [docs/config.example.json](docs/config.example.json)
(untested against real servers). Secrets go in `${ENV_VAR}` placeholders, never in the file.

## Roadmap

1. ✅ Ink skeleton, MCP client, synthetic GitLab
2. ✅ Adapters (code and declarative), Jira and calendar, correlation into cards, tier-0 rules, local state
3. ◐ Deploy follow-through: merge → pipeline → Argo CD ✅ · next: post-deploy health (Bootscope), snooze until an event
4. Tier-1 classification and summaries (Claude Haiku 5.5, optional local model), opt-in actions, feedback → rules
5. Calendar-aware focus mode, standup summary, MCP server mode, `dev-inbox status` for status lines
6. Labeling tool, paired eval, GIF, `npx` release

Decisions: [docs/adr](docs/adr).
