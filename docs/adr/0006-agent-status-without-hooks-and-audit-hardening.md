# 0006: Agent status without hooks, and hardening after an audit

Status: accepted (December 2026)

## Context

Agent status came only from hooks. Two problems followed. Users had to edit `~/.claude/settings.json`
before they saw anything. And a session that ended without a `SessionEnd` hook (a closed terminal, a crash)
stayed in the inbox as "waiting" for up to 24 hours.

Claude Code 2.1.139 added agent view. `claude agents --json` prints every active session, interactive and
background, with its status. Codex also gained hooks with the same event names as Claude Code.

An independent audit of the code found 18 defects. The three most severe were:

- "Done" on one permission request hid every later request from the same session.
- Concurrent hooks lost writes ("database is locked").
- One failed tool call emptied a source's cards and repeated old notifications.

## Decision

1. **Three channels for agent status, merged in one table.**
   - The Claude Code session list (polled every 5 s, about 0.2 s per call) is the source of truth for
     whether a session exists. A session missing from the list for over 60 s is removed.
   - Hooks are instant and carry more detail. A hook write in the last 10 s wins over the list, because the
     list can lag a moment.
   - `report_status` over MCP is the fallback for other agents. It is skipped when hooks already track the
     same directory.
   - Discovery sits behind the feature flag `discover` (on by default). Tests and the demo turn it off.
2. **One hook mapping for Claude Code and Codex.** The event names are the same, and the session ids get
   their own prefixes. `idle_prompt` repeats "done" and is not a new question, so it does not reopen a card
   you cleared.
3. **The newer Claude Code events** (`StopFailure`, `PermissionDenied`, `PostToolUseFailure`, `Interrupt`)
   are added only when `claude --version` is 2.1.139 or newer. Version 2.1.139 is a conservative proxy: we
   did not check in which release each event appeared.
4. **What an agent changed is read once per stop** with `git diff HEAD --shortstat` and `git ls-files
   --others`. This is tier 0 and read-only. The result is stored with the state time it belongs to.
5. **A failing source keeps its last good items,** marked stale. A lost connection is retried with backoff
   (30 s, doubling up to 10 min). A source that cannot connect at start is retried the same way.
6. **Safety:**
   - The SQLite lock timeout is set before any other statement.
   - `local.db` has mode 600.
   - Secrets in `run` command lines and agent messages are masked before they are stored.
   - OAuth tokens are re-read before use and written atomically, so a refresh by another process is not lost.
   - The Argo CD MCP package is pinned, because it receives the token.

## Consequences

- Claude Code status works with no setup on 2.1.139 and newer. Older versions still work with hooks only.
- The session list is a documented `--json` output, not the internal `~/.claude/jobs` files. Its field names
  could still change. A parse failure only switches discovery off for that tick, and `doctor` shows it.
- Codex hooks are mapped from the documentation and are not tested against a live Codex yet. Codex runs a
  new hook only after the user trusts it with `/hooks`.
- Each audit finding has a regression test (`test/fixes.test.ts`, `test/agents.test.ts`).
