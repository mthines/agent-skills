# Atelier's eval suite

Atelier merges PRs on its own, so its regression evals follow the repo's own split by cost and
determinism (`scripts/eval/README.md` § The two layers, at the repo root).
Two layers are cheap and deterministic enough to run in CI on every PR; a third, more realistic
layer costs real money per run and stays deferred until there is budget for it.

## Contents

- [Layer 1 — static checks](#layer-1--static-checks)
- [Layer 2 — shortcut tests](#layer-2--shortcut-tests)
- [Layer 3 (deferred) — scheduled end-to-end runs](#layer-3-deferred--scheduled-end-to-end-runs)
- [Baseline benchmark — PR #411](#baseline-benchmark--pr-411)

## Layer 1 — static checks

Three checks in `scripts/eval/l1.mjs` (at the repo root), run on every PR with every other L1 check (`node scripts/eval/l1.mjs`, free, no network, no LLM):

- **`G137`** — every skill's `SKILL.md` stays under 45,000 characters, not only Atelier's own tighter 20,000-character `G135` budget.
  `G135` exists because Atelier's `SKILL.md` is read on every single `/atelier` turn, so Amp's 50,000-character tool-result truncation is a recurring risk there; a general skill is read less often, so a laxer ceiling is enough to catch unbounded growth before it reaches the same wall.
  45,000 is 50,000 minus roughly 5,000 characters of headroom, the same margin `G135` reasons from.
  Today's largest file, `skills/quality/review-loop/SKILL.md`, is about 38,500 characters, so this still has about 6,500 characters of room to grow before it fires.
- **`G138`** — the total Atelier reads before it knows which stage to run (`SKILL.md`, [`rules/step0.md`](../rules/step0.md), and [`rules/stages.md`](../rules/stages.md), per `SKILL.md`'s own "Running a request" steps 1–3) stays under 48,000 characters combined, not three separately-bounded files.
  This is a budget check, not a truncation check: none of the three files is anywhere near 50,000 characters alone, but a reader whose per-turn budget is spent on always-on reading has nothing left once a stage's own rule file (`stage-0-build.md`, `stage-1-ready.md`, or `stage-2-merge.md`) loads on top of it.
  The nearest precedent is `G86a`'s 40,000-character ceiling on the root `CLAUDE.md`, which is read into every session for the same reason.
  48,000 leaves about 8,000 characters of headroom over today's combined total (about 39,800 characters), roughly the size of one more Step 0 subsection.
- **`G139`** — every bullet in `SKILL.md`'s ["No shortcuts"](../SKILL.md#no-shortcuts) section names a shortcut that [`shortcut-suite.mjs`](../scripts/shortcut-suite.mjs) (Layer 2, below) actually proves is refused, checked both ways: a bullet with no matching case, and a case whose `shortcut` slug names no bullet, both fail.
  This is the "hard rules enforced by scripts, not only stated in text" check: without it, someone could add a new shortcut bullet to prose claiming a refusal exists, or reword an existing one away from its case, with nothing failing to say so.
  One bullet, "Letting the sticky comment go stale," is deliberately exempt: it is a documented-procedure claim (`stage-0-build.md`'s step 1 calls `state.mjs --init` before step 2) proven by `G136` executing that procedure against a stub `state.mjs`, not a case of one of the three scripts refusing a bad input, so it has no `shortcut-suite.mjs` case to match.

All three are proven to bite the way the L1 admission rule requires: each was broken by hand (an oversized `SKILL.md`, an oversized startup file, a new bullet with no case, and an orphaned case), watched to turn L1 red, then restored.

## Layer 2 — shortcut tests

[`scripts/shortcut-suite.mjs`](../scripts/shortcut-suite.mjs) is the one named suite that proves `state.mjs`, `journal.mjs`, and `merge-gate.mjs` refuse every known shortcut, run with `node shortcut-suite.mjs --self-test`.
It is a tracked script with a `--self-test` handler, so L1's `G114` self-test discovery already runs it on every PR for free — no edit to `l1.mjs` was needed to wire it in.

It consolidates, rather than duplicates, the regression tests three earlier PRs added:

- **#404** added the honesty check behind Build `skipped — existing PR` (`journal.mjs`'s provenance) and the strict stage-record ordering (`state.mjs`'s `record()`).
- **#410** hardened `isAwHandback(text, pr)` against a bare marker, a hand-back naming a different PR, and a branch name whose digits spoof a PR number.
- **#407** is *not* a case in this suite: it proved `stage-0-build.md`'s own procedure calls `state.mjs --init` before the Companions step, which is a documented-procedure check (`G136`, above), not a case of one of these three scripts refusing a bad input.

These regression tests used to live inline inside `state.mjs`'s own `--self-test` (`regressionShortcutsSelfTest`), which exercised the real wiring rather than a precomputed value, but was invisible as a suite in its own right and covered only `state.mjs` and `journal.mjs`, not `merge-gate.mjs`.
Moving it into `shortcut-suite.mjs` kept every assertion unchanged (same inputs, same messages) and added two gaps the task that requested this suite named explicitly: Ready `proceed` recorded through `merge-gate.mjs`'s own `gate()` with no verify report when proof is required, and `gate()` asked to pass a PR with an unresolved review thread or red CI.

`shortcut-suite.mjs` exports a flat `SHORTCUTS` table — `{ id, shortcut, origin, name }`, metadata only, safe to import for free — and a `runShortcutSuite()` function with one `t(...)` assertion per row, in the same order.
To add a case whenever a new gap is found:

1. Append one row to `SHORTCUTS`: a stable `id`, the `shortcut` slug it belongs to (one of `SKILL.md`'s "No shortcuts" bullets — a new *kind* of shortcut needs its own bullet there first, or `G139` fails), the `origin` (the PR that found it, or `"new"`), and a one-line `name`.
2. Add the matching `t("✗ <id>: …", …)` block to `runShortcutSuite()`, calling the real exported function the shortcut should be refused by.

### Acceptance cases

[`scripts/holds.test.mjs`](../scripts/holds.test.mjs) holds one named case per acceptance criterion for hold kinds, escalation, the go before a merge, and advisory UI counts, each through a script's exports or its command line.
`node holds.test.mjs <case>` runs one case, so a PR's proof names the exact command for a criterion; with no argument, or `--self-test`, it runs them all, and `G114` runs it on every PR.
A case lives outside the script it tests so that `aw-verify`'s checks mode can lay the file over the base and show the case failing there.

## Layer 3 (deferred) — scheduled end-to-end runs

A third layer is designed but not built: scheduled, full end-to-end Atelier runs against a throwaway sandbox repository, seeded with 4–8 fixed tasks (a mix of Micro, Lite, and Full requests, chosen to exercise each stage and at least one deliberately awkward case per tier) repeated 2–3 times each, so a flaky step shows up as a flaky step rather than a one-off.
Each run is scored from its own evidence, the same two sources a human reviewer already reads: the run's LoreKit decision-log entries ([`rules/decision-log.md`](../rules/decision-log.md)) and the PR's sticky `<!-- atelier:v1 -->` state comment, checking that every stage recorded `proceed` (or an honestly-reasoned `hold`/`refuse`), that no shortcut from Layer 2 appears in a real run's history, and that the terminal contract's `Stages:` line matches what the comment says happened.

This is real money, not CI time: each full run drives actual `aw` builds, actual CI, and actual LLM calls across 4–8 tasks times 2–3 repeats, estimated at roughly $100–300 per full run.
It is deferred for budget reasons, not because it is less valuable than Layers 1 and 2 — a static check and a unit-level shortcut test can prove the scripts refuse a bad input, but only a real run proves the *procedure* holds up over a whole session, the way the baseline benchmark below did once, by hand.

## Baseline benchmark — PR #411

[PR #411](https://github.com/mthines/agent-skills/pull/411) is the closest thing this repo has to a Layer 3 run today, and the number this layer's eventual pass/fail scoring should be compared against.
It was iteration 3 of the Atelier adherence validation loop — the same validation effort that produced PRs #400, #402–#404, and #407–#410 — and the first of those iterations built through a genuine `Skill("aw", …)` delegation rather than a hand-built change recorded after the fact.

Its sticky state comment, read back after the merge, showed every stage recording `proceed` with no gap:

| Stage | Outcome | Reason |
| --- | --- | --- |
| Build | `proceed` | Micro tier; genuine `Skill(aw)` delegation |
| Ready | `proceed` | `prepare`: already green; `branch-reviewer` (local) and `pr-reviewer` (posted): both PASS, 0 findings; CI green; threads clear; proof not configured for this repo |
| Merge | `proceed` | merged `64a09ea`; no review required |
| Deliver | `proceed` | pipeline green, 1 run passed; deploy verify skipped: no hosted production service |

Preflight reported `limited — 3 gaps (flag-provider, telemetry, sign-in)`, all three gaps a one-line documentation fix cannot possibly need, so none blocked Build and none show up as a `Degraded:` line on the run.
Zero shortcuts fired: no hand-built proceed, no stale "existing PR" skip, no out-of-order stage record, no merge past an open thread or a failed gate — the exact set Layer 2 now checks mechanically on every PR instead of needing another full run to prove by hand each time.
