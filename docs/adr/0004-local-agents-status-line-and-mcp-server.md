# ADR 0004: Local agents and jobs, a status line, and Dev Inbox as an MCP server

Date: 2026-12-10 · Status: accepted

## Context

Developers now wait on their own coding agents as much as on colleagues. A Claude Code session asking for
permission blocks your work exactly like a review request. Terminal multiplexers such as Rex show programs as
working, waiting on you, or done, let scripts react to events, and let agents drive the terminal. Dev Inbox
should cover the same ground for notifications, without becoming a terminal.

## Decision

- **Agents and jobs are sources.** Claude Code reports through its hooks (`dev-inbox hook claude`), and Codex
  through `notify`. Long commands report through `dev-inbox run -- <cmd>`. Any MCP client can report through
  the `report_status` tool. They all write to `~/.dev-inbox/local.db`. The TUI reads it every 2 seconds, with
  no network.
- **Hook contract:** the hook prints nothing, because stdout of `UserPromptSubmit` and `SessionStart` goes into
  the model's context. It always exits 0 and logs problems to `hook.log`. It never stores the user's prompt,
  and it clips messages to 140 characters. It runs in about 110 ms, because commands load lazily and the hook
  never loads React or Ink.
- **State mapping (Claude Code):**
  - `UserPromptSubmit`, `PreToolUse`, `PostToolUse` → working
  - `PermissionRequest` and `Notification:permission_prompt` → waiting for permission (*now*)
  - `idle_prompt` → waiting for input (*today*)
  - `Stop` → done (*today* for 2h, then digest)
  - `SessionEnd` → removed

  Codex reports only "turn complete", so it shows as done or not at all.
- **Rules:**
  - An agent that waits for permission goes to *now*.
  - A failed `run` job goes to *now* for an hour, then *today*.
  - Working sessions are not cards; they show only in the agents strip.
- **`dev-inbox status`** reads the last snapshot and live sessions from disk and never calls a server, so tmux
  or the Claude Code statusline can run it every second. It shows "stale" when the snapshot is older than 15 min.
- **MCP server mode** (`dev-inbox mcp`):
  - `get_inbox` returns a short summary with reasons, refs and ids, and reads the snapshot. `refresh: true`
    polls first, and the tool description states the cost.
  - `get_card` returns one card.
  - `report_status` is the only write, and it writes only to the local file.
  - Dev Inbox is now an MCP host and an MCP server at once.
- **Focus mode:** a 50-minute block that ends 5 minutes before the next meeting. Only *now* gets through.
  When the block ends, "arrived while you focused" lists what came in. The block is shared through `local.db`,
  so `dev-inbox focus 25` in another terminal works, and so does the status line.
- **Notifications and automations:** fire for cards that are new since the last view, never for the first
  poll. Desktop notifications pass text as argv (osascript and notify-send), so a title cannot inject a script.
  Automations are opt-in config entries with an argv array and no shell, and card data reaches them only
  through `DEV_INBOX_*` environment variables.
- **`dev-inbox setup …`** prints the hooks, MCP and statusline snippets. It never edits the user's settings.

## Consequences

- `local.db` holds real data in every mode, including the synthetic demo. The header says "SYNTHETIC SOURCES",
  not "SYNTHETIC DATA", for that reason.
- A session that dies without `SessionEnd` stays "working" until it goes stale (6h). A `run` job whose
  process is gone is dropped at once (pid check).
- Notification timing depends on Claude Code. `permission_prompt` comes about 6 s late, which is why
  `PermissionRequest` is also hooked.
- The Codex `notify` payload is only partly documented; parsing is defensive.
- Not done: themes, remote machines, a command palette beyond `/` filter and `?` help.
