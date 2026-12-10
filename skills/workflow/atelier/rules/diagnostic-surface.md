---
title: atelier — Diagnostic Surface
impact: HIGH
tags:
  - diagnose
  - atelier
  - meta
---

# atelier — Diagnostic Surface

This file declares the contract `/create-skill diagnose atelier` reads to parameterize the generic Diagnose Mode procedure for this skill.
The contract spec lives at `skills/authoring/create-skill/rules/diagnostic-surface.md` (not linked here, so this file ships inside atelier's own folder for hosts that import one skill at a time — see `scripts/eval/escaping-links.mjs`).

This is atelier's first diagnostic surface. Unlike `autonomous-workflow`'s (`skills/workflow/autonomous-workflow/rules/diagnostic-surface.md`), which was written after several diagnosed rounds, this one is seeded from the skill's existing rule files plus exactly one real, confirmed incident (F1 below) — everything else starts at `F-novel` and grows only from real diagnoses, per the contract's own rule against pre-populating the taxonomy.

---

## Source root

`skills/workflow/atelier/`

---

## Phase model

Atelier calls these **stages**, not phases; the stored stage keys (`build`, `ready`, `merge`, `deliver`) are what `state.mjs`, the PR comment, and this table all use, even though the rendered card titles `ready` as "Verify" ([`rules/state.md`](./state.md)). [Step 0](./step0.md) (setup) and [Intake](./intake.md) (criteria + door, for a PR atelier did not build) run before Build and are not separately recorded stages.

| Stage | Name | Rule file | Gate |
| ----- | ---- | --------- | ---- |
| —     | Step 0 — Setup              | [step0.md](./step0.md)             | Script paths resolved, GitHub access path decided, ticket decided, preflight run |
| —     | Intake (skipped-Build PRs only) | [intake.md](./intake.md)        | Criteria published (or `--accept-gaps`), door tier decided, contract passes `--contract-only` |
| build | Build & review (card: "Build & review") | [stage-0-build.md](./stage-0-build.md) | `aw`'s `AW RUN COMPLETE` names a PR, every required companion ran (or its skip was accepted), the sentinel passes, the early gate (`merge-gate.mjs --early`) passes |
| ready | Verify (stored key `ready`) | [stage-1-ready.md](./stage-1-ready.md) | `prepare` green, `review-loop` resolved every thread, CI evidence is `CI: green`, `THREADS: clear`, and (when proof is configured) `verify-comment.mjs --check --proven` prints `report complete` |
| merge | Merge | [stage-2-merge.md](./stage-2-merge.md), [merge-gate.md](./merge-gate.md) | `merge-gate.mjs --pr` exits 0 (contract, CI, threads, proof, and state all pass) on the live head, then the repo's required approval (`approval-wait.mjs`) is `approved` |
| deliver | Deliver | [stage-3-deliver.md](./stage-3-deliver.md) | The default-branch pipeline for the merge commit is green (one bounded fix, else revert). Deployment health must settle only with validated `stages.deliver.verify: true`; otherwise it remains unchecked and flag activation belongs to a person. |

---

## Existing guards per phase

| Stage | Existing guards | Typical gaps |
| ----- | ---------------- | ------------ |
| Step 0 | `GH_OK` probe (never `gh auth status`); `ticket.mjs --decide`; `preflight.mjs` | Run started inside a dispatched sub-agent, so companions silently degrade (named under `Degraded:`, easy to miss in a long transcript) |
| Intake | Door tier decided against [flag-policy.md](./flag-policy.md) before the contract check reads it; `merge-gate.mjs --contract-only` | Door tier guessed looser than it is to dodge a flag or a human-verified approval, with nothing mechanical to catch a *novel* one-way effect no glob covers |
| build | `merge-gate.mjs --early` (contract + proof-shape, no CI read yet); `state.mjs --companions` (required: `review-loop`, `create-pr` every tier, `quality-pass` on Lite/Full, `aw-verify` on Lite/Full); the sentinel (`run-checks.mjs --no-write`, Full tier only) | A companion's skip is accepted (`--accept-skip`) for a reason that does not actually hold at Ready; the early gate passes on a contract whose door tier was guessed wrong at Intake |
| ready | `review-loop` (must run at the top level, never `--force`/`--merge`); `verify-comment.mjs --check --proven` (skipped cleanly when proof is not configured, never invented); `ci-ran.mjs` / `threads.mjs`; `ui-verify`'s layout check folds into the same proof gate | A repo with no CI (`--no-ci`) is a real gap in disguise if `ci-ran.mjs`'s "no checks reported" read is wrong for a repo whose workflow has a narrow path filter; a stale preview session is mistaken for a login failure |
| merge | `merge-gate.mjs`'s five ordered halves (contract → CI → threads → proof → state); `manual_merge_paths` checked before any review; `approval-wait.mjs` (names a required check in `.agents/aw/atelier.yml`, or is a person's job with no wait); never `--admin`/`--force` | **A mechanical-policy refusal (size cap or a routeGlobs false match) is indistinguishable, to a human reading the sticky comment, from a correctness refusal — nothing in the comment or in `stage-2-merge.md`/`flag-policy.md` tells a human merging manually that every functional half (CI, threads, proof, approval) had already passed and only a policy threshold was open** (F1) |
| deliver | `pipeline.mjs` (bounded wait, one fix, else revert); `deployment-verify` only with validated `stages.deliver.verify: true`, preserving its rollback policy and fail-closed outcomes; disabled health remains unchecked with human flag activation | A pipeline run cancelled by a concurrency group (another PR merging right behind) reads identically to a run atelier never checked; the sticky comment is left `held` even once the superseding run finishes green, because nothing re-polls it after the hold is written |

