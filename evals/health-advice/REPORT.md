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

## Results (A: 2026-12-13, B: 2026-12-14)

| | A: tier 0 | B: tier 0 + Opus 5.5 |
|---|---|---|
| Verdict right | **8 / 8** | same (tier 0 decides) |
| False alarms on healthy deploys | **0 / 3** | same |
| Advice names the cause (5 problems) | **4 / 5** | **5 / 5** |
| Model calls | 0 | 5 (only for problems) |
| Tokens (in / out, all 5 calls) | 0 | 7,767 / 2,984 |
| Cost | 0 | $0.097 total, $0.019 per correct answer |
| Time per call (median) | ~0 | 7.0 s |

**How B ran:** through the local Claude Code CLI (`claude -p`, Claude Code 2.1.346) on Petar's own Claude
login, not through the Anthropic SDK path the product uses. Model, system prompt, JSON schema and effort
(`medium`) are the same as in `src/ai/claude.ts`; no tools, no user settings, no MCP servers. The cost is what
the CLI reports at list price; on a subscription it may not be billed that way. Transport code:
[claudeCode.ts](claudeCode.ts).

**Read the 5/5 with care.** B's text is A's recommendation plus the hypothesis, so B can only match or beat
A on this score. The real difference is one scenario: `latency-only-new-downstream-call`. The model read the
change title and named the currency conversion call, and gave a test that would reject its own hypothesis
("if latency rose evenly across all endpoints, the hypothesis is likely wrong").

Reading the five hypotheses by hand (in the results file): none invents a file, a function or a number that
is not in the input. Where the input is cut off, the model says so ("the name is cut off in the findings").
For the failing health endpoint it labels its answer as an inference ("the findings don't prove any of
this"). Every first check is read-only. This is one reader's judgment, not a measured score.

Per scenario (A): the new Sentry exception, the new connection-pool error, the known timeout error that grew,
and the failing health endpoint are named. **Missed:** `latency-only-new-downstream-call`. Only latency moved,
and the rules do not read the change title, so the advice stays generic ("look for a slower query or a slower
downstream call"). This is the case where a model is most likely to help, because the change title names the
new call.

Raw results: [results/](results/).

## Not done, and why

- **B through the SDK path has not run** (no API credentials on this machine). To run it: `ant auth login`
  (or set `ANTHROPIC_API_KEY`), then `npm run eval:health -- --with-model`. Through Claude Code instead:
  `npm run eval:health -- --with-model --via=claude-code`.
- **One run per scenario.** Model output varies between runs; 5 calls say nothing about variance.
- **No real incidents.** All scenarios are synthetic. The numbers show the rules behave as designed on cases
  written for them; they are not a measure of accuracy on production incidents.

## Caveats

- The same person wrote the scenarios and the rules. Two rule changes came from this eval: the advice now
  names the error that grew when there is no new one, and a failing health endpoint now comes first. Treat the
  4 / 5 as a regression check, not as an independent benchmark.
- Keyword matching can pass weak advice that happens to contain the word, and fail good advice that uses
  another word.
- `npm test` runs condition A and checks these numbers, so a rule change that breaks one shows up at once.
