---
name: aw-create-plan
description: >
  Writes the plan artifact in `.agent/{branch}/` — `plan.md` as a brief (task, guardrails,
  definition of done, turn cap, file changes) plus `checks.yaml`, its executable acceptance
  checks, sealed for `run-checks.mjs`. Use after planning and on every plan iteration;
  triggers on create plan, write plan artifact, regenerate plan, iterate on plan.
license: MIT
disable-model-invocation: false
argument-hint: '[snapshot]'
metadata:
  author: mthines
  version: '3.0.0'
  workflow_type: advisory
---

# Create Plan Artifact

Write `.agent/{branch}/plan.md` — the brief the executor runs from cold — and `.agent/{branch}/checks.yaml`, the executable Definition of Done.
A new session must be able to execute from `plan.md` alone; keep everything else out of it.

## Contents

- [Modes](#modes)
- [Prerequisites](#prerequisites)
- [Procedure](#procedure)
- [The brief (Core)](#the-brief-core)
- [checks.yaml](#checksyaml)
- [Validation](#validation)
- [Common failures](#common-failures)

## Modes

| Arg | Mode | Writes |
| --- | --- | --- |
| empty, or a full `plan.md` body (as `/fix-bug` passes) | default | `plan.md`, `checks.yaml`, `checks.lock` |
| exactly `snapshot` / `--snapshot` | snapshot | the above plus an immutable `plan.v{N}.md` |

Snapshot mode: [`rules/snapshot-mode.md`](rules/snapshot-mode.md) — read when the arg is exactly `snapshot` or `--snapshot`.

## Prerequisites

1. Phase 0 is complete: requirements confirmed with the user.
2. Phase 1 is complete: the codebase is analyzed and the approach chosen.
3. The worktree exists — write inside it, never on `main`.

## Procedure

### Step 1: Resolve paths

```bash
BRANCH=$(git branch --show-current)
DIR=".agent/${BRANCH}"
mkdir -p "${DIR}"
echo "PLAN=${DIR}/plan.md CHECKS=${DIR}/checks.yaml"
```

Never hardcode or guess the branch name.
Read the existing `version:` from `plan.md` when it exists; the new write uses that value plus 1, or `1` on a fresh plan.
Read and preserve its budget checkpoint (`turn_cap`, `attempts_started`, `active_attempt`, and the latest result under `## Turn Cap`) before rewriting an existing plan.
For initialization, unknown usage, and user-authorized extensions, read `autonomous-workflow`'s `rules/attempt-budget.md`; regeneration never grants a fresh allowance.

### Step 2: Write `plan.md`

1. Write the Core brief per [The brief (Core)](#the-brief-core) — always, in that order.
2. Keep the brief to one screen: at most 60 lines. It states outcomes and limits, never a design — the worker discovers the design while it works, and a guessed design written into a brief becomes a defect the worker follows faithfully.
   Add an Extended section only when the caller asks for one (`/fix-bug` does) — [`rules/extended-sections.md`](rules/extended-sections.md).
   The one exception is `## Edge Cases`: write it whenever its trigger holds ([`rules/extended-sections.md` § Edge Cases](rules/extended-sections.md#edge-cases)), at most 6 `EC-{n}` rows, outside the 60-line count.
3. On an iteration, append a Progress Log entry naming the new version: `- [{TIMESTAMP}] Phase 4: plan version 3 written (auto-replan after re-trace)`.

Keep premerge behavior checks separate from postdeployment health measurements.
An Atelier run adds deployed-health obligations only when `.agents/aw/atelier.yml` sets `stages.deliver.verify: true`; a `release.yml` alone is not consent.
Test a changed deployment detector or controller before merge, but reserve measurements across a real deployment for the opted-in Deliver step.
Preserve an existing user-stated production requirement until the user explicitly changes it; disabled integration never turns missing evidence into a pass.

### Step 3: Derive and seal `checks.yaml`

Write one entry per `AC-{n}`, plus one per checkable `EC-{n}` row, per [checks.yaml](#checksyaml), then seal the immutable fields:

```bash
node "${AW_SKILL_DIR:-$HOME/.claude/skills/autonomous-workflow}/scripts/run-checks.mjs" "${DIR}/checks.yaml" --seal
```

`AW_SKILL_DIR` is the directory `Skill("autonomous-workflow")` loaded from.
Re-derive and re-seal on every iteration; statuses reset to `pending`.
Skip `checks.yaml` only when the caller authors a plan whose criteria carry no `AC-{n}` IDs (the `/fix-bug` fast lane, whose repro contract fills this role).

### Step 4: Validate

Run [Validation](#validation) and fix every failure before returning.

## The brief (Core)

All timestamps are ISO 8601 with time: `2026-03-07T14:30:00Z`, never `2026-03-07`.

````markdown
---
created: {TIMESTAMP}
version: {N}
branch: {BRANCH}
task: {TASK_DESCRIPTION}
tier: {Lite | Full}
complexity: {LOW | MEDIUM | HIGH}
turn_cap: {N}
attempts_started: 0
active_attempt: null
status: approved
approved: true
---

# Plan: {TASK_DESCRIPTION}

## Task

{1–3 sentences: what changes, why, and what a reviewer will see when it is done.}

## Requirements

1. {requirement} — [user-stated | inferred] — {source: "quoted words" from the user or ticket, or the outcome a reviewer would require}

### Out of Scope

1. {item} — {reason}

## Guardrails

- Do not modify: `{path or glob}` — {source: the user, the ticket, or a repo doc}
- Keep unchanged: {public API, behaviour, output format, or config} — {source}
- Never: {forbidden move, e.g. weaken or skip a test, add a dependency, edit checks.yaml definitions}

## Acceptance Criteria (Definition of Done)

- [ ] AC-1 (covers: R1) [ui:{route}] — When {trigger}, the system shall {observable response}.
- [ ] AC-2 (covers: R2) [api:{METHOD path}] — {concrete, testable criterion}

- **After editing**: `{fast check, e.g. pnpm tsc --noEmit}`
- **Before PR**: `{full suite, e.g. pnpm test && pnpm lint}`

Done when `run-checks.mjs` prints `CHECKS {M}/{M} PASS (<sha>)` and the draft PR URL is printed.

## Turn Cap

{N} workflow attempts — {why this budget}.
Before execution and after compaction, read `autonomous-workflow`'s `rules/attempt-budget.md`; save the checkpoint before each attempt.

## File Changes

Starting points, not a fence: the worker changes whatever the task needs and names every extra file in the walkthrough.

| Action | File   | Change                  | Reason |
| ------ | ------ | ----------------------- | ------ |
| create | {path} | {purpose / key exports} | {why}  |
| modify | {path} | {expected change}       | {why}  |
````

Section rules:

| Section | Rule |
| --- | --- |
| Task | 1–3 sentences a reviewer can agree or disagree with in under a minute |
| Requirements | Numbered by position (R1, R2, …); every item tagged `[user-stated]` or `[inferred]` and cites its source; an `[inferred]` item is an observable outcome, never a design choice; Out of Scope items are not numbered |
| Guardrails | Each names a path, an interface, or a forbidden move, and its source is the user, the ticket, or a repo doc — never "be careful", and never a function or file you decided to keep unchanged. No Guardrail may forbid something a requirement or AC needs |
| Acceptance Criteria | Each carries a unique `AC-{n}` and `(covers: R{m})`; every `[user-stated]` requirement is covered; each states an observable outcome (EARS "When …, the system shall …"), never which function or mechanism produces it; each response is something the code before the change does not already do, and no AC is only an absence ("does not show X"); the After-editing and Before-PR commands contain no `{` `}` placeholders; an AC observed on a route, endpoint, or worker carries its surface as `[ui:<route>]`, `[api:<METHOD path>]`, or `[worker:<component>]` after `(covers: …)` (write a route parameter as `:id`, never `[id]`), and a `telemetry:` AC or one with no surface of its own carries no tag |
| Turn Cap | An attempt allowance from the table below, or a different integer with a one-clause reason; preserve existing usage and cap on revision |
| File Changes | The files the work likely starts from; the worker may change others and names them in the walkthrough |

| Tier | Default turn cap |
| --- | --- |
| Micro | 5 |
| Lite | 12 |
| Full | 30 |

The turn cap feeds the paste-ready `/goal` line defined in the `autonomous-workflow` skill's `rules/goal-emission.md`.

```markdown
<!-- ✗ Wrong — a guardrail nobody can check -->
- Be careful not to break anything.

<!-- ✗ Wrong — a design guess written as a limit; the ticket never said it, and it contradicted an edge case -->
- Keep unchanged: `markSessionExpired` — the reconnect flow owns it.

<!-- ✓ Right — names the area and where the limit came from -->
- Do not modify: `src/api/public/**` — CLAUDE.md: external consumers pin this contract.
```

```text
✗ AC-2 — When a user has no pending invites, the header shows no invites badge.        (passes before the change)
✓ AC-2 — When a user has 1 pending invite, the header shows a badge reading 1; with none, no badge.
```

The two compatibility headings (`## Requirements`, `## Acceptance Criteria (Definition of Done)`) are load-bearing for `confidence(plan)` and `checks.yaml` derivation — do not rename them.
**Why:** [`references/brief-rationale.md`](references/brief-rationale.md).

## checks.yaml

```yaml
# .agent/{branch}/checks.yaml — the executable Definition of Done.
# Derived from plan.md by aw-create-plan and sealed in checks.lock.
# Executor: only `status:` may change freely; `run:`/`setup:` only with a
# check-run-amended Progress Log entry. id/requirement/ears/kind/expect are sealed.
- id: AC-1
  requirement: R1
  ears: "When the token is expired, GET /me shall return 401"
  kind: command                  # command | grep | judge
  setup: "none"                  # or a shell command that must exit 0
  run: "curl -s -o /dev/null -w '%{http_code}' localhost:3000/me -H 'Authorization: Bearer expired'"
  expect: "401"                  # exact stdout | `exit <n>` | `re:<pattern>` | `re/<flags>:<pattern>`
  status: pending                # pending | pass | fail | unsatisfiable
```

1. One entry per `AC-{n}`, same IDs as the plan, no orphans in either direction (`confidence(plan)` rule #11); an `EC-{n}` entry is allowed only for a row in the plan's `## Edge Cases` that a command can decide.
2. Pin the contract, not the implementation: `ears` and `expect` are exact; `run` is a first draft the executor may make runnable.
3. Prefer `command` and `grep`; use `judge` only where no command can decide (visual direction, copy tone). A judge check never gates alone — except a `telemetry:` one, which an executed receipt decides (rule 4).
4. An AC prefixed `telemetry:` is always `kind: judge`, with `run: "aw-verify run local"` and `expect: "confirms"`: `aw-verify`'s `telemetry-verify` receipt for that `AC-{n}` decides it, and the executor sets `status: pass` only on `confirms`.
5. No `{` `}` placeholders in `run:`.

```yaml
# ✓ Right — a telemetry criterion, decided by the run's telemetry, not by reading the code
- id: AC-4
  requirement: R2
  ears: "When checkout is submitted, the system shall emit a checkout.submit span with order.id, with ERROR status on decline"
  kind: judge
  setup: none
  run: "aw-verify run local"
  expect: "confirms"
  status: pending
```

```yaml
# ✗ Wrong — "works" is not checkable, and the braces never resolve
- id: AC-2
  run: "{run the tests}"
  expect: "works"

# ✓ Right — a runnable command and an exact expectation
- id: AC-2
  kind: command
  setup: none
  run: "pnpm vitest run src/auth --reporter=dot"
  expect: "exit 0"
  status: pending
```

## Validation

Every item must hold; fix failures before returning.

```bash
P=".agent/$(git branch --show-current)/plan.md"
grep -cE '^## (Task|Requirements|Guardrails|Acceptance Criteria|Turn Cap|File Changes)' "$P"   # must print 6
grep -cE '^- \[ \] AC-[0-9]+ \(covers: R[0-9]' "$P"                                           # ≥ 1
node "${AW_SKILL_DIR:-$HOME/.claude/skills/autonomous-workflow}/scripts/run-checks.mjs" --self-test
```

- [ ] Files are inside the worktree at `.agent/{branch}/`.
- [ ] Frontmatter has `created`, `version`, `branch`, `task`, `tier`, `complexity`, `turn_cap`, `attempts_started`, `active_attempt`, `status`, `approved`; `version` is exactly one above the previous value; existing budget state is preserved, never replaced with template defaults.
- [ ] The six Core headings are present, in order.
- [ ] Every Core section passes its row in the section-rules table.
- [ ] `checks.yaml` has one `pending` entry per `AC-{n}`, and `checks.lock` was written by `--seal` after the last edit.
- [ ] `plan.md` is at most 60 lines plus its `## Edge Cases` rows, and Extended sections appear only when the caller asked for them (`## Edge Cases`: when its trigger holds).
- [ ] Every Guardrail and Requirement cites a source; none is a design choice.

## Common failures

| Failure | Fix |
| --- | --- |
| A Guardrail or AC names a function to keep or a mechanism to use | Delete it, or restate it as the outcome the user or ticket asked for |
| `## TL;DR` / `## Verification` written as Core sections | Use `## Task` and the commands inside Acceptance Criteria — the brief replaced them |
| Empty Extended heading or `N/A` body | Omit the section |
| AC without `AC-{n}` or `covers:` | Add both — rule #9 fails on an uncovered `[user-stated]` requirement |
| `checks.yaml` edited after sealing | Re-run `--seal`; the runner fails every check whose sealed fields changed |
| Runner prints `CHECKS 0/0 FAIL: checks.lock missing` | Step 3 skipped `--seal`; re-derive and seal — the runner refuses an unsealed `checks.yaml` (exit 2) |
| Most checks are `kind: judge` | Rewrite the criteria toward EARS trigger→response so a command decides them |
| An AC the code before the change already satisfies, or one that is only an absence | Restate it as the response the change adds; for a removal, add the removal's observable effect (a request that no longer fires) |
| A perf, security, or event claim in the ticket covered only by a UI-visible AC | Add a `telemetry:` AC or a `command` check that measures the claim |
