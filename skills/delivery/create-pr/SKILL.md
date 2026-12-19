---
name: create-pr
description: >
  Writes a short narrative PR description (≤ 25 lines, hard ceiling 40), pushes and opens a draft PR
  first so CI starts, runs review-loop on it while CI runs until every thread is resolved, and hands
  red CI to ci-auto-fix; the PR stays a draft (unless --merge). Flags: --split
  (2–4 dependency-ordered draft PRs), --quick, --no-review, --no-simplify, --no-quality,
  --no-post-review, --no-media, --merge (squash-merge on a clean review-loop convergence); invoke with /create-pr.
disable-model-invocation: false
argument-hint: '[--split] [--quick] [--no-post-review] [--no-review] [--no-simplify] [--no-quality] [--attach <file>] [--no-media] [--merge] [--existing <pr-url>]'
license: MIT
metadata:
  author: mthines
  version: '4.0.0'
  workflow_type: command
---

# Create Pull Request

Write a short, narrative PR description that tells reviewers *why* the change exists and *what* to expect in the diff, push and open it as a draft right away so CI starts, review it in parallel with CI, and watch CI on the final head.

Order, never reversed:

1. Push the branch and open the draft PR (Step 6): CI starts.
2. Review the draft while CI runs and push fixes as follow-up commits (Step 6.5).
3. Watch CI on the latest head (Steps 7–8).
4. A person, or Atelier's Ready, marks the PR ready for review; `create-pr` leaves it a draft, except that `--merge` undrafts through `review-loop`'s merge gates.

