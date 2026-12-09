---
title: 'Full tier — short brief, work here against checks, local review'
impact: HIGH
tags:
  - aw
  - full-tier
  - dispatch
---

# Full tier

Read when the tier is Full. This file and `corrections.md` (autonomous-workflow `rules/`) are the whole Full procedure: do not load the `autonomous-workflow` skill or the executor template on top of them.
You write a short brief, then do the work yourself in this session, iterating against the sealed checks until they pass; a context that did not write the code reviews it before the PR.
The brief says what done looks like and what must not change — never how to build it.
**Why:** [`../references/dispatcher-rationale.md`](../references/dispatcher-rationale.md#full-tier-short-brief-work-in-session-review-after).

## Contents

- [Step 1 — Brief (minutes)](#step-1--brief-minutes)
- [Step 2 — Work here until the checks pass](#step-2--work-here-until-the-checks-pass)
- [Step 3 — Local review](#step-3--local-review)
- [Step 4 — Verify, walkthrough, PR, evidence](#step-4--verify-walkthrough-pr-evidence)
- [Shared machines](#shared-machines)
- [When sub-agent dispatch is unavailable](#when-sub-agent-dispatch-is-unavailable)

## Step 1 — Brief (minutes)

1. **Worktree.** Create it with the repo's worktree tool (`gw checkout <branch>` when `gw` exists, else `git worktree add`); never work on the default branch.
2. **Phase 0, interview, inside the worktree.** Run `Skill("interview")` unless `--no-interview` was passed; it reads the code, asks only `blocking` questions, writes `.agent/{branch}/brief.md`, and stays silent when the request or an existing spec already answers them. A `blocked` verdict halts, even under `--no-confirm`. Without the skill, or with `--no-interview`, restate the request in 3–5 lines and ask only a `blocking` question. `--no-confirm` proceeds without waiting.
3. **Read `corrections.md` (autonomous-workflow `rules/`)** in full — C1 shapes the brief; the rest shape the work.
4. **Read only what the brief needs:** the ticket, the repo's `CLAUDE.md`, and enough code to name the test commands and the likely starting files — at most 10 tool calls, no sub-agents, no design.
5. **Write the brief and checks:** `Skill("aw-create-plan")`. Requirements come from `brief.md` when step 2 wrote one (its restatement, `Out of scope (non-goals)` as Guardrails, `Success criteria` as acceptance criteria, `Constraints`), else from the user and the ticket; Guardrails come from the user, the ticket, and the repo's docs — never from a design you guessed.
   When the request, ticket, or File Changes give an edge case a concrete trigger (a write endpoint, a queue consumer, a case the ticket names), `aw-create-plan` writes it as an `EC-n` row in `## Edge Cases` and seals a command-decidable one as an `EC-n` check (its `rules/extended-sections.md` § Edge Cases).
   When the task adds or changes a span, metric, log, or web event, add one acceptance criterion prefixed `telemetry:` that names the signal and the attributes that prove the behaviour — `AC-4 telemetry: checkout.submit span with order.id; ERROR status on decline`. `aw-create-plan` seals it as a `kind: judge` check, which Step 4 grades.
6. **Validate deterministically:**

   ```bash
   D=".agent/$(git branch --show-current)"
   grep -cE '^## (Task|Requirements|Guardrails|Acceptance Criteria|Turn Cap|File Changes)' "$D/plan.md"   # 6
   grep -cE '^- \[ \] AC-[0-9]+' "$D/plan.md"; grep -c '^- id: AC-' "$D/checks.yaml"                    # equal
   test -f "$D/checks.lock" && echo sealed
   wc -l < "$D/plan.md"                                                                                   # ≤ 60, plus the ## Edge Cases section
   ```

   Every `[user-stated]` requirement is covered by an AC, no `run:` holds an unfilled placeholder, and no Guardrail forbids something a requirement or AC needs.
7. **Print the brief and the goal line,** then start working:

   ```text
   /goal run-checks prints "CHECKS <M>/<M> PASS", the Before-PR command prints "exit=0", the review findings are printed as fixed, rejected, or flagged, no review line printed after the last fix reads "review incomplete", and the draft PR URL is printed — or stop after <turn_cap> turns or when a line starting "BLOCKED:" is printed.
   ```

   `<M>` is the number of checks. A user constraint that forbids the PR replaces the PR clause with `a line starting "PR: none —" is printed`. Follow it with: `Paste this line to let the session drive itself to done hands-off; the run continues normally if you do not.`

```text
✗ Wrong — a 160-line plan with guessed edge cases, an approach, and "Keep markSessionExpired unchanged":
  a guessed design turned into a hard limit, and the worker followed it into a defect
✓ Right — Task, stated Requirements, sourced Guardrails, outcome ACs with sealed checks, Turn Cap,
  starting files, and only the EC rows the request or files trigger; then start working
```

## Step 2 — Work here until the checks pass

Read `implementation-feedback.md` (autonomous-workflow `rules/`) before editing and apply its slice loop throughout this step.
Iterate: change, run the brief's After-editing command, exercise the runnable slice before dependent work, run the checks, fix, repeat.
Before the first edit, and for each new piece of behaviour, follow `smallest-change.md` (autonomous-workflow `rules/`): list every place the change must reach, then stop at the first rung of the ladder that holds.

```bash
AW_SKILL_DIR="${AW_SKILL_DIR:-$HOME/.claude/skills/autonomous-workflow}"
D=".agent/$(git branch --show-current)"
node "$AW_SKILL_DIR/scripts/run-checks.mjs" "$D/checks.yaml" > "$D/checks.run.log" 2>&1; tail -1 "$D/checks.run.log"
```

1. `CHECKS p/M FAIL: <ids>` → fix the implementation for those IDs and re-run. `CHECKS M/M PASS (<sha>)` → run the Before-PR command (C4); this step ends when both pass on the same head — not on your judgment.
2. `id`, `requirement`, `ears`, `kind`, `expect`, and `checks.lock` are immutable; amend `run`/`setup` only to make a draft runnable, and log `check-run-amended` in the Progress Log. Never green a check by editing it or the test to match wrong behaviour.
3. Design decisions are yours, and the codebase's existing mechanisms win over the brief (C6). When the code shows the brief was wrong, fix it with `Skill("aw-create-plan")` (re-seals) and log why; a changed or dropped AC needs the user — print `BLOCKED: <the AC and the evidence>`.
4. Commit per coherent slice with the repo's commit format. When a pre-commit hook fails only on a failure already present on the base commit, show that it is present there, then commit with `--no-verify` and record it under `Degraded:`.
5. Sub-agents only when they save this context more than they cost: at most 3, run in the foreground, never polled with `sleep`.
6. Stuck: 5 attempts on the same failing area → re-trace the path end to end, write the finding to the Progress Log, try once more, then print `BLOCKED: <evidence>`.
7. **Run every gate in the foreground** — the checks, the Before-PR command, tests, and the reviewer — with a Bash timeout up to 600000 ms; split a suite that needs longer. Never end a turn while work you started in the background is unfinished: a headless or `/goal` run ends with the turn, and the result is lost. Send long output to a log and print its tail.

## Step 3 — Local review

After Step 2 ends, converge the diff with `review-loop` in local mode — from this session, in the foreground:

```text
Skill("review-loop", "--base <base sha> --cap 2")
```

It dispatches `branch-reviewer` (a context that did not write the code), applies or declines each finding in `.agent/<branch>/findings.jsonl`, runs `polish simplify`, and re-reviews; it makes zero GitHub calls.

1. A finding about correctness, data loss, concurrency, or security is fixed unless the code refutes it; a declined finding carries its evidence in the bus.
2. After the loop returns, re-run the checks and the Before-PR command.
3. `flagged` or `cap-reached` with open findings → print each as `flagged` in the evidence block and list it under `Needs you:`; never run a third iteration.
4. The loop returns `skipped (sub-agent dispatch unavailable)` → `review: not run (<reason>)` under `Degraded:`; never review your own diff and call it independent.
5. A review that prints `review incomplete: …` is not a converged review: re-run it once on the same head; a second one is `BLOCKED: review incomplete twice — <the line>` (the workflow's `rules/goal-emission.md`, *Build the goal line*).

A follow-up on an open PR runs this step again before pushing; only with `--pr-review` is the reviewer `Skill("review-loop", "<pr-url> --critical --no-ci --no-preview-run")` instead.

## Step 4 — Verify, walkthrough, PR, evidence

1. **Verify (C5).** Every diff is verified. Route with the repo's path rules, passing `--ui-diff` from `ui-verify`'s `is-ui-diff.mjs`:

   ```bash
   node "${AW_VERIFY_DIR:-$HOME/.claude/skills/aw-verify}/scripts/verify-env.mjs" --base origin/<base> --tier full --ui-diff <yes|no>   # last line: VERIFY_RUN: …
   ```

   With no `verify:` block it prints what this step did before path rules: `local` on a UI diff with `.agents/aw/environments.yml`, `checks` otherwise.
   When the diff touches UI files, write `specs.md` against the built UI first, whatever the route.
   - `VERIFY_RUN: checks before-pr`, or before the PR on `… after-pr` → `Skill("aw-verify", "run checks --no-push --no-comment")` (aw-verify's `rules/checks-mode.md`): each AC's sealed command before on the base and after on the branch, rendered into `.agent/<branch>/verify/`; continue only after `--check --local .agent/<branch>/verify` prints `local report complete`. On a diff with no UI file, skip to Step 4.2.
   - `… after-pr` → once Step 4.3 opens the PR, Lite's after-PR run (`autonomous-workflow` SKILL.md § Lite verify): `run preview <pr-url>`, or `run local <pr-url>` for `local after-pr`, gated on its report.
   - `VERIFY_RUN: local before-pr` → `Skill("aw-verify", "run local --no-push --no-comment --foreign-stack abort")`, whether or not the diff has a UI file: a backend-only change is checked through the local UI and API against the local backend. It starts the stack without touching another checkout's ([Shared machines](#shared-machines)), runs the specs through `ui-verify` and each window through `telemetry-verify`, fixes what it finds as separate commits, and writes `.agent/<branch>/verify/report.md`.
   - Continue only after `node "$AW_VERIFY_DIR/scripts/verify-comment.mjs" --check --local .agent/<branch>/verify [--ui]` prints `local report complete` (`AW_VERIFY_DIR` is the directory `aw-verify` loaded from; pass `--ui` on a UI diff so `specs.md` is checked too).
     Any line the gate prints re-enters `aw-verify` (mark the criteria, re-render `report.md`, or tag the AC), never Step 4.2.
   - Copy every `Degraded: flag <key> not restored …` line `aw-verify` printed into this run's `Degraded:` verbatim, and its restore command into `Needs you:`; a flag left set on a `shared: true` service changes the user's other checkouts.
   - For each `telemetry:` judge check, read its `AC-<n>` line in the TELEMETRY blocks in `.agent/<branch>/verify/telemetry.md`: `confirms` → set its `status: pass` in `checks.yaml`; anything else → leave it and log the line. Re-run run-checks.
   - A `telemetry:` check that is `contradicts`, or a failed `ui:` criterion, re-enters Step 2 under the same turn cap; then run Step 4.1 again.
   - `VERIFY_RUN: checks before-pr` on a UI diff → checks mode as above for the criteria a command proves, also passing `--ui-diff yes --reason "<run_why>"` (`run_why` is `verify-env.mjs`'s own reason), so the report names why browser verification did not run instead of the untrue "No UI file in the diff", and caps at `⚠️` even when every check passes. Each `ui:` AC no test reaches is recorded `unsatisfiable` (`create-pr` Step 6.4 authors the `ui-verify` spec block, so `--check --ui` still passes); when `.agents/aw/environments.yml` is missing (`run_why` names it), `verify run: not configured` under `Degraded:` and `run /aw-verify setup` under `Needs you:`; a `specs.md` is `written, not run`, and `telemetry:` checks stay unpassed.
2. **Quality pass, then walkthrough.** Run the report-only quality pass in `quality-pass.md` (autonomous-workflow `rules/`): `fit --inventory` on the diff, and a fresh-context `ux` audit when Step 4.1 ran `aw-verify` on a UI diff; it writes `.agent/<branch>/quality-notes.md` and `quality-findings.jsonl` and never re-enters Step 2.
   Then `Skill("aw-create-walkthrough")` — one page of what changed, what you assumed, and the quality notes.
3. **PR:** `Skill("create-pr", "--no-pre-review --no-post-review")` unless a user constraint forbids the push — Step 3 already reviewed the diff, and `--pr-review` drops `--no-post-review` ([`aw` § Review](../SKILL.md#review)). No PR → `Verified: not run (no PR)`, `criteria: n/a (no PR)`; Step 3 already covered the local diff.
   Once you hold the PR URL, do these in order, and run (a) before you dispatch anything or wait on anything:
   - **(a) Publish the criteria and their proof** (`autonomous-workflow`'s `rules/phase-6-pr-creation.md § Publish the criteria`): checks mode → one `verify-comment.mjs --checks .agent/<branch>/verify/runs.json --from-plan` call writes both regions; a browser run → the `--from-plan` intent call, then `Skill("aw-verify", "report <pr-url>")`, which attaches the screenshots and upserts the report. **Why first:** the next sub-step ends with a background wait, and a run that resumes from a notification has ended before reaching a step queued behind it.
   - **(b) Gate:** `verify-comment.mjs --pr <pr-url> --check [--ui]` until it prints `report complete`. A line it prints re-enters (a): re-publish, or re-run `aw-verify`; never edit the regions by hand. Still failing after one retry → `Needs you: proof — <first problem>`, and the run is not verified.
   - **(c) Dispatch `feature-pr-verifier` once** with the plan, walkthrough, head and base SHAs, and the Before-PR command, and watch CI (`ci-auto-fix` on failure, cap 2).
   - When the verifier's hand-back arrives, go to Step 4.4 and 4.5; the hand-back is not the end of the run.
4. **Lessons:** the exit write in [`lessons.md`](lessons.md), unless a user constraint forbids LoreKit writes.
5. **Evidence,** verbatim, then the terminal contract:

   ```text
   AW EVIDENCE
   <the run-checks sentinel line> | verify: <Before-PR command> exit=<code>
   review: <N> findings — <F> fixed, <R> rejected, <G> flagged | not run (<reason>)
   PR: <draft PR URL | none — <the user constraint>>
   criteria: <report complete <url> | incomplete (<first problem>) | n/a (no PR)>
   Changed files (git diff --name-only <base>...HEAD):
   <one path per line>
   verify run: .agent/<branch>/verify/report.md — browser <green|red|not run (<reason>)>, telemetry <confirms|contradicts|ambiguous|null|not run (<reason>)> · preview: /ui-verify run <pr-url>
   ```

   Omit the `verify run:` line when Step 4.1 took `VERIFY_RUN: checks` on a diff with no UI file and the brief has no `telemetry:` criterion.

## Shared machines

A local stack, daemon, or dev server bound to another checkout belongs to someone else's work.
Never stop, kill, restart, or rebind it, and never run a repo skill or command that does — even when the prompt says a stack is "available".
Use a target that is already serving this worktree, or one you start on free ports without touching the other; otherwise the `verify run:` line is `not run (stack bound to <checkout>)`.

## When sub-agent dispatch is unavailable

Steps 1, 2, and 4 run unchanged.
The review and the PR verifier become `review: not run (sub-agent dispatch unavailable)` and `Verified: not run (sub-agent dispatch unavailable)` — grading your own work in your own window is the self-grading they exist to remove.
The same holds when a harness depth limit withholds the dispatch tool.
Dispatch `aw-executor` as a sub-agent only when the user asks for a background worker or several briefs in parallel; it follows `templates/aw-executor.agent.md`.
