---
title: autonomous-workflow — Diagnostic Surface
impact: HIGH
tags:
  - diagnose
  - autonomous-workflow
  - meta
---

# autonomous-workflow — Diagnostic Surface

This file declares the contract `/create-skill diagnose autonomous-workflow` reads to parameterize the generic Diagnose Mode procedure for this skill.
The contract spec lives at [`skills/authoring/create-skill/rules/diagnostic-surface.md`](../../../authoring/create-skill/rules/diagnostic-surface.md).

---

## Source root

`skills/workflow/autonomous-workflow/`

---

## Phase model

| Phase | Name                       | Rule file                                                      | Gate                                          |
| ----- | -------------------------- | -------------------------------------------------------------- | --------------------------------------------- |
| 0     | Validation                 | [phase-0-validation.md](./phase-0-validation.md)               | User confirmed understanding                  |
| 1     | Planning                   | [phase-1-planning.md](./phase-1-planning.md)                   | Brief validation (deterministic) passes       |
| 2     | Worktree Setup             | [phase-2-worktree.md](./phase-2-worktree.md)                   | Worktree created, `plan.md` written           |
| 3     | Implementation             | [phase-3-implementation.md](./phase-3-implementation.md)       | Fast checks and runnable-slice feedback before dependent work; unavailable boundaries named |
| 4     | Testing                    | [phase-4-testing.md](./phase-4-testing.md)                     | All tests pass OR user-approved stop          |
| 5     | Documentation              | [phase-5-documentation.md](./phase-5-documentation.md)         | Docs reflect changes (incl. `CLAUDE.md`)      |
| 6     | PR Creation                | [phase-6-pr-creation.md](./phase-6-pr-creation.md)             | Walkthrough shown, draft PR opened            |
| 7     | CI Gate + Optional Cleanup | [phase-7-ci-gate.md](./phase-7-ci-gate.md)                     | CI green OR user-approved stop                |

---

## Existing guards per phase