Never mark the PR ready before Step 6.5 has returned and its fixes are pushed. **Why:** a reviewer that skips drafts and runs once per PR, such as Darkplane in `dash0hq/dash0`, starts at the undraft and would spend its one review on unreviewed code ([rationale](./references/design-rationale.md#why-the-review-runs-while-ci-runs-and-the-pr-stays-a-draft)).

```text
✗ gh pr create --draft; gh pr ready; review-loop    # the once-per-PR reviewer reads unreviewed code
✓ gh pr create --draft; review-loop (CI running); fixes pushed; CI watched at the last head; ready is someone else's step
```

## Contents

- [Modes](#modes)
- [Step 0: Resolve your GitHub access path](#step-0-resolve-your-github-access-path)
- [Steps 1–5: Write the title and body](#steps-15-write-the-title-and-body-shared-contract)
- [Step 6: Push and Create Draft PR](#step-6-push-and-create-draft-pr)
- [Step 6.2: Attach media](#step-62-attach-screenshots-and-recordings-delegated-to-attach-media)
- [Step 6.5: Post-draft quality loop](#step-65-post-draft-quality-loop-delegated-to-review-loop)
- [Step 7: Wait for CI](#step-7-wait-for-ci-to-settle) · [Step 8: Red CI](#step-8-hand-red-ci-to-ci-auto-fix) · [Step 10: Report](#step-10-report)
- [Existing PR](#existing-pr---existing) · [Split Mode](#split-mode---split) · [Anti-patterns](#anti-patterns-to-avoid)

## Modes

Parse `$ARGUMENTS`. `--split` selects an alternate workflow; the other flags scale down the default full review + simplify loop (Step 6.5) and compose with both workflows.

| Mode / Flag | Trigger | Behaviour |
| --- | --- | --- |
| `default` | No flag | One PR for the whole branch; Step 6.5 runs `Skill("review-loop", "<pr-url> --no-ci")`. |
| `split` | `--split`, `-s`, or first positional token `split` | 2–4 dependency-ordered draft PRs (hard cap 5), executed only after user approval. See [Split Mode](#split-mode---split). |
| `no-review` | `--no-review` | Step 6.5 runs only `polish simplify` once. |
| `no-simplify` | `--no-simplify` | Step 6.5 runs only `pr-reviewer` (one-shot, no apply). |
| `quick` | `--quick` | Step 6.5 runs only `Skill("polish", "quick")`. |
| `no-quality` | `--no-quality` anywhere | Skip Step 6.5 entirely. Wins over every other quality flag. |
| `no-post-review` | `--no-post-review` anywhere | Skip Step 6.5 only; the PR gets no posted review. `aw` passes it because its own local review already ran. |
| `merge` | `--merge` | Step 6.5 runs `Skill("review-loop", "<pr-url> --no-ci --merge")`, so a clean convergence squash-merges. Needs the default review loop (row 4); see [Step 6.5](#step-65-post-draft-quality-loop-delegated-to-review-loop). |
| `existing` | `--existing <pr-url>` | Repair a PR opened without this skill: see [Existing PR](#existing-pr---existing). |
| `attach` / `no-media` | `--attach <file>` (repeatable) / `--no-media` | `--attach` adds a local file to Step 6.2 ahead of the branch's captures; `--no-media` skips Step 6.2. |

`rules/legacy-flags.md` — read when `$ARGUMENTS` carries `--review`, `--simplify`, `--pre-review`, `--no-pre-review`, `--no-ui-verify`, `--no-feedback`, or `--no-preview-spec`.

## Step 0: Resolve your GitHub access path

Before any GitHub step, resolve which path you have — `gh` CLI, `mcp__github__*` tools, or neither — per **[`agents/shared/rules/github-access.md`](../../../agents/shared/rules/github-access.md)**. Resolve once, state the path you took, and use it for the whole run.

`gh` is absent in Claude Code cloud sessions; the commands below are the `gh`-path form, so on the MCP path use that file's verb mapping. With **neither** path, say so precisely, do the `git` work you can, and hand the rest back — never report a step you could not perform as blocked-by-something-else.

## Steps 1–5: Write the title and body (shared contract)

Read and follow **[`rules/description-contract.md`](./rules/description-contract.md)** before writing any body, every run; a body written without reading it is a skipped step (gather information → understand the narrative → choose output format → write the title → length self-check); `review-loop` uses the same contract.
If its Step 5 length self-check says the PR is too big, offer `/create-pr --split` instead of expanding the body.
If you can't infer the *why* / *what* from the diff, ask the user — never pad with guesses.
Worked examples: [`rules/description-examples.md`](./rules/description-examples.md).

## Step 6: Push and Create Draft PR

Open the PR as a **draft**, straight after the push and before any review, so CI starts now and `pr-reviewer` can post inline comments during Step 6.5.
A repo whose CI skips drafts starts none here; Step 7b reports that instead of calling it green.

```bash
git push                    # tracking already configured by gw add

gh pr create --draft \
  --title "<imperative title>" \
  --body "$(cat <<'EOF'
<your narrative description>
EOF
)"
```

Capture the PR URL/number from the output.

## Step 6.2: Attach screenshots and recordings (delegated to `attach-media`)

Skip on `--no-media`. Otherwise `rules/attach-media-step.md` — read now: it selects up to 6 images and 2 videos (`--attach` files, then this branch's captures newer than the merge base) and delegates to `Skill("attach-media", "<pr-url> <file>#<alt> ... --to body")`.
Record its first report line for Step 10. Never write a media placeholder.

## Step 6.3: Publish the acceptance criteria (delegated to `aw-verify intent`)

Run on every PR that has sealed criteria, so the body always shows the rendered `📋 Acceptance criteria` rows (`verify:section=intent`) and never the raw `<!-- intent:v1 -->` text; a PR counts when `.agent/{branch}/intent.md` exists or the body holds an `<!-- intent:v1 -->` region. Never skip it on `--no-media`, `--no-quality`, or `--existing`.

1. Make the region valid and sealed: `intent.mjs --check --body-file <the PR body or .agent/{branch}/intent.md>` must print `INTENT: ok` with a seal; when it does not, fix the rows (every `test` row needs its command, a profile's `Covers` line) and `--seal --after-build` (the change is already built), never hand-edit a sealed row.
2. Record the tests' evidence once: `intent.mjs --run --write --pr <pr-url> --head <sha>`, which runs each `test` command and writes the `intent-report:v1` rows the criteria rows show. Skip it when the body already holds a passing `intent-report:v1` for the head, and when the user said not to run tests, say `criteria published without test evidence` in Step 10 instead.
3. Publish: `Skill("aw-verify", "intent <pr-url>")`, which writes the collapsed criteria rows with `verify-comment.mjs --section intent`. Never publish with `intent.mjs --publish` alone: it writes only the bare region, which renders as unformatted text.
4. Normalize the layout, last: `node "${AW_VERIFY_DIR:-$HOME/.claude/skills/aw-verify}/scripts/verify-comment.mjs" --pr <pr-url> --normalize`. The script owns the page layout (narrative, then the verify report with the sealed regions in one closed fold inside its Details block); never place or fold regions by hand, and never copy its markup into a body. It prints `NORMALIZE: ok` or `NORMALIZE: done`.
5. A merged PR prints `the PR is merged, so its criteria are frozen`: keep it as is and record `criteria: frozen (merged)`.

Record the outcome for Step 10 (`Criteria: <published (n) | published without test evidence | frozen (merged) | none (no sealed criteria)>`).
The browser proof (`✅ Verified — …`, screenshots, recordings) is a separate `aw-verify run`; this step never fakes it.

## Step 6.5: Post-draft quality loop (delegated to `review-loop`)

Runs while the draft's CI runs; every fix is a follow-up commit pushed to the PR branch, never an amend of a pushed commit.

Skip entirely on `--no-quality`, `--no-post-review`, or a non-code-only diff (docs, generated artefacts, lockfiles, asset binaries).
Otherwise evaluate in this precedence order (first match wins):

| # | Flags present | Invoke | What runs |
| - | --- | --- | --- |
| 1 | `--quick`, or both `--no-review` **and** `--no-simplify` | `Skill("polish", "quick")` | Light mechanical pass (comments, docstrings, `else` after `return`, naming). |
| 2 | `--no-review` | `Skill("polish", "simplify")` | Mechanical cleanups (comments, dead code, nesting, constants) applied once, each behind a test check. |
| 3 | `--no-simplify` | `Task(subagent_type="pr-reviewer", prompt="<pr-url>")` | `pr-reviewer` **agent** (Task tool, not `Skill()`) one-shot — findings surfaced, not applied. |
| 4 | **none of the above (default)** | `Skill("review-loop", "<pr-url> --no-ci")` | `pr-reviewer` → `implement-suggestion`, with one `polish simplify`, up to 5 iterations, until every thread is resolved (fix or reply); refreshes the PR description when a fix made it drift. |

Pass `--critical` through to `review-loop` / `pr-reviewer` if the user passed it.
**`--merge` (row 4 only):** invoke `Skill("review-loop", "<pr-url> --no-ci --merge")`; `review-loop` owns the merge gates (its `--merge` rule): `PASS` or `WARN`, zero open threads, green CI, squash only.
Rows 1–3, `--no-quality`, `--no-post-review`, and `--split` never run `review-loop`, so `--merge` cannot fire there: do not merge, and record `not merged (--merge needs the default review loop)` for Step 10.

```text
# correct: /create-pr --merge  → Skill("review-loop", "<pr-url> --no-ci --merge")
# wrong:   /create-pr --merge --quick → gh pr merge (no review ran, so nothing approved it)
```

**Always pass `--no-ci` to `review-loop` here** — Steps 7–8 own CI for this invocation and cover every commit the loop pushes, so they watch the head the loop ended on, never the head Step 6 pushed.

**Rows 3 and 4 both need sub-agent dispatch.** Before taking either row, confirm that **some** available tool dispatches a sub-agent — a capability check, never a tool-name check (`Task` in Claude Code, `Agent` in the Agent SDK, `task` in OpenCode-based hosts such as Dash0 Agent0). If none does, do not attempt the dispatch and do not fall through to row 2 — record `NOT REVIEWED (sub-agent dispatch unavailable)` for Step 10.

After the loop returns:

- Converged → continue to Step 7. The loop refreshes the PR description itself when it drifted; do not re-edit the body.
- Cap hit with threads still open → surface them to the user before Step 7.
- **Loop returned a skip** → the PR has **not been reviewed**. Continue, carrying `NOT REVIEWED` into Step 10 verbatim; never describe the PR as converged, clean, or review-ready.

Never delete or weaken a test or change public API / exported types as a mechanical fix. One `review-loop` invocation per PR creation.
There is no background external-bot watch; a later reviewer is picked up by the next `review-loop` run or by `/implement-suggestion <pr> --watch` run on purpose.

## Step 7: Wait for CI to Settle

Block on CI so the user doesn't come back to a red PR. Two harness facts govern this step:

1. **Issue each watch call with the Bash tool's `timeout` parameter explicitly set to `600000`.** The default is 120 000 ms; without it the call is killed at 2 minutes with no exit code, whatever the inner `timeout`.
2. **`gh pr checks` exits non-zero (8) while checks are merely pending.** Classify on the exit code plus a literal stderr match, never on "was there output".

### Step 7a: wait for checks to register

Run the shared poll — **[`rules/registration-poll.md`](./rules/registration-poll.md)** — and map its outcomes:

| Poll outcome | Step 7 does |
| ------------ | ----------- |
| `registered` | Go to Step 7b |
| `tooling-failure` | Report the failure and escalate. Do **not** conclude anything about CI, and do **not** go to Step 8 |
| `no-ci` (after 3 polls, no runs awaiting approval) | This repo does not run CI on PRs — jump to Step 10 |

### Step 7b: watch to completion

```bash
# Issue this Bash call with the tool parameter timeout: 600000.
# 540 < 600 so `timeout` fires first and yields a real exit 124.
timeout 540 gh pr checks <pr-number> --watch
```

| Exit | Next |
| ---- | ---- |
| 0 | Checks are terminal. Run `node "${PREPARE_DIR:-$HOME/.claude/skills/prepare}/scripts/ci-ran.mjs" --pr <pr-url> --head "$(gh pr view <pr-number> --json headRefOid -q .headRefOid)"`: `CI: green` → Step 10; `CI: not-run` → CI skipped the draft, so report `CI: not run on the draft — <its reason>` and never green, then Step 10 |
| 124 | Timed out with checks still running — watch again, up to **4 attempts total** (≈ 36 min). After the fourth, run `gh pr checks <pr-number>` once, report the still-pending checks, and escalate — never watch again |
| 127, or stderr matching `command not found` / `could not resolve` / `authentication` / `rate limit` | **Tooling failure, not a CI failure** (`timeout` is absent on stock macOS — use `gtimeout`). Report it; do **not** fan out CI-log triage against a run that never failed |
| Any other non-zero | A check genuinely failed — go to Step 8 |

Print `ci-watch attempt N/4` (or `registration poll N/3`) as you make each attempt and carry the lines into Step 10. Increment before comparing. Both caps are local to this invocation; there is no shared counter across skills or sub-agents.

## Step 8: Hand red CI to `ci-auto-fix`

A check genuinely failed. Invoke once:

```text
Skill("ci-auto-fix", "<pr-url>")   → fixed | still-failing | escalated, with its report
```

`ci-auto-fix` owns the whole failure path (grouping, log reading, flake rerun, fix, local verify, push, re-verify); add no triage fan-out or `/confidence` pass of your own around it.

**Cap: 2 invocations per `create-pr` run.** Invoke a second time only when the first returned `fixed` and a *different* check went red on the pushed revision; never re-invoke on a check the first gave up on. Print `ci-auto-fix invocation N/2` as you make each one.

**Never do these to make CI green:**

- Disable, skip, or set `continue-on-error` on a failing check
- Delete or weaken tests, lint rules, or type checks
- Push with `--no-verify` or otherwise skip hooks
- Mark the PR ready-for-review while checks are red, or before Step 6.5 returned

## Step 10: Report

Short summary: final check status, one line per auto-fix, and anything left for the user (only if Step 8 escalated or hit the cap).

```
PR: <pr-url>
Title: <imperative title>

Criteria (Step 6.3): <published (n) | published without test evidence | frozen (merged) | none (no sealed criteria)>

Media (Step 6.2): <the attach-media summary line | none (no captures or --attach files) | none (merge base unresolved) | skipped (--no-media) | skipped (verify report owns media) | skipped (attach-media not available)>

Review loop (review-loop / pr-reviewer):
  Iterations: <N> of <cap>
  Stop reason: <all-threads-resolved | no-progress (flags remain) | cap-reached | skipped (--no-quality) | skipped (--no-post-review) | NOT REVIEWED (sub-agent dispatch unavailable)>
  Open threads at exit: <count>
  Description refreshed: <yes | unchanged | skipped>
  Final verdict: <PASS | FAIL>
  Merge: <review-loop's `Merge:` line | not requested (no --merge) | not merged (--merge needs the default review loop)>

CI:
  Watch attempts: <the `ci-watch attempt N/4` lines you printed, or "none needed">
  Final status: <green | not run on the draft (<reason>) | which checks red>
  Auto-fixed: <one line per fix, or "none">
  ci-auto-fix: <the `ci-auto-fix invocation N/2` lines you printed, or "not needed">

Head commit: <sha — the head CI was last verified on>
```

**The `Review loop` stop reason is mandatory on every run**, including every skip: a named skip says the review exists and why it did not run.
Why the slot exists: [`references/design-rationale.md`](./references/design-rationale.md).

## Existing PR (`--existing`)

Run with `--existing <pr-url>` when the PR is already open and its body was not written by this skill; atelier's companions check runs it on a hand-opened PR.
Run Step 0, Steps 1–5, Step 6.2, and Step 6.3 on that PR, then report; never open a PR, run Step 6.5, or watch CI, because atelier's Ready owns review and CI.
Read the current body first and write a new narrative to the contract above the first `<!-- name -->` marker.
Carry every script-owned region forward verbatim, markers included: `<!-- intent:v1 -->` … `<!-- /intent -->`, `<!-- intent-report:v1 -->` … `<!-- /intent-report -->`, `<!-- verify:report -->` … `<!-- /verify:report -->`, and `<!-- attach-media:v1 -->` … `<!-- /attach-media:v1 -->`; dropping the proof region makes the merge gate refuse.
Apply it with `gh pr edit <n> --title "<title>" --body-file <file>`.

```text
✗ /create-pr --existing <pr-url> → gh pr create                 # a second PR for one branch
✓ /create-pr --existing <pr-url> → gh pr edit, regions kept, media attached, report
```

## Split Mode (`--split`)

`rules/split-mode.md` — read when `--split` is set, before Step 1. It defines how split mode changes Steps 1–5 and adds a local review, then Steps S1–S8 (analyse, group, detect dependencies, propose and **wait for approval**, execute, watch CI bottom-up, rollback, report) and the split-mode hard rules.

## Anti-patterns to Avoid

- **Listing every file changed.** Describe ideas, not paths.
- **Restating the title in the summary.**
- **Padded checklists.** Only checkboxes from a real template, checked only when they apply.
- **Strings of unrelated features** ("adds X, Y, Z and also…") — suggest splitting.
- **Narrating the process** ("First I tried X…"). Reviewers want the result.
- **Vague verbs** ("improved", "enhanced", "updated"). Say what changed and why it's better.
- **Media placeholders.** Never `TODO: add screenshots`, an empty `<!-- screenshots -->`, or a local `.agent/` path in the body.
- **Co-Authored-By lines.** Never include `Co-Authored-By: Claude` or any AI co-author attribution.
- Prefer linking (`Closes #123`) over re-explaining context already in the issue.
