# ADR 0002: Source adapters, correlation keys and first-match tier-0 rules

Date: 2026-12-10 · Status: accepted

## Context

Dev Inbox should take notifications from any tool: GitLab and Jira first, then Argo CD, calendars, chat
and mail. None of the official MCP servers has a notification feed, so each source is a set of reads that
must be turned into "who is waiting on me", "what of mine broke" and "what is my day". Writing code for
every source does not scale, and letting a model page through sources costs a turn per page (Bootscope
lesson).

## Decision

1. **One adapter per source, behind a small interface.** `poll(ctx) → InboxItem[]`. The adapter gets a
   `call(tool, args)` function, not the MCP client, and decides every call in code. Independent reads run
   in parallel. A failing call or source is recorded in stats and never blocks the others.
2. **Two kinds of adapters.**
   - *Code adapters* (`gitlab`, `jira`) for sources with real logic, for example "only the latest pipeline
     per branch counts" or "drop approvals I reported myself".
   - *Declarative adapter* for everything else: tool, args, the path to the array of results, and a
     template map to item fields. The calendar source is pure config. A new MCP server becomes a source
     without code.
3. **Correlation by keys, in code.** Items carry keys (`issue:PAY-101`, `mr:acme/x!12`,
   `branch:acme/x@feature`). Items that share a key, directly or transitively, become one card (union-find).
   Jira keys come from a regex over titles, branches and meeting agendas. Meetings are not merged into cards;
   instead they link to related cards for meeting prep.
4. **Tier-0 rules: an ordered list, first match wins, a catch-all at the end.** Every verdict carries a
   one-sentence reason and a rule id. The card's lead is its most urgent item. User rules from feedback
   (milestone 4) will be inserted before the catch-all, so behavior stays predictable and cheap.

## Consequences

- On the synthetic data, 28 items become 16 cards, and 4 are "needs you now", with 10 tool calls per poll
  across three sources and no model.
- Over-merging is possible if a key is too broad (for example, a branch called `main` shared by many MRs).
  Keys are kept specific (project plus ref), and the eval must check for wrong merges.
- People are not yet linked across sources (`marko.p` in GitLab, "Marko P" in Jira). Identity linking is
  planned; until then the same person can appear under two names.
- The declarative adapter covers read-only mapping only. Actions (done, snooze) will need a capability
  model per adapter, and they stay opt-in.
- Result shapes of the real GitLab, Rovo and Google Calendar servers are still unverified (ADR 0001).
  `docs/config.example.json` is a starting point, not a tested configuration.