The matrix is not exhaustive — when a real failure exposes a guard not listed here, add it as part of a confidence-gated, user-approved diagnosis.

Build resume reads AW's plan budget through [stage-0-build.md](./stage-0-build.md); a budget blocker becomes `hold --kind needs-decision` when a PR exists, or the pre-PR failure path otherwise.
Check this boundary when Atelier restarts exhausted work; the plan remains the sole counter and `--retry` grants no allowance.

---

## Failure taxonomy

| ID | Class | Symptom | Primary stage | Primary gate / companion |
| --- | --- | --- | --- | --- |
| F1 | Mechanical-refusal / correctness conflation | The merge gate refuses on a policy threshold (`maxUnflaggedLines`, a `routeGlobs`/path-glob false match) while every functional check (CI, threads, proof, approval) already passed; a human reads the refusal as "something is wrong with this PR" rather than "a number or a glob needs a second look", and merges manually outside the gate rather than asking atelier to re-evaluate the policy. Root cause confirmed in [dash0hq/dash0#31402](https://github.com/dash0hq/dash0/pull/31402): `routeGlobs` carried a bare `"**/pages/**"` that matched any directory literally named `pages` anywhere in a repo, not just the Next.js Pages Router convention, and false-flagged a new test file under a `pages/agent0-page/components/...` feature-folder convention as a new route, on top of a genuine 209-line size trigger. | merge | [`flag-policy.md`](./flag-policy.md) § Rollout scope, `merge-gate.mjs`'s `routeGlobs` |
| F-novel | Novel mode | Does not match any existing row | — | Diagnosis proposes a new row inline (added on user approval only) |

The taxonomy is **append-only** — every novel failure mode adds a new row, the row is justified by a diagnosis that cleared `confidence(analysis) ≥ 90 %` AND was user-approved at apply time.
Speculative categories were intentionally not pre-populated beyond F1 (a real, already-diagnosed incident) — they push the diagnoser toward forcing a match where none exists.

### F1 — resolution applied

`routeGlobs`'s default dropped `"**/pages/**"`, keeping only the precise Next.js App Router patterns (`**/app/**/page.{tsx,ts,jsx,js}`); a repo still on the Pages Router declares its own narrower pattern in `.agents/aw/atelier.yml`'s `stages.merge.flag_policy.route_globs`. A regression case was added to `merge-gate.mjs --self-test` pinning that a file under a `pages/`-named feature folder, outside `app/`, is never read as a route. This closes the *mechanical* half of F1; the *human-reads-a-policy-refusal-as-a-correctness-refusal* half is still open — see the hard invariant below and the gap this leaves in [`merge-gate.md`](./merge-gate.md)'s refusal message, which names the trigger but not which of "this looks broken" vs. "this is just a number" it is.
The sticky comment narrows that half: a stop at Verify or Merge names which of CI, review threads, and proof passed on that head (`Passed at <sha>: …`), a `policy` hold says only a policy threshold is open ([`state.md` § Hold kinds](./state.md#hold-kinds)).

---

## Hard invariants

The diagnoser must not propose to relax any of these without explicit user confirmation:

- **`gh pr merge`, GitHub's merge queue, and any repo auto-merge setting are never used ahead of a passing gate on the live head** — not to hold a queue slot, not because CI and review already look clean, and not after the gate refuses once. A diagnoser must never propose a path around `merge-gate.mjs`'s exit code; F1's fix is in the gate's own data (`routeGlobs`), never in a bypass.
- **A refusal is never judged against the user's instruction.** "Ship it" never covers running `aw-verify` as optional, calling a refusal disproportionate, or substituting a manual check and recording the stage as if that satisfied the gate ([`merge-gate.md`](./merge-gate.md)).
- **The contract is the author's, never the gate's to edit around.** [`stages.md`](./stages.md): "never edit the PR body to make the gate pass."
- **`manual_merge_paths` is checked before any review or approval**, and a PR matching one is never merged by atelier, whatever the review decision ([`stage-2-merge.md`](./stage-2-merge.md)).
- **A human-verified signal is never inferred** — a bot's approval, an `LGTM`, or a quiet thread changes nothing; only an explicit `state.mjs --human-verified` call counts, and it goes stale the moment the head moves and the diff since then touches a UI file ([`flag-policy.md`](./flag-policy.md) § Human-verified).
- **The record is part of the stage, not an afterword.** A stage is not finished until its decision is written to the PR's atelier comment before the next stage's first action; the merge gate refuses a PR whose comment has no live Ready `proceed` on the head it judges (`refused_by: state`), and a backfilled Ready is never the live record the gate accepts ([`stages.md`](./stages.md)).
- **Degraded companions are named, never silently skipped.** A `Degraded:` line is required for every companion that did not run, in every tier's terminal block (mirrors `autonomous-workflow`'s same invariant).
- **Atelier never approves a PR itself and never asks a bot to.** It only waits for the repo's own automatic approval or a person's review; merging after is `prepare`'s job ([`stage-2-merge.md`](./stage-2-merge.md)).

---

## Artifacts

| File pattern | Produced by | When |
| --- | --- | --- |
| The PR's `<!-- atelier:v1 -->` sticky comment (status card + Run details table + the hidden `<!-- atelier:v1:state {...} -->` JSON) | `state.mjs --upsert` | After every stage decision |
| LoreKit `bus` memories, tag `loop::atelier-decisions`, kind `bus`, host `atelier` | [`decision-log.md`](./decision-log.md) | After every stage decision and every detected outcome |
| Per-PR outcome record, key `{scope}::atelier-decisions::pr-{n}-outcome` | [`decision-log.md`](./decision-log.md), the nightly outcomes sweep | Once an atelier-merged PR's deploy and pipeline settle |
| `gate.json` / `ci.json` / `threads.json` (ephemeral, not committed) | `merge-gate.mjs`, `ci-ran.mjs`, `threads.mjs` | Per stage run; also the evidence files an offline/MCP-only run passes back in |
| `atelier.run` OTel spans (`atelier.run.outcome`, `atelier.gate.decision` · `.refused_by`, `atelier.memory.*`, …) | [`telemetry.md`](./telemetry.md) | Throughout every run, via `telemetry.mjs` |
| [`dashboards/atelier.json`](../dashboards/atelier.json) (Perses) | committed, read against the telemetry above | In-flight runs by stage/state, stage time, hold/companion/outcome breakdowns |

A diagnosis should read the sticky comment's JSON state first (it is the authoritative, structured record of what each stage decided and why) before falling back to the transcript.

---

## Lessons scope

Atelier records every stage decision as a LoreKit `bus` memory (`loop::atelier-decisions`, see Artifacts above), but — unlike `autonomous-workflow`, which reads a dedicated `loop::aw-lessons` bucket as promotion-eligible evidence — **atelier has no fast-tier self-improvement loop of its own yet**. A diagnosis can read `loop::atelier-decisions` bus events as a historical record of what happened, but nothing there is written as an advisory lesson the next run applies automatically. Adding one (see `create-skill`'s `self-improvement-loop-pattern.md`) is a reasonable next step once a few more diagnoses have run, not before.

---

## Validators

- `node scripts/merge-gate.mjs --self-test` — the merge gate's own ~210-case suite; run after any change to `rules/flag-policy.md`, `rules/merge-gate.md`, or the script itself.
- `node scripts/shortcut-suite.mjs --self-test` — proves `state.mjs`, `journal.mjs`, and `merge-gate.mjs` refuse every known shortcut (`scripts/eval/docs/evals.md` § Layer 2); run after any change that touches recording, provenance, or gate ordering.
- `node scripts/state.mjs --self-test`, `node scripts/card.mjs --self-test`, and the other scripts' own `--self-test` flags, scoped to whichever script a diagnosis's fix touches.
- `claude plugin validate skills/workflow/atelier` — frontmatter + structure check.
- No automated end-to-end suite exists for a full stage sequence against a real PR; a diagnosis that changes stage sequencing itself (as opposed to one script's logic) should say so and recommend a manual `/atelier <pr-url>` run as its own validation step.
