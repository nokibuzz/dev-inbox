# ADR 0005: Setup wizard, OAuth behind a feature flag, and a scriptable inbox

Date: 2026-12-12 · Status: accepted

## Context

Real sources need tokens, and a tool that is hard to set up does not get used. Google Calendar, and later
Outlook and Teams, need OAuth, which is the riskiest new code: if it breaks, the rest of the inbox must keep
working. Developers also asked for more of what terminal multiplexers such as Rex do: jump to the waiting
agent, react to events from scripts, snooze until something happens, and a command palette with their own
commands, keys and colors.

## Decision

- **`init` and `doctor`.** `init` asks which tools you use, shows where to create each token, reads tokens
  without echo, and writes `config.json` plus `secrets.env` (mode 600). The config references secrets as
  `${NAME}`. Agent settings change only after an explicit yes, with a backup. `doctor` prints one line per
  feature: works, fix, or off. Off is not an error. A source with a missing secret is turned off at load time
  with a reason. The app does not fail.
- **OAuth through the MCP SDK.** The SDK handles discovery, registration, PKCE, exchange and refresh.
  Dev Inbox only stores state in `oauth/<source>.json` (mode 600). Only `dev-inbox login` opens a browser.
  Polling never starts a sign-in: without tokens it reports "not signed in". Configured scopes replace the
  scopes the server lists, so a read-only client stays read-only.
- **Feature flags.** `oauth` is on by default. The environment (`DEV_INBOX_FEATURE_OAUTH`) wins over
  `features` in config, which wins over the default. When the flag is off, OAuth sources are turned off with
  that reason.
- **Google Calendar** uses the official Calendar MCP server with the user's own Google Cloud "Desktop app"
  client. No Dev Inbox client ID is shipped.
- **Jump.** Hooks and `run` save the terminal location from the environment (`TMUX_PANE`, `ITERM_SESSION_ID`,
  `WEZTERM_PANE`, `KITTY_WINDOW_ID`, `TERM_PROGRAM`). A jump is a plan of argv commands. The iTerm session id
  is an AppleScript argument, never part of the script text.
- **Snooze until an event** is stored with the card's rule at snooze time. The card comes back when the rule
  changes, or when the card needs you now. Event snoozes end after 3 days at the latest, so nothing hides
  forever.
- **`wait` and `events`** use the same pipeline as the TUI. Local sessions are read every 2 s. Sources are
  polled only for card conditions. `events` reports changes between ticks as JSON lines.
- **Keys are bindings to named actions.** The help screen and the palette read the same table. Custom actions
  and automations use argv without a shell. Placeholders are filled inside arguments.

## Consequences

- One flag switches OAuth off without code changes.
- Jump depends on the terminal: tmux, iTerm2, WezTerm and kitty can target a pane. Ghostty and Apple Terminal
  can only be activated.
- Not tested against real Google, GitLab, Jira or Argo CD yet. The OAuth flow is tested end to end against a
  local fake server.
