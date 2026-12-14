# Eval: post-deploy health advice

**Question:** after a deploy, does Dev Inbox give the right verdict, and does its advice point at the cause?
Does a model (Claude Opus 5.5) add anything over the rules?

**Data: 8 SYNTHETIC scenarios** ([scenarios.ts](scenarios.ts)), written by hand: 5 problems with a known cause,
3 healthy deploys that must not alarm. Each scenario is a window before and after a deploy, the way the probes
read it (error rate, latency, grouped error lines, new Sentry issues, health endpoint).

**Conditions (paired: same scenarios, same verdict code):**

- **A, tier 0:** rules only. The verdict and the recommendation come from `judge()` in `src/health/probes.ts`.
- **B, tier 0 + tier 3:** the same verdict, and a hypothesis from Claude Opus 5.5 for the problem scenarios. The
  model never changes the verdict.

**Scoring:** "verdict right" is exact. "Names the cause" passes when a truth keyword (for example `HikariPool`,
`RatesClient`, `currency conversion`) appears in the advice. That is a rough proxy, and it says nothing about
whether the rest of the advice is good.

## Results (2026-12-13)

| | A: tier 0 | B: tier 0 + Opus 5.5 |
|---|---|---|
| Verdict right | **8 / 8** | same (tier 0 decides) |
| False alarms on healthy deploys | **0 / 3** | same |
| Advice names the cause (5 problems) | **4 / 5** | **not run** |
| Model calls, tokens, cost, time | 0 | not run |

Per scenario (A): the new Sentry exception, the new connection-pool error, the known timeout error that grew,
and the failing health endpoint are named. **Missed:** `latency-only-new-downstream-call`. Only latency moved,
and the rules do not read the change title, so the advice stays generic ("look for a slower query or a slower
downstream call"). This is the case where a model is most likely to help, because the change title names the
new call.

Raw results: [results/](results/).

## Not done, and why

- **Condition B has not run.** This machine has no Anthropic credentials, and a model run costs money, so it
  needs Petar's go-ahead. To run it: `ant auth login` (or set `ANTHROPIC_API_KEY`), then
  `npm run eval:health -- --with-model`. The summary then adds tokens, cost, cost per correct answer and the
  median time per call.
- **No real incidents.** All scenarios are synthetic. The numbers show the rules behave as designed on cases
  written for them; they are not a measure of accuracy on production incidents.

## Caveats

- The same person wrote the scenarios and the rules. Two rule changes came from this eval: the advice now
  names the error that grew when there is no new one, and a failing health endpoint now comes first. Treat the
  4 / 5 as a regression check, not as an independent benchmark.
- Keyword matching can pass weak advice that happens to contain the word, and fail good advice that uses
  another word.
- `npm test` runs condition A and checks these numbers, so a rule change that breaks one shows up at once.
