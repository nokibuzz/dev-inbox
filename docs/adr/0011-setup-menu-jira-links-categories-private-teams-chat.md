# 0011: A setup menu, Jira links instead of board ids, card categories, alerts to a private Teams chat

Status: accepted (December 2026)

## Context

The team tested 0.4 on company laptops and reported:

- the wizard asks all seven steps every time, even to change one board;
- a Jira board id is not enough: a team may follow a dashboard (`…/jira/dashboards/<id>`), not only a board;
- a card does not say whether it comes from one of the named boards or from somewhere else;
- Teams alerts were set up for a channel or group chat, but alerts about my tickets and deploys are personal;
- several Teams group chats should be watched, and the tenant id is only there because of those chats.

## Decision

1. **The wizard is a menu.** `dev-inbox wizard` lists nine parts (code hosting, Jira, deploys, calendar and
   chats, agents, alerts, Teams, health, background), each with ✓ / ✗ / – / · and what it holds. ↑/↓ and Enter
   (or a number) set up one part; it is saved at once, so quitting loses nothing. `dev-inbox wizard <part>`
   opens one part, `--all` keeps the old order. Choosing a part that exists defaults to "reconfigure": you
   picked it to change it. The menu reads raw keys with the line editor closed, so no keystroke leaks into a
   prompt.
2. **Jira takes links.** A board (`/boards/<id>`, `rapidView=`), a dashboard (`/dashboards/<id>`,
   `selectPageId=`), a saved filter (`filter=`) or a JQL search (`jql=`, without ORDER BY). The site comes from
   the link. Old `{ id }` entries are boards, so configs from 0.4 keep working. A dashboard is read through its
   gadgets' item properties (`filter-<id>`, `filterId`, `jql-…`), at most 20 gadgets, cached for an hour. A
   dashboard without a filter is an error that says to paste the board or filter link; it is never widened to
   every issue of the site.
3. **Every card has a category.** Jira items carry `category`: the name you gave the board or dashboard (else
   Jira's), or `Jira · other` when the issue is on none of them. Approvals (and, with `assignedScope: all`,
   assigned issues) are placed with one `key in (…)` search per scope. Other cards fall back to the tool
   (GitLab, Teams, Outlook, Argo CD, Agent, Task). The TUI shows it as a column when the terminal is 90+ wide;
   the snapshot and the events stream carry it, so ViperTerm shows it too.
4. **Teams alerts go to your chat with Flow bot.** The wizard explains the Workflows template "Send webhook
   alerts to a chat" with *Post in: Chat with Flow bot*. Nothing else changes: the same webhook, at most once.
5. **Watched group chats, ready for when there is a client id.** `teams.chats` takes chat links or ids; every
   new message from others in a watched chat is a card (other chats: 1:1 and mentions, as before). The tenant
   is read from the link (`tenantId=` or `"tid"`), so nobody types it. Reading chats still needs Microsoft Graph
   and an app registration; the team has none yet, so this stays off.

## Consequences

- Changing one board is one menu choice and three answers.
- A dashboard costs 2 + 2×gadgets calls once an hour; boards and filters cost what they did.
- Gadget property formats are not documented per gadget: the parser takes anything that looks like a filter id
  or JQL. If a team's dashboard uses another shape, doctor says "no filter found" (check needed), not "0 cards".
- The "Send webhook alerts to a chat" template and the Flow bot chat were not tried in the team's tenant yet.
