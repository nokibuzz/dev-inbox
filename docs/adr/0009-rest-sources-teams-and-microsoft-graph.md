# 0009: Direct REST for Jira and GitLab, Teams alerts, Microsoft Graph

Status: accepted (December 2026)

## Context

The first team test on a real company setup failed at Jira: the Atlassian Rovo MCP server answered
`Tool getJiraCurrentUser not found`, and API-token access to Rovo needs an organization admin setting that a
developer cannot change. GitLab through its MCP server works only on GitLab versions that ship `/api/v4/mcp`.
The team asked for: Jira with a personal API token, a board view next to "assigned to me", GitLab lists by role
with the real review state, Teams alerts, and Teams/Outlook as sources. Microsoft has no MCP server that works
without extra licences.

## Decision

1. **REST is a transport, not a second architecture.** A source with `server.transport: "rest"` gets a
   connection with the same `callJson(tool, args)` shape as an MCP connection. A "tool" is `GET /path`; args are
   query parameters. So REST sources use the same poll loop, stale-card handling, reconnect, events, daemon,
   stats and doctor. Only `GET` is allowed for sources (read-only by construction).
2. **Bounded and polite.** At most 4 requests in flight per source, a 15 s timeout, and at most two waits on
   HTTP 429 (Retry-After, capped at 10 s). Errors carry the status and route, never headers.
3. **Jira scope comes from the board's own filter.** Each board's configuration gives its filter id, type and
   columns. "Assigned to me" and approvals run as JQL inside the boards' scope (`filter = <id>`, plus
   `sprint in openSprints()` for scrum and the Kanban sub-filter); board items are the team's open issues that
   are not mine. All searches use `/rest/api/3/search/jql` with `nextPageToken`. The board issue endpoints are
   not used: Atlassian has proposed replacing them (RFC-127), and the filter route does not depend on that
   change. A board that cannot be read is an error and is never widened to "all issues".
4. **Classic and scoped Atlassian tokens without a question.** The wizard tests the site first; on 401 it
   tries the API gateway (`api.atlassian.com/ex/jira/<cloudId>`) once and keeps whichever works.
5. **GitLab review state from the approvals API.** "Waiting for my review" means: I am a reviewer, not the
   author, not a draft, and I have not approved. If the approvals call fails, the card says
   "approval state unknown" instead of guessing. One MR is one card; the roles (author, assignee, reviewer)
   are labels. Ticket keys are linked only when written as keys (PAY-12), not guessed from lower-case branches.
6. **Teams alerts through a Workflows webhook, at most once.** The URL is a secret (`TEAMS_WEBHOOK_URL`). An
   alert is claimed before it is sent; a send without an answer is reported as *uncertain* and not repeated.
   *Accepted* (HTTP 2xx) is not reported as *delivered*, because Workflows does not confirm delivery. Demo data
   never goes to Teams.
7. **Microsoft Graph with delegated read-only scopes and device code sign-in.** `User.Read`, `Chat.Read`,
   `Mail.Read`, `Calendars.Read`, `offline_access`. Teams: chats whose last message changed since the previous
   poll are read (a checkpoint per chat); a message counts when it mentions me or comes in a 1:1 chat, and stops
   counting once I wrote after it. `getAllMessages` is not used: it needs application permissions.
8. **Team defaults, personal tokens.** A ViperTerm team profile may carry an `inbox` section (Jira site and
   boards, GitLab URL and groups, Microsoft tenant and app id). `dev-inbox wizard --profile <file>` uses it as
   defaults. A profile with a token, password or secret field is refused in both apps.

## Consequences

- Jira and GitLab work without an admin setting and without an MCP server. The MCP adapters stay for teams
  that prefer them; the wizard offers to switch.
- Graph needs an app registration and possibly admin consent in the company tenant. Dev Inbox cannot do that
  part; docs/microsoft.md lists the exact steps for the admin.
- Tested against local fake servers with synthetic data only (165 tests). Real Jira, GitLab, Graph and
  Workflows are **not tested yet**; the first team run is the real test.
