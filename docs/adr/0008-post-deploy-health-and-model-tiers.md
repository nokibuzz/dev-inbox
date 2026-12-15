# 0008: Post-deploy health checks, and model tiers behind a flag

Status: accepted (December 2026)

## Context

Deploy follow-through ended at "Argo CD says Healthy". Healthy means the pods run, not that the change works.
After a deploy, developers still open Grafana, Loki and Sentry and compare by eye. The question was whether
Dev Inbox can do that waiting and comparing, and say "all good, compared with before" or "problem, look here
first", without inventing system state.

The roadmap also called for model tiers: rules first, a small model for summaries, a strong model plus a
human for risky calls.

## Decision

1. **Health checks are tier 0.** After a deploy of the user's change (an Argo CD sync, or the pipeline passing
   when there is no Argo CD source), a check watches the service for 15 minutes and compares it with the hour
   before: Prometheus error rate and latency, Loki error lines grouped by signature (numbers, ids and quoted
   values removed), Sentry issues first seen after the deploy, and an optional HTTP endpoint. Thresholds are
   config (`errorRatio` 2, `errorFloor`, `latencyRatio` 1.5, ...).
2. **"Unknown" is a verdict, and "ok" needs the whole picture.** "Ok" needs every configured probe read and
   a baseline to compare with. A probe that failed, an answer in a shape Dev Inbox does not know, or a missing
   baseline ends the check as "could not check: check needed". A baseline with a failed probe is read again on
   the next look. An error rate with no baseline is not blamed on the deploy, and a ratio needs at least 1% to
   count. A clear signal (a new Sentry issue, a failing endpoint, two bad looks in a row) ends the watch early.
   A check that never got a look in its window (laptop closed) ends as "check needed", not as a late verdict.
3. **The advice is built from the strongest evidence:** a new Sentry issue names the code (culprit); a new log
   line names the error; with no new error, the error that grew most is named. A rollback is suggested as the
   user's decision; Dev Inbox changes nothing.
4. **Probes go through the vendors' MCP servers,** read-only: `mcp-grafana` with `--disable-write` and only
   the `datasource,prometheus,loki` tool groups; `@sentry/mcp-server` with the `inspect` skill. Versions are
   pinned (2.7.0, 4.8.0). Tool names and input schemas were checked against those versions on 2026-12-13
   (the Sentry `search_issues` output schema too); neither was run against a real account.
5. **Checks live in the state database and become inbox items** that share keys with the deploy, so the
   verdict joins the deploy card. The daemon runs them; the TUI and `poll` run them only while no daemon
   does; `standup` and `brief` only read them. A finished check is marked `alertedAt` after its alert goes
   out; one without the mark is alerted on the next step, so a process that stops mid-send loses nothing.
   The desktop alert carries the findings, secrets masked.
6. **Models only add labeled text, behind the feature flag `ai` (off by default).** Tier 1: Claude Haiku 5.5
   explains a card (`w`). Tier 3: Claude Opus 5.5 writes a hypothesis for a health problem, shown as "AI
   hypothesis (check it)" on the card, after the alert went out (an urgent alert never waits for optional
   text). Both use structured output (Zod schemas) and get only the card's summary lines, masked. Thinking is
   on for both models, so max_tokens leaves room for it (8k, 16k). A refusal or a cut-off answer shows
   nothing. The model never changes a bucket, a verdict or an alert's priority.
7. **A paired eval** (`evals/health-advice`) compares tier 0 with tier 0 + model on the same synthetic
   scenarios. `npm test` runs the tier-0 condition; the model condition runs on demand because it costs money.

## Consequences

- Synthetic Grafana and Sentry servers (same tool names and result shapes) drive the demo and the tests.
- The demo config's health servers are synthetic. A real config never inherits them, and a settings-only
  config with demo sources never uses real probes on synthetic deploys.
- An independent review of the first version found that a failed error-rate probe could still end as
  "healthy", and that demo alerts could reach the phone (phone push is now removed). Both are fixed and
  covered by tests.
- Loki is read with at most 100 lines per window. Rates are floors when the limit is hit, and a signature that
  was outside the last 100 baseline lines can look new.
- The model condition ran on 2026-12-14 through the Claude Code CLI, not the SDK path (no API credentials
  on the build machine): 4/5 causes named with rules only, 5/5 with Opus 5.5, $0.097 for 5 calls. The one
  gain is the latency-only case, where the cause is in the change title. See the eval report.
