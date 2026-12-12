---
title: Local mode — converge a branch with no PR
impact: HIGH
tags:
  - review-loop
  - local
  - findings-bus
---

# Local mode

Read when `review-loop` runs without a PR reference.
The loop is the same — **review → apply → simplify once → re-review** — but every finding lives in [`.agent/{branch}/findings.jsonl`](./findings-bus.md) instead of a GitHub review thread, the reviewer is the [`branch-reviewer`](../../../../agents/branch-reviewer.md) agent, and the run makes **zero GitHub calls**: no `gh`, no `mcp__github__*`, in this loop or the agents it dispatches.
The dispatch rules in [`SKILL.md` § Dispatch mechanics](../SKILL.md#dispatch-mechanics--read-before-invoking) apply unchanged: a capability check, top level only, never a review or an apply in this context.

## Contents

- [Flags](#flags)
- [Dispatch on a host with no agent types](#dispatch-on-a-host-with-no-agent-types)
- [Procedure](#procedure)
- [Hard rules](#hard-rules)

## Flags

| Flag | Effect |
| --- | --- |
| `--base <ref>` | Base of the comparison. Default: upstream → `origin/HEAD` → `main`; the loop announces which rung answered. |
| `--head <ref>` | Head of the comparison. Default: **the working tree**, so uncommitted work is reviewed. |
| `--cap N` | Iteration cap. Default 5. |
| `--no-simplify` | Skip sub-step C. |
| `--no-checks` | Skip sub-step D. Convergence then means findings-clean only, and the report says so. |
| `--report` | Report-only: `CAP=1`, skips B, C, and D, applies nothing. |
| `--include-untracked` | Treat untracked, non-ignored files as added. |

## Dispatch on a host with no agent types

`branch-reviewer` is an **agent**; `Skill("branch-reviewer", …)` errors with `Unknown skill`.
A dispatch tool with no agent-type parameter (Amp's) still dispatches: resolve `$AGENT_SUPPORT` as [`general-host.md`](./general-host.md) does, then send one general sub-agent per pass at the agent file:

```text
<dispatch>(description: "branch-reviewer pass", prompt: |
  export CLAUDE_AGENT_FILE=<AGENT_SUPPORT>/branch-reviewer.md
  Read that file and follow it exactly, from Step 0, as the branch-reviewer agent, with: --base $BASE --out $BUS <flags>
  Re-run the export line at the start of every later Bash call.
  End with the verdict line (PASS | WARN | FAIL) and the count of new findings.)
```

No dispatch tool at all is a skip, never an in-context review:

```markdown
- [TIMESTAMP] review-loop (local) — skipped (sub-agent dispatch unavailable; branch-reviewer requires it)
```

## Procedure

### Step 0 — resolve the range

```bash
BRANCH=$(git rev-parse --abbrev-ref HEAD)
BASE=${BASE_FLAG:-$(git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null \
      || git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null \
      || echo main)}
BUS=".agent/${BRANCH}/findings.jsonl"
mkdir -p "$(dirname "$BUS")"
```

An empty range (`git diff --quiet "$BASE"`) aborts with `review-loop (local): no changes against <base>.`; an empty range is never a pass.
Do **not** create the bus file yet: its absence tells iteration 1 that nothing was found before.

### Step 1 — the loop

```text
ITERATION = 0
SIMPLIFY_DONE = 0
CHECKS  = "unread"
STOP_REASON = "cap-reached"    # only correct if the WHILE CONDITION ends the loop

while ITERATION < CAP:
    ITERATION += 1

    # A — review the FULL range every iteration, never only "since the last pass": that is what
    #     validates the previous iteration's fixes. The fingerprint-keyed bus stops re-reports.
    <dispatch>(subagent_type="branch-reviewer", prompt="--base $BASE --out $BUS <flags>")
    NEW = findings raised this pass that are not already in the bus

    if REPORT_ONLY:
        STOP_REASON = "report-only"; break

    if NEW == 0 and open_findings(BUS) == 0 and checks_are_green():
        STOP_REASON = "converged"; break

    open_before = open_findings(BUS)
    HEAD_BEFORE = git rev-parse HEAD

    # B + C — one apply worker (apply-worker.md, local prompt); the polish step only while
    #     SIMPLIFY_DONE == 0 and not --no-simplify.
    report = <dispatch>(subagent_type="<general-purpose type>", prompt=<local apply-worker prompt>)
    # No APPLY-WORKER v1 line, a refusal, or BLOCKED: STOP_REASON = "apply-refused"; break.
    SIMPLIFY_DONE = 1

    # D — the local green gate
    if not NO_CHECKS:
        CHECKS = run_fast_checks()        # green | red | none
        if CHECKS == "red":
            fix the regression this loop just introduced, then re-run once
            if still red: STOP_REASON = "checks-red"; break

    if the cross-checked applied and declined counts are 0
       and open_findings(BUS) >= open_before:
        STOP_REASON = "no-progress"; break
```

### Sub-step B — apply

The [apply worker](./apply-worker.md) follows these steps; the bus is on disk, so it needs only its path.
The judgment already happened in the reviewer's isolated context, and its verdict, score, and severity are [reviewer-immutable](./findings-bus.md#the-record).

Work highest severity first. Per finding:

1. Read the finding's `path:line` and its `evidence[]` **in the code**, not from the record.
2. Apply the smallest change that addresses the claim; never widen it.
3. Commit it alone, so a bad fix reverts without taking a good one with it.
4. Append the new state — `applied`, `declined` with a `note`, or `flagged` — per [`findings-bus.md` § The lifecycle](./findings-bus.md#the-lifecycle) and its [no-green-wash valve](./findings-bus.md#the-no-green-wash-valve).

### Sub-step D — the local green gate

Run the repo's own fast checks, discovered in this order, first hit wins:

1. A `check` / `verify` / `precommit` script in `package.json`, `Makefile`, `justfile`, or `Taskfile`.
2. The lint + typecheck + test targets the repo documents in `CLAUDE.md` / `AGENTS.md` / `README.md`.
3. Nothing found ⇒ `CHECKS = "none"`, which counts as green for convergence and is reported as `none`, never `green`.

Run them unscoped at least once before the loop exits: a scoped pass cannot see a consumer the edit broke elsewhere.
A red check here is a regression this loop wrote, since nothing was pushed: fix it, or revert the commit that caused it; there is no `ci-auto-fix` handoff, and every [`ci-auto-fix` anti-pattern](../../../delivery/ci-auto-fix/rules/anti-patterns.md) holds.

### Step 2 — report

```text
review-loop (local) on <branch> (<base>..<head>)

Iterations: <N> of <CAP>
Stop reason: <converged | no-progress (flags remain) | cap-reached | checks-red
              | apply-refused (apply worker returned no report)
              | report-only (--report) | skipped (sub-agent dispatch unavailable)>
Review: branch-reviewer, tier <deep|standard|quick>, intent <checked vs plan.md | not run>

Per-iteration:
  1: <F found>, <A applied>, <D declined>, <S simplify recipes | simplify done>, <O still open>
  2: ...

Findings: <A> applied · <D> declined · <G> flagged · <K> deferred
Flagged (needs you):
  - <path:line> — <title> — <why the loop could not resolve it>

Checks at exit: <green | red (<failing>) | none found | skipped (--no-checks)>
Bus: .agent/<branch>/findings.jsonl
Head: <sha>
```

Report the `STOP_REASON` the loop set, and surface every `flagged` finding prominently: they are why a human is still needed.

## Hard rules

- **Zero GitHub calls.** A run that reaches for `gh` has left local mode.
- **An empty diff is not a pass.** Report *no changes* and exit.
- **Never rewrite the bus or edit a reviewer-written field.** Append; the last record for an `fp` is its state ([`findings-bus.md`](./findings-bus.md#append-only-and-why)).
- **Hand off at the PR boundary.** Once a PR exists, run PR mode with the PR reference.
