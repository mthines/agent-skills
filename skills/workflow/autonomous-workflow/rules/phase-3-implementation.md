---
title: 'Phase 3: Implementation'
impact: HIGH
tags:
  - implementation
  - coding
  - phase-3
---

# Phase 3: Implementation

## Contents

- [Receiving Planner Handoff](#receiving-planner-handoff)
- [Lessons Read](#lessons-read)
- [Overview](#overview)
- [Prerequisite](#prerequisite)
- [Core Principles](#core-principles)
- [Procedure](#procedure)
- [TDD Trigger](#tdd-trigger)
- [UX Trigger](#ux-trigger)
- [Observability Trigger](#observability-trigger)
- [Implementation Checklist](#implementation-checklist)
- [References](#references)

## Receiving Planner Handoff

This is the executor's entry phase. Before starting Step 1 of implementation:

Read [attempt-budget.md](./attempt-budget.md) and apply the plan checkpoint through the remaining phases, including any compaction or handoff.

1. Verify you're inside the worktree (`pwd && git branch --show-current`).
2. Read `plan.md` end-to-end:
   ```bash
   cat .agent/$(git branch --show-current)/plan.md
   ```
3. Verify the Acceptance Criteria section is non-empty (these are the
   contract you'll gate Phase 4 testing against).
4. **Bail if missing:** if `plan.md` doesn't exist, is malformed, or has no
   Acceptance Criteria, STOP and tell the user "no brief to execute — run
   aw first."
5. Log the takeover:
   ```markdown
   - [TIMESTAMP] Phase 3: executor took over (brief version N, M checks sealed)
   ```

See [`planner-executor-handoff.md`](./planner-executor-handoff.md) for the
full handoff contract.

## Lessons Read

**Anchor:** `lessons-read`

Load `aw-lessons` for the area being implemented — **only when `plan.md` has no
`## Lessons applied` section** (i.e. the planner did not already apply them at
Phase 1). This covers the no-planner paths: Lite Mode, the `fix-bug` fast-lane,
and any direct executor dispatch. If `plan.md` already lists applied lessons,
skip — they are already in context.

```
memory.list { scope: "repo::{owner}/{repo}", tags: ["loop::aw-lessons"], limit: 50 }   # no-op if memory.* not connected
memory.list { scope: "global",               tags: ["loop::aw-lessons"], limit: 50 }
```

Union both results. Match each lesson's **Applies when** line against the files /
area you are about to touch; treat matches as constraints (same advisory rule
as the planner's read). `repo::` lessons win on conflict with `global`.
Full contract: [`self-improvement-loop.md`](./self-improvement-loop.md#fast-tier--read-lessons).

Disable by removing this invocation (see
[`companion-skills.md`](./companion-skills.md#registry)).

## Overview

Incremental implementation with continuous verification. Work in the isolated
worktree created in Phase 2. Follow existing patterns, commit at logical
milestones, and invoke companions per task signal.

Companions invoked from this phase **never block, and are always reported** (`ran` or `skipped (<reason>)`) — see
[`companion-skills.md`](./companion-skills.md) for the full registry.

## Prerequisite

Before starting, verify:

| Check                                   | Command                                                |
| --------------------------------------- | ------------------------------------------------------ |
| Worktree exists                         | `gw list` (with `gw`) or `git worktree list` (native)  |
| Currently in the worktree directory     | `pwd`                                                  |
| Dependencies installed                  | per project (`pnpm i`, `go mod tidy`)                  |
| Environment validated                   | type-check or compile passes                           |
| `plan.md` populated (Full Mode)         | `cat .agent/{branch}/plan.md`                          |

If the worktree was not created, **STOP and return to Phase 2.**

## Core Principles

| Principle                              | What it means                                    |
| -------------------------------------- | ------------------------------------------------ |
| Reach before write, then the ladder    | List every caller, test, fixture, config, and export the change reaches; take the smallest rung that holds — [`smallest-change.md`](./smallest-change.md) |
| Follow existing patterns               | Consistency with codebase                        |
| Implement incrementally                | Small, focused changes — one concern per edit    |
| Verify before dependent work           | Fast checks, then runnable slices per [implementation-feedback.md](./implementation-feedback.md) |
| Commit at logical milestones           | Atomic commits with conventional format          |
| Invoke companions per signal           | TDD / UX / measurable at the right moments       |
| Controlled fan-out when file-disjoint  | Cap 3 concurrent sub-agents; each inherits Sub-Agent Resource Discipline (see [`rules/parallel-coordination.md#sub-agent-resource-discipline`](./parallel-coordination.md#sub-agent-resource-discipline)) |

---

## Procedure

### Step 1: Read the brief

Open `.agent/{branch}/plan.md`.
Touch only the files in **File Changes**, and nothing the **Guardrails** name.
Follow the **Implementation Order** section verbatim when the plan has one; otherwise use this default order:

1. Types / interfaces (if TypeScript)
2. Core logic / pure functions
3. UI components (if applicable)
4. Integration / glue code
5. Configuration updates

On Lite Mode, and on Micro (no `plan.md`), use the default order and the files the brief names.

### Step 2: One Change at a Time

**Before editing**

- Read the existing file completely.
- Identify insertion points.
- Note the existing patterns and naming.

**During editing**

- Make a single focused change.
- Match existing code style and formatting.

**After editing — verify (fast check)**

Run the project's fastest type-check / compile loop. Examples:

```bash
# TypeScript — scoped (preferred inside sub-agents)
npx tsc --noEmit -p <project-tsconfig>   # if tsconfig.json has "references"
npx eslint <changed-files>               # lint only the files you touched
# If no project references exist, SKIP tsc in sub-agents — leave it to Phase 4 Step 6
# WARNING: npx tsc --noEmit (no path) is FORBIDDEN inside sub-agents —
#          it loads the whole program regardless of file arguments.

go vet ./...                  # Go vet (scoped by module — acceptable)
cargo check                   # Rust compile check (scoped by crate — acceptable)
ruff check <file>             # Python lint
```

> **Sub-Agent Resource Discipline applies here.** Inside a sub-agent, run
> only scoped / path-narrowed commands. Whole-project `npm run lint`,
> `npx tsc --noEmit` (without project refs), `npm test` (without
> `--testPathPattern`), and `npm run build` are reserved for the orchestrator.
> See [`rules/parallel-coordination.md#sub-agent-resource-discipline`](./parallel-coordination.md#sub-agent-resource-discipline).

| Outcome           | Action                                                                 |
| ----------------- | ---------------------------------------------------------------------- |
| Pass              | On Lite and Full, apply [implementation-feedback.md](./implementation-feedback.md) before dependent work; continue editing if the slice is not runnable yet. Micro keeps its fast check. |
| Fail              | Fix immediately. **Max 3 attempts on the same failure.**               |
| Still failing     | Stop iterating; reassess the approach (re-read the surrounding code, revisit `plan.md`, ask if root assumption is wrong) |

The 3-attempt cap mirrors the [Phase 4 stuck-loop protocol](./phase-4-testing.md#stuck-loop-detection)
and exists for the same reason: more than three local attempts almost always
means the mental model is wrong.

### Step 3: Companion Triggers

Invoke companions at the moments described below. Detailed trigger conditions,
invocation, and disable instructions live in:

- [TDD Trigger](#tdd-trigger) — pure logic / business rules
- [UX Trigger](#ux-trigger) — UI files touched
- [Observability Trigger](#observability-trigger) — API/handler or user-facing files touched

**No companion blocks the workflow, and every one is reported `ran` or `skipped (<reason>)`** — log the result and continue.

### Step 4: Commit at Milestones

Every 2-3 files (or after a logically complete unit), commit:

```bash
git add <changed-files>
git commit -m "<type>(<scope>): <description>"
```

**Conventional commit format:**

| Type     | Example                                              |
| -------- | ---------------------------------------------------- |
| `feat`   | `feat(ui): add dark mode toggle button`              |
| `feat`   | `feat(theme): implement theme context provider`      |
| `test`   | `test(theme): add theme toggle unit tests`           |
| `refactor` | `refactor(api): extract pagination helper`         |
| `fix`    | `fix(parser): handle empty input`                    |

**Rules:**

- One logical change per commit.
- Descriptive messages — explain *why* in the body when non-obvious.

### Step 5: Keep `plan.md` honest — Progress Log + drift write-back (Full Mode)

`plan.md` is only worth keeping if it is **consumed and kept current** — a
write-once, never-re-read plan is dead weight. Two obligations:

**(a) Progress Log.** At each milestone (not after every file), append to the
Progress Log in `.agent/{branch}/plan.md`:

```markdown
- [2026-04-29T15:42:10Z] Phase 3: Implemented ThemeContext + ThemeToggle
- [2026-04-29T15:48:33Z] Phase 3: Updated Tailwind config for dark mode classes
- [2026-04-29T15:51:05Z] Phase 3: ux() — ran (2 contrast suggestions integrated)
- [2026-04-29T15:55:12Z] Phase 3: measurable(implement) — skipped (not installed)
```

**(b) Drift write-back.** When implementation reveals that a *decision* or
*requirement* in the plan no longer matches reality — the classic stale-plan
failure mode, from evidence drift (a decision proved wrong) or conversation
drift (the user changed direction mid-run) — **update the affected `plan.md`
section**, not only the Progress Log. If an Acceptance Criterion changes,
re-derive its `checks.yaml` entry too (IDs stay in sync). A silently stale plan
misleads the next reader (a resumed session, `confidence`, the walkthrough); a
one-line log entry that contradicts the section body above it is worse than no
log. Keep the edit minimal — this is not a re-plan (that is the Phase 4
stuck-loop's job), just keeping the handoff document truthful.

A user-requested change that arrives mid-run is conversation drift, **not scope
creep** — fold it into the plan and implement it; never bounce it back as
out-of-scope (see
[`safety-guardrails.md#user-requested-changes-are-never-scope-creep`](./safety-guardrails.md#user-requested-changes-are-never-scope-creep)).
If the change is large enough to need re-planning (architectural / cross-cutting),
hand back to the planner rather than absorbing it as a minimal drift edit.

Use full ISO 8601 timestamps with hours, minutes, seconds.

### Step 6: Periodic Broader Validation

After every 2-3 files, run a wider check beyond the fast type-check:

```bash
# Tests related to changed code
npm test -- --testPathPattern="<area>"

# Full build
npm run build
```

**Self-assessment questions:**

- Is the implementation tracking with `plan.md`?
- Any deviations? Are they justified, and is `plan.md` updated?
- Are checks getting cleaner each iteration, or repeatedly catching the same class of issue?

If the same class of issue keeps appearing, that's a Phase-4-style stuck loop
forming early. Stop, reassess, and consider re-reading `plan.md` before
continuing. See [Phase 4 stuck-loop protocol](./phase-4-testing.md#stuck-loop-detection)
for the recovery pattern.

### Step 7: Pre-Testing Commit

After all implementation is complete:

```bash
git add .
git commit -m "feat(scope): implement <feature-name>

- Detail 1
- Detail 2"
```

---

## TDD Trigger

This section is the anchor referenced from [`companion-skills.md`](./companion-skills.md#registry).

**When:** task involves pure logic, business rules, or the user explicitly
requested "test-driven" / "TDD".

```bash
Skill("tdd")
```

| Behavior                       | Detail                                                              |
| ------------------------------ | ------------------------------------------------------------------- |
| Owns the inner loop            | TDD drives RED-GREEN-REFACTOR cycle; you do not run a separate review per file while TDD is active |
| Replaces verify-after-editing  | TDD's GREEN step is the verification                                |
| If skill missing               | Log `tdd() — skipped (not installed)` and fall back to verify-after-editing in Step 2 |
| Progress Log entry             | `[TIMESTAMP] Phase 3: tdd() — ran` (or `skipped (<reason>)`) |

Disable: remove the `Skill("tdd")` invocation from this section. Registry:
[`companion-skills.md`](./companion-skills.md#registry).

---

## UX Trigger

This section is the anchor referenced from [`companion-skills.md`](./companion-skills.md#registry).

**When:** files written or edited in this phase include any of:

| Pattern                              | Examples                                          |
| ------------------------------------ | ------------------------------------------------- |
| `*.tsx`, `*.jsx`                     | React components                                  |
| `*.vue`                              | Vue single-file components                        |
| `*.svelte`                           | Svelte components                                 |
| React Native screens                 | `screens/**/*.tsx`, Expo Router `app/**/*.tsx`    |

```bash
Skill("ux")
```

| Behavior                       | Detail                                                              |
| ------------------------------ | ------------------------------------------------------------------- |
| When to invoke                 | On each runnable UI slice and its captures, per [implementation-feedback.md](./implementation-feedback.md), before dependent work |
| Purpose                        | Catch accessibility / design issues while changes are fresh         |
| If skill missing               | Log `ux() — skipped (not installed)`; do a manual a11y scan if confident |
| Progress Log entry             | `[TIMESTAMP] Phase 3: ux() — ran` (or `skipped (<reason>)`) |

**Locator stability note.** Accessible names also serve E2E test stability.
When implementing UI, prefer semantic HTML and accessible names (`getByRole`,
`getByLabel`) so the locator ladder works without `data-testid`. Reach for
`data-testid` only when the source genuinely needs it (icon-only controls,
canvas-rendered elements, ambiguous repeated rows). When you do, commit the
`data-testid` in the same diff as the consuming code, never as a brittle CSS
selector workaround in a test. Full criteria:
[`e2e-testing/rules/locator-strategy.md`](../../../testing/e2e-testing/rules/locator-strategy.md).

Disable: remove the `Skill("ux")` invocation from this section. Registry:
[`companion-skills.md`](./companion-skills.md#registry).

---

## Observability Trigger

This section is the anchor referenced from [`companion-skills.md`](./companion-skills.md#registry).

**When:** files written or edited in this phase match any pattern in
`measurable`'s own
[`rules/scope-detection.md`](../../../quality/measurable/rules/scope-detection.md#step-2-infer-from-the-diff-when-no-profile-exists)
Step 2 table (`web`/`mobile`/`api`/`worker` classifications) — that table is
the single source of truth for these patterns; this section does not
restate it, so it cannot drift out of sync.

```bash
Skill("measurable", "implement")
```

| Behavior                       | Detail                                                              |
| ------------------------------ | ------------------------------------------------------------------- |
| When to invoke                 | After the relevant files are written, before Phase 4 testing        |
| Purpose                        | Ensure the change ships with traces/metrics/logs (API) or a RUM event (user-facing), and that every new error/warning path is visible instead of silent |
| Delegation                     | Frontend event design delegates further to `rum-tracking`; backend spans/metrics delegate to `otel-instrumentation`/`otel-semantic-conventions` when installed, else the skill's own fallback rules |
| If skill missing               | Log `measurable() — skipped (not installed)`          |
| Progress Log entry             | `[TIMESTAMP] Phase 3: measurable(implement) — ran` (or `skipped (<reason>)`) |

This is the authoring half of the pair with the [Observability Gate](./phase-4-testing.md#observability-gate)
in Phase 4, which verifies the coverage this step adds before the loop can
call the change done.

Disable: remove the `Skill("measurable", "implement")` invocation
from this section. Registry: [`companion-skills.md`](./companion-skills.md#registry).

---

## Implementation Checklist

- [ ] `aw-lessons` read at executor entry when `plan.md` had no `## Lessons applied` (anchor: `lessons-read`)
- [ ] All planned files modified
- [ ] Code follows existing patterns
- [ ] Fast check passes after each edit (max 3 attempts per failure)
- [ ] Lite / Full runnable slices and their changed connections exercised before dependent work; unavailable boundaries named under `Not checked:`
- [ ] TDD invoked if pure logic / business rules
- [ ] UX invoked if UI files touched
- [ ] UI components are locatable by role / label without `data-testid`, or any `data-testid` is committed in the source diff alongside its consumer
- [ ] `measurable(implement)` invoked if API/handler or user-facing files touched
- [ ] Commits are logical, atomic, conventional
- [ ] Progress Log updated in `.agent/{branch}/plan.md` (Full Mode); plan/checks drift written back if a decision or AC changed
- [ ] Ready for Phase 4 testing

## References

- [`companion-skills.md`](./companion-skills.md) — full companion registry and disable instructions
- [`safety-guardrails.md`](./safety-guardrails.md) — hard stops and limits
- [`phase-2-worktree.md`](./phase-2-worktree.md) — prior phase
- [`phase-4-testing.md`](./phase-4-testing.md) — stuck-loop protocol referenced above
