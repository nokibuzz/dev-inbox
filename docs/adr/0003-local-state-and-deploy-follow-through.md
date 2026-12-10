# ADR 0003: Local state, and deploy follow-through by commit SHA

Date: 2026-12-10 · Status: accepted

## Context

Two needs came together:

- **Close the loop locally.** "Done" and "snooze" must stick across restarts. Hiding things without a trace
  breaks trust, the adoption risk named in PRODUCT.md.
- **Follow a change after merge** (Petar's request): merged → pipeline on the target branch → Argo CD sync
  and health. Today people check this by hand in three UIs.

## Decision

**State**
- SQLite through Node's built-in `node:sqlite`. It has no native dependency, so `npx` installs stay simple.
  It is still flagged experimental in Node 22, so the CLI hides that one warning.
- "Done" means **done until it changes**. A card's fingerprint (its item ids, statuses and wait times) is
  stored. If a new item joins or a status changes, the card returns, marked `↺`.
- A snoozed card returns at its time, or earlier if it changes and becomes "needs you now".
- Every hidden card is listed under `h` with why. The header always shows the hidden count.
- Synthetic and real data use separate files (`state-synthetic.db`, `state.db`).
- `--once` ignores state, so the same input always gives the same output (evals).
- Nothing is written back to GitLab or Jira yet. That comes with opt-in actions (milestone 4).

**Deploy follow-through**
- GitLab adapter: my MRs merged in the last 24h (at most 5). For each, the pipeline on the target branch for
  the merged commit (merge commit, else squash commit, else head SHA for fast-forward).
- Argo CD adapter (`argoproj-labs/mcp-for-argocd`, read-only mode): one `list_applications` call. Each app
  reports the SHAs it runs: the sync revision, plus image tags that look like SHAs. In GitOps setups the sync
  revision belongs to the config repo, so the image tag is usually what matches.
- `linkDeploys` (Tier 0) joins the two by a 7-character SHA key. Rules turn the result into one of these
  stages: pipeline failed (now), app Degraded or sync failed (now), not deployed 30 min after a green pipeline
  (today), deploying (digest), deployed and healthy (digest).
- Healthy, synced apps that run none of my changes are dropped. They are context, not news.
- Shared branches (`main`, `release/*`, …) get no branch key, so two changes on `main` never merge into one card.
- People are unified across tools by a normalized name key (`marko.p` = "Marko P"). Configured `people`
  override the heuristic.

## Consequences

- A GitLab poll is now 11 calls in three rounds (1 + 6 + one per recent merge), still bounded and model-free.
- The image-tag match assumes tags start with the commit SHA. Teams that tag by version need another mapping
  (for example, an annotation with the SHA); the adapter would read it from the app.
- Post-deploy log checks are not done yet. The plan is Bootscope (project 1) for Spring Boot apps, and maybe
  `get_application_workload_logs` reduced to an error count in code, never raw logs in context.
- The Argo CD result shape is unverified against the real server, as with the other sources (ADR 0001).
