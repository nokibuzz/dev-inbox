# 0007: A daemon for alerts, the review loop, and the daily flow

Status: accepted (December 2026)

## Context

Dev Inbox only helped while its window was open. A colleague blocked on a review, or an agent waiting for
permission, went unnoticed when the developer was in a meeting or away from the desk. Reviews were cards
without size or CI, so the developer could not pick the quick ones. And the inbox forgot the day: nothing
answered "what did I do yesterday?" for a standup.

## Decision

1. **`dev-inbox daemon`, the inbox without a window.** It runs the same pipeline as the TUI (`watch()`:
   sources, local sessions, triage, state), saves the snapshot, and on each tick sends alerts, runs
   automations, and calls extra tick handlers (daily briefs, health checks). One daemon per `DEV_INBOX_HOME`:
   a lock in the local database, taken in one SQLite transaction, with a heartbeat on its own 30 s timer
   (stale after 3 min). The wizard installs it as a launchd
   agent or a systemd user service, with a backup of any file it replaces.
2. **Alerts go out once.** Each alert has a key and is claimed in the local database (`claimOnce`) before
   it is sent. With the TUI and the daemon both running, both decide, one sends. More than three claimed at
   once become one summary, built after the claims, so two processes never both send a flood. Alerts are for
   *needs you now* by default. Alerts from demo data are labeled `[SYNTHETIC]`.
3. **Desktop alerts only.** A first version also pushed to the phone through ntfy. Petar dropped it
   (2026-12-14): he does not need it now, and it sent card text to a public server. Alerts stay on the
   machine.
4. **Review data from one optional call per MR.** `get_merge_request` gives size (`changes_count`) and the
   head pipeline. The call is marked optional: when a server lacks the tool, the poll does not fail and the
   cards stay complete without size (a note, not an error). At most 12 calls per poll.
5. **Agent-made MRs by branch prefix or bot author** (`claude/`, `codex/`, ...; configurable). The branch name
   with the repository name is also a correlation key (`ref:<repo>:<branch>`, the repo from the agent's git
   folder and the last part of the GitLab path), so a finished agent and its MR become one card. Shared names
   (`main`, `release/*`) and bot branches (`renovate/`, `dependabot/`) get no key.
6. **The day is an activity log, recorded when seen.** Agent sessions (one row per session per day,
   updated), merges, deploy outcomes, health verdicts, reviews marked done, meetings. The timeline, the
   standup and the briefs are tier-0 text over that log and the snapshot. When nothing was recorded, they say
   so ("Dev Inbox records while the inbox or the daemon runs") instead of guessing. "Blockers: None" needs a
   fresh snapshot with every source read; otherwise the text says what could not be read. These commands
   never run health probes or send alerts.

## Consequences

- The TUI and the daemon both poll the sources when both run. That doubles tool calls for that time; it was
  simpler than making the TUI a client of the daemon, and the polling interval has a 10 s floor.
- A daemon that crashed leaves a lock that expires after 3 minutes.
- Away from the desk, nothing reaches you. Phone push can come back later as its own decision.
- The activity log only knows what Dev Inbox saw. A day with the laptop closed and no daemon is empty, and
  the standup says so.
