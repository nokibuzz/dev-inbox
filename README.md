# Dev Inbox

A terminal inbox for developers. It collects GitLab (and later Jira) notifications through **MCP** and
will rank them into *needs you now*, *today* and *digest*. Dev Inbox is an **MCP host**: it uses the
official GitLab and Atlassian MCP servers instead of writing its own connectors.

> **Status: milestone 1 of 5.** Ink skeleton, MCP client and a raw event list. All data is
> **synthetic**: a local MCP server that mimics the official GitLab MCP tool names. No ranking yet.

## Quick start

```bash
npm install
npm run dev                 # TUI against the synthetic GitLab MCP server
npm run dev:once            # one poll, JSON lines on stdout, stats on stderr
DEV_INBOX_SEED=7 DEV_INBOX_NOW=2026-12-09T09:00:00Z npm run dev   # reproducible data and clock
npm test
```

Keys: `j`/`k` move, `r` refresh, `q` quit.

## How it works (today)

```
Ink TUI ──► fetchGitlab() ──► MCP client ──stdio──► synthetic GitLab MCP server
               │  one round of parallel, read-only calls per poll:
               │  get_user, list_todos, list_merge_requests ×2, list_pipelines
               └► normalized InboxEvent[] + per-poll stats (tool calls, bytes, ms, errors)
```

The host decides what to read and batches it in code. No model pages through results.

## Roadmap

1. ✅ Ink skeleton, MCP client, raw event list (synthetic GitLab)
2. Jira source, dedup and grouping, tier-0 rules, SQLite
3. Tier-1 classification and summaries (Claude Haiku 5.5, optional local model), detail pane, actions
4. Focus mode and digest, feedback turned into rules
5. Labeling tool, paired eval, GIF, `npx` release

Decisions: [docs/adr](docs/adr).