| Phase | Existing guards                                                                                                  | Typical gaps                                                                                                  |
| ----- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 0     | Tier detection (Micro/Lite/Full) via the `aw` dispatcher; user confirms understanding; scope alignment delegated to the `interview` companion when installed (SSOT for restate-and-diff + missing-information gate; writes `brief.md`), inline restate-and-diff + missing-information gate as the fallback; `blocking` halts even under `--no-confirm` | Tier under-selected (a Full task routed as Micro/Lite) → the Full brief, its sealed checks, and the corrections skipped; Micro chosen for a change that carried hidden logic; a load-bearing unknown classified `advisory` instead of `blocking` (hallucinated requirement); `interview` and inline gate drift apart so behavior differs by whether the companion is installed; brief.md written but Phase 1 re-derived scope instead of reading it; the request reached the phase machinery directly (`/autonomous-workflow`, or a trigger phrase the parent's description reclaimed) so tier detection and the universal lessons loop never ran |
| 1     | `lorekit(memory.list loop::aw-lessons)` (fast-tier lessons applied as constraints); dependency-graph-first localization; Existing Code Survey per planned `create` (rule #10); AC traceability `AC-{n}` + `(covers: R{m})` (rule #9); deterministic brief validation; [corrections](./corrections.md) C1–C2 shape the brief | Plan missed a hidden constraint or an entry point of a boundary; validation didn't cover the failure shape; a recorded lesson existed but its **Applies when** line didn't match the task so it wasn't applied; reuse search ran by name not responsibility so a semantic duplicate shipped anyway |
| 2     | Worktree isolation; `aw-create-plan` writes `plan.md` (Core sections always; Extended sections per `Include when` trigger) + `checks.yaml` (one check per `AC-{n}`, rule #11 sync) | `plan.md` missing a Core section the executor / gate rely on, OR an Extended section omitted when its trigger actually applied; `checks.yaml` drifted from the plan's ACs |
| 3     | `tdd` (RED-GREEN-REFACTOR + mutation); `ux`; Sub-Agent Resource Discipline (resource-discipline language embedded in each fan-out dispatch prompt) | Companion not triggered because trigger condition was too narrow; mutation step skipped in non-TDD path; fan-out dispatch block missing the discipline language (F2) |
| 4     | Stuck-loop cap (3 Lite / 5 Full); `confidence(analysis)`; auto-replan via an execution-path re-trace; Executable Checks Loop (checks.yaml as termination condition; definitions executor-immutable; abort affordance); `lorekit(memory.write loop::aw-lessons)` at escalation | Tests passed first try → no RED phase → no mutation check; cap miscounted; lesson not written so the same stuck-loop recurs next run; a check greened by gaming (special-cased inputs) instead of a real fix |
| 5     | `docs update`                                                                                                    | Skip condition matched wrongly; `CLAUDE.md` / `README.md` / `docs/` drift                                     |
| 6     | local `review-loop` (via `create-pr` Step 5.5, or Full Step 3); `aw-create-walkthrough`; `create-pr`                                                           | Reviewer didn't compare diff against `plan.md`; walkthrough hid the issue                                     |
| 7     | CI watcher (**bounded**: stateless `gh pr checks` query first, then `timeout 540` per attempt at tool timeout `600000`, 4 attempts counted in-phase); `ci-auto-fix`; `lorekit(memory.write loop::aw-lessons)` end-of-run + promotion check | CI passed because tests were narrow; `review-loop` not installed; recurring lesson (`seen_count >= 3`) not promoted to a permanent guard; **watch issued at the default tool timeout so its expiry handler never ran (silent hang)**; **a remembered verdict reported an unobserved commit as green** |
| post-completion | User-requested changes are never scope creep ([`safety-guardrails.md#user-requested-changes-are-never-scope-creep`](./safety-guardrails.md#user-requested-changes-are-never-scope-creep)); dispatcher "Follow-ups after completion" re-detects the tier for the delta and routes | A user-proposed improvement after the PR is open is refused or accepted-then-deferred as "scope creep"; the delta's tier is not re-detected (a one-line tweak re-planned as Full, or a Full delta squeezed in as a Micro drift edit); the follow-up opens a second branch/PR instead of reusing the existing one |

The matrix is not exhaustive — when a real failure exposes a guard not listed here, add it as part of a confidence-gated, user-approved diagnosis.

For Phase 3 and Full Step 2, [implementation-feedback.md](./implementation-feedback.md) guards against advancing on static checks alone, mistaking isolated evidence for integration proof, and hiding unavailable execution.
Check its Lite and Full entry points when a run postpones all behavioral feedback until final verification; Micro retains its mechanical fast check.

For Lite/Full execution and resume, [attempt-budget.md](./attempt-budget.md) owns the plan checkpoint: save before work, resume an unfinished attempt once, and require a user allowance at exhaustion or unknown usage.
Check plan regeneration and every execution entry point when usage resets after compaction; companions and Atelier never own a second counter.

---

## Failure taxonomy

| ID      | Class                  | Symptom                                                                                       | Primary phase | Primary companion / gate                                          |
| ------- | ---------------------- | --------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------- |
| F1      | Test-by-construction   | New test imports a private copy of the SUT or duplicates its body — passes regardless of prod | 4             | the `tdd` provenance check (static + mutation) — should have run     |
| F2      | Sub-agent resource contention | Phase 3 fan-out dispatches sub-agents with whole-project `tsc`/`lint`/`test`/`build` commands; N concurrent processes saturate developer host RAM (OOM). Root cause: sub-agent prompt inherits whole-project validation commands without scoping. | 3 | Sub-Agent Resource Discipline rule — the discipline language should have been embedded in the dispatch prompt |
| F3      | Plan artifact lacks human-review surface | `plan.md` has no fast-read TL;DR optimized for direction agreement; the user cannot evaluate the planner's direction in under 60 seconds, so the handoff "review" path requires reading the full plan | 2 | `aw-create-plan` brief — `## Task` section (Core) + validation checklist; post-hoc review via the walkthrough Review summary |
| F4      | Planner edit-driven iteration gap | After `plan.md` is written and the handoff message is emitted, the user has no way to edit `plan.md` directly and have the planner consume those edits as new constraints. Today the only options are accept-as-is, `refine` (planner-driven only), or abandon. Compounded by `plan.md` lacking a `version:` frontmatter field that would survive iterations. | 2 → 3 handoff | `rules/planner-executor-handoff.md` — Edit-driven iteration loop + `iterate` reply option in both handoff messages; `skills/workflow/aw-create-plan/SKILL.md` — `version:` frontmatter field |
| F5      | PR-delivery polish/review collapse | Phase 6 opens the draft PR without the local pre-push `review-loop` (`branch-reviewer` → apply → `polish simplify`) actually running or running observably — often an over-correction that misapplies a repo's parallel/cascading-verify (lint/tsc/test execution) prohibition to the *allowed* sequential quality pass. Tell-tales: missing `walkthrough.md` in Full Mode; create-pr report carries the CI block but no `Pre-push review` line, or one reading `skipped`. | 6 | `rules/phase-6-pr-creation.md` — Phase 6 Delivery Receipt gate (`--no-post-review`-only create-pr requirement + deterministic `walkthrough.md` check + per-sub-step receipt) |
| F6      | Capability gate written as a tool-name check | A dispatch-availability gate tests for the literal tool name `Task` rather than for the capability, so a harness that spells the tool `Agent` (the Claude Agent SDK harness behind Claude Code on the web and in cloud sessions) is read as having no sub-agent dispatch. Downstream, the run takes a degraded path it did not need — `review-loop` skips at iteration 0 and the PR ships `NOT REVIEWED`, or the Full tier drops to single-context. Self-concealing: every degraded path reports as a legitimate outcome, so nothing contradicts the misread. | 6 → 7 (and `aw` routing) | `review-loop` Step 0 precondition, `pr-review` Step 2, `aw`'s routing + review recovery — all three must test the capability (does any available tool dispatch a sub-agent?), never one spelling |
| F7      | Recovery path re-runs the failed dispatch | A recovery step exists for a capability the recovering context also lacks, and invokes the same thing that just failed instead of branching on its own capability — so it consumes a step and recovers nothing. Instance: `aw`'s review recovery called `Skill("review-loop", …)` bare after the executor's review skipped, and skipped again at iteration 0 whenever `aw` itself held no dispatch tool. | 6 | `aw`'s "Review recovery when the executor could not dispatch" — branch on the recovering context's own capability: invoke the loop when it holds a dispatch tool or cannot tell, and hand back a named `NOT REVIEWED` when it holds none, never a silent skip |
| F-novel | Novel mode             | Does not match any existing row                                                               | —             | Diagnosis proposes a new row inline (added on user approval only) |

The taxonomy is **append-only** — every novel failure mode adds a new row, the row is justified by a diagnosis that cleared `confidence(analysis) ≥ 90 %` AND was user-approved at apply time.
Speculative categories were intentionally not pre-populated — they push the diagnoser toward forcing a match where none exists.

---

## Hard invariants

The diagnoser must not propose to relax any of these without explicit user confirmation:

- **Phase 0 and Phase 2 are mandatory.** Validation and worktree isolation are not optional.
- **Full-tier brief validation is non-removable.** The brief is validated deterministically before dispatch; a failed validation is fixed, never waived.
- **Companions degrade silently.** Never make the workflow block on a missing companion (brief validation is not a companion).
- **Artifact paths are `.agent/{branch}/`, never `.gw/{branch}/`.**
- **A GitHub *access path* is required; `gh` is one of two, and `gw` is optional with a native fallback.** Phases 6–7 resolve `ACCESS_PATH` (`gh` | `mcp` | `none`) once via [`github-access.md`](../../../../agents/shared/rules/github-access.md) — never by `which gh`, never by `gh auth status`. A diagnoser must never propose reinstating a `which gh` hard-stop: `gh` is absent by design in Claude Code cloud sessions, where `mcp__github__*` is the path. With `none`, GitHub steps degrade and are named in `Degraded:`; they are never reported as done.
- **The system-prompt for the agent template stays lean.** It references `SKILL.md` rather than duplicating procedures.
- **The `aw` dispatcher is a skill, and the tier table has exactly one home.** `aw` is `aw/SKILL.md` (invoked `/aw`), not an agent: it runs in the caller's context so `aw-executor` is dispatched from the top-level rung and keeps its own `Task` grant. It must not regrow a `tools:` block, a `model:` line, or an inline copy of the tier table — that table lives only in [`SKILL.md` Step 1](../SKILL.md#step-1-detect-workflow-mode-mandatory) and the dispatcher links it. Because a skill cannot grant itself tools, a missing `memory.*` / `gh` / GitHub-MCP grant must be named in `Degraded:` rather than silently swallowed. A diagnoser must never propose converting `aw` back to an agent to "give it tools" — see [`CLAUDE.md`](../CLAUDE.md#the-dispatcher-is-a-skill-not-an-agent--design-intent).
- **`aw` is the only natural-language entry point.** The dispatcher's `description:` owns the trigger vocabulary; the parent `autonomous-workflow` skill's description carries none of it and is reached by `/autonomous-workflow` or by `aw` itself. A request that lands on the parent directly runs the phases with tier detection and the universal lessons loop skipped — the two things the dispatcher exists to own. Both halves hold: the parent quotes no trigger phrase and makes no `Triggers on` / `Use when` claim, and every phrase `aw` advertises exists in [`routing.rule.md`](../templates/routing.rule.md) (which is also the live L2 `aw-should-trigger` rubric, so it can never be slimmed to remove the duplication). A diagnoser must never propose fixing a missed trigger by adding vocabulary to the parent's description — the fix belongs in `aw`'s description and the routing rule, in the same change.
- **Sub-agent dispatch availability is tested as a CAPABILITY, never as a tool name — and every degradation it feeds fails closed.** The dispatch tool is spelled `Task` in the Claude Code CLI and `Agent` in the Claude Agent SDK harness behind Claude Code on the web and in cloud sessions; other hosts may add further spellings. Each check — `aw`'s Full-tier routing and its review recovery, [`review-loop`](../../../quality/review-loop/SKILL.md)'s Step 0 precondition, [`pr-review`](../../../quality/pr-review/SKILL.md)'s Step 2 — asks whether *any* available tool dispatches a sub-agent (F6). Where the capability is absent, the review arm hands back a named `NOT REVIEWED` (there is no review route without a dispatch tool) and the split arm takes single-context Full. Where it is merely *undetermined*, both arms attempt the dispatch: the review arm invokes `review-loop`, whose Step 0 settles the capability and returns a named skip line the caller relays, and the split arm falls back to single-context Full only when the dispatch fails **loudly** (`Failed to run agent`), because pre-emptively discarding context isolation costs more than one recoverable failed dispatch. Both arms fail closed under either state — a skip is always reported by name, never silent (F7). A diagnoser must never propose reinstating a literal-name check, and must never propose a capability probe that *gates* a quality companion: that design was rejected in v3.22 because it fails open, and this check is admissible only because it gates nothing and fails closed. See [`CLAUDE.md`](../CLAUDE.md#adaptive-dispatch-the-aw-dispatcher--design-intent).
- **Stuck-loop caps (3 Lite / 5 Full) are load-bearing.** Changing them requires updating every coupled surface listed in [`CLAUDE.md`](../CLAUDE.md#the-mode-aware-stuck-loop-cap-3--5-and-auto-replan).
- **Sub-Agent Resource Discipline is non-relaxable.** Sub-agents MUST run scoped/path-narrowed validation commands only. Whole-project `tsc`, `lint`, `build`, and `test` commands are reserved for the orchestrator at Phase 4 Step 6 and Phase 6 pre-PR. A diagnoser must never propose removing this constraint or widening it to allow whole-project commands in sub-agents.
- **Episodic lessons are advisory-only.** A LoreKit `loop::aw-lessons` lesson biases the plan; it must never silently change a gate, skip a phase, or alter a cap. The only path from a lesson to changed workflow behavior is a confidence-gated, user-approved `diagnose` apply. A diagnoser must never propose auto-applying lessons to behavior or promoting them on fewer than `seen_count >= 3` (without an explicit `structural` tag). See [`self-improvement-loop.md`](./self-improvement-loop.md#entrenchment-guards-load-bearing).
- **`checks.yaml` definitions are executor-immutable and check-gaming is forbidden.** The executor flips `status:` (and amends `run:`/`setup:` only with a logged `check-run-amended` entry); `id:`/`requirement:`/`ears:`/`expect:` are never executor-edited, and the four gaming strategies (modify checks/tests, overload comparisons, record/replay state, special-case inputs) are never a valid path to green. A diagnoser must never propose relaxing these or removing the `unsatisfiable` abort affordance. See [`phase-4-testing.md#executable-checks-loop`](./phase-4-testing.md#executable-checks-loop).
- **All-green checks are necessary, not sufficient.** `checks.yaml` never replaces or weakens the test suite, `confidence` gates, `pr-reviewer` dispatch, or Phase 7 verification. A diagnoser must never propose gating any of those on "checks already passed".
- **Every wait on an external system is bounded, at both levels.** The enumerated set is: `gh ... --watch` / `gh run watch`, any poll loop that sleeps, and any command that blocks on CI, a deploy, or a remote queue. (`Task()` dispatch and `WebFetch` are **out of scope for this invariant** — a scoping decision, not a claim that they are bounded.) Both levels must hold, and checking only the first is the trap: (a) the **in-command** bound — a `--watch` with no `timeout`, or a `timeout` larger than the harness cap, never fires its own expiry; (b) the **per-call tool timeout** — Claude Code's Bash tool defaults to 120 000 ms and maxes at 600 000 ms, so a correct `timeout 540` issued at the default is still killed at 2 minutes and its expiry handling is still dead code. A grep that checks only (a) passes a run that still hangs. Retries are bounded by a cap counted **within one skill invocation**; a diagnoser must never propose an unbounded retry, a per-attempt timeout above the harness cap, or omitting the explicit tool-timeout argument.
- **A tool failure is never classified as a benign empty result.** A remote call that fails prints to stderr and nothing to stdout, so `$(cmd)` yields `""` exactly as a legitimately empty result does. Any loop that cannot tell them apart will burn its budget and escalate the wrong cause, or report "nothing to do" when it is simply blind. Every polling block must carry a non-benign default — a `case` whose `*)` arm exits non-zero, or an explicit stderr arm. A diagnoser must never propose relaxing a poll's default to "continue on anything unrecognised".
- **Watch state is queried, never carried.** A phase that needs to know CI's state runs `gh pr checks <pr>` (no `--watch`) and reads the answer for the current head. It must not inherit a recorded verdict or a spent budget from another phase or subagent: several things in Phase 6/7 push in parallel, so a remembered verdict describes a commit that may no longer be head, and a shared counter across contexts produces racing writers. Re-watching costs time; reporting an unobserved commit as green costs correctness. A diagnoser must never propose reintroducing a cross-phase watch-state file.
- **A run reports what it actually did, including what it skipped.** The universe of skippable things is the registry in [`companion-skills.md`](./companion-skills.md) plus the agent companions listed there. `aw`'s terminal block carries a non-empty `Degraded:` line naming each one that did not run and why — in every form, including the Micro/Lite one-line collapse; the Progress Log carries the same in **Full tier**, where it exists. A diagnoser must never propose suppressing a skip line to make a run read as clean — an unreviewed PR reported as reviewed is worse than a reported deviation.
- **A `blocking` missing-information gap halts even under `--no-confirm`.** The pre-authorization grant waives the Phase 0 confirmation wait, never the missing-information gate. A diagnoser must never propose letting the grant cover `blocking` gaps. See [`phase-0-validation.md#step-3c-missing-information-gate`](./phase-0-validation.md#step-3c-missing-information-gate).

---

## Artifacts

| File pattern                                  | Produced by                       | When                                |
| --------------------------------------------- | --------------------------------- | ----------------------------------- |
| `.agent/{branch}/plan.md`                     | `aw-create-plan`                  | After Phase 2 (Full Mode); handoff document |
| `.agent/{branch}/plan.v{N}.md`                | `aw-create-plan` (`snapshot` arg) | **Opt-in only** — immutable audit trail; not written by default |
| `.agent/{branch}/checks.yaml`                 | `aw-create-plan` (Step 2b)        | With the plan; the living contract — statuses updated by the executor in Phase 4 |
| `.agent/{branch}/walkthrough.md`              | `aw-create-walkthrough`           | Phase 6 (Full Mode)                 |
| Progress Log inside `plan.md`                 | Workflow itself                   | Per companion invocation            |
| Draft PR + commit history                     | `create-pr`                       | Phase 6                             |

Lite Mode runs produce a short `plan.md` but no `checks.yaml` or `walkthrough.md`, and Micro runs produce neither — diagnoses against them have a thinner evidence trail and the report should call that out as a contributing factor.

---

## Lessons scope

- Bucket: `aw-lessons` (LoreKit tag `loop::aw-lessons`, key `aw-lessons::<slug>`)
- Scope: `global` (universal) + `repo::{owner}/{repo}` (project-bound)
- Read for evidence with: `memory.list { scope: "global", tags: ["loop::aw-lessons"] }` (and `repo::{owner}/{repo}`)

Diagnose Step 2 loads promotion-eligible lessons (the store's own `seen_count >= 3`, or the `status::structural` tag) as evidence — they are the strongest signal that a failure recurs. See [`self-improvement-loop.md`](./self-improvement-loop.md).

---

## Validators

- `claude plugin validate skills/workflow/autonomous-workflow` — frontmatter + structure check.
- Manual end-to-end pattern in [`CLAUDE.md`](../CLAUDE.md#testing-changes-end-to-end): symlink locally, run a small Lite Mode task, run a larger Full Mode task. There is no automated test suite for this skill.
