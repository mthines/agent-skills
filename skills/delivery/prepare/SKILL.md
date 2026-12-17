---
name: prepare
description: >
  Gets a PR, and every PR stacked above it, green without new work: resolves
  merge conflicts, fixes failing CI, and applies unresolved review comments, in
  that order, then confirms CI; --merge squash-merges bottom to top once every
  gate passes. Triggers on "get this PR green", "prepare this PR",
  "make the stack mergeable", "fix and merge", "/prepare".
disable-model-invocation: false
argument-hint: '[<pr-url>|#<n>] [--merge] [--single] [--no-threads]'
license: MIT
metadata:
  author: mthines
  version: '1.1.0'
  workflow_type: orchestrator
  tags: [pr, stack, ci, conflicts, review-threads, merge, orchestrator, delivery]
---

# Prepare

Gets one PR, and every open PR stacked above it, to green: no conflicts, passing CI, no unresolved review threads.
It delegates each fix to an existing skill and starts no new work.

## Arguments

Parse `$ARGUMENTS`: the first non-flag token is the PR, everything else is a flag.

| Argument | Default | Effect |
| --- | --- | --- |
| `<pr-url\|#n>` | the current branch's PR (`gh pr view --json url -q .url`) | The bottom PR of the job. |
| `--merge` | off | After the fixes, squash-merge bottom to top behind explicit gates. Read and follow [`rules/merge.md`](./rules/merge.md). |
| `--single` | off | Only this PR; skip the stack walk. |
| `--no-threads` | off | Skip Step 2 row 3: the caller runs `review-loop` next, which applies and resolves the threads itself (atelier Ready passes it). |

## Step 0: Resolve scope

1. Set `PRS` to the given PR.
2. Unless `--single`, walk up: for each PR in `PRS`, run `gh pr list --base <its head branch> --state open --json number,url,headRefName`, and append the results.
   When a PR has more than one child, order by depth, then PR number.
3. `PRS` is now ordered bottom to top, which is also merge order.

## Step 1: Check state

For each PR in `PRS`:

```bash
gh pr view <n> --json mergeable,mergeStateStatus,statusCheckRollup,reviewDecision,headRefName,baseRefName
node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/prepare}/scripts/threads.mjs" --pr <pr-url>
```

`threads.mjs` prints `THREADS: clear|open|pending — <reason>` last, naming each unresolved thread (outdated ones count); exit 0 only for `clear`.

A PR needs work when `mergeable` is `CONFLICTING`, any check is failing, or any review thread is unresolved.

A check still running is not green: `gh pr checks <n> --watch` first, then decide.
Then classify the head's CI with the bundled helper; its last line is the answer, its exit code 0 only for `green`:

```bash
node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/prepare}/scripts/ci-ran.mjs" --pr <pr-url>   # CI: green|pending|red|not-run — <reason>
```

CI ran when at least one required check completed without being skipped, or, when the head reports no required check, at least one GitHub Actions check run did.
External commit statuses and other apps' checks (Vercel, security scanners) never prove CI ran on their own, unless the repo marks one required.
A repo can scope an external check to the paths it builds (`.agents/aw/atelier.yml`, `stages.ready.ci.scoped_checks`, see atelier's `atelier.example.yml`): a PR that touches none of them is not blocked by that check, and one that does needs it to have passed.
A required check and a GitHub Actions run are never scoped out, and when the changed files cannot be read at the head, or the PR changes `.agents/aw/`, the scoped check must have passed too: a passing commit status of its name, or with the rule's `type: check_run` a passing non-Actions check run, since a context of the other kind from the same app (Vercel Preview Comments) is not the deployment.
The repo's policy describes its own repo: for a PR in any other repo, or when the checkout's origin cannot be read, every scoped check applies.
`ci-ran.mjs` lists what it set aside under `scoped_out` and in the reason.
`CI: not-run` (a repo that skips CI on drafts) → report `CI not run (<its reason>)`, never green, and do not merge it.

```text
✗ draft PR, 16 checks SKIPPED, 2 Vercel statuses SUCCESS, none failing → Already green
✓ #41 CI not run (CI not run at b56dfb5: every required check skipped (4))
```

If no PR needs work and every PR ran CI, print `Already green` (without `--merge`) and stop.
Under `--merge`, skip Step 2 and go to the merge step.

## Step 2: Fix, bottom to top

Work one PR at a time, bottom first, and finish it before moving up.
`gh pr checkout <n>` before touching any PR other than the one already checked out.
Skip every step that does not apply:

| Order | Condition | Run |
| --- | --- | --- |
| 1 | Merge conflicts | Start the update, then `Skill("resolve-conflicts")` (below) |
| 2 | Failing CI | `Skill("ci-auto-fix", "<pr-url>")` |
| 3 | Unresolved review threads, without `--no-threads` | `Skill("implement-suggestion", "<pr-url> --resolve-all")` |

`resolve-conflicts` only resolves a merge or rebase that is already in progress, and previews against `origin/main` otherwise.
So for row 1, start the update against the PR's own base first, so a stacked PR is compared with its real base:

```bash
git fetch origin <baseRefName>
git rebase origin/<baseRefName>   # stops on conflicts; resolve-conflicts takes it from there
```

Once the rebase finishes, `git push --force-with-lease`.

If a `Skill()` call is refused, apply that skill's contract inline rather than skipping the step.
Row 2's fast-lane `ci` read (before the first edit) and `ci-fix` write (after the green run on the pushed head) belong to `ci-auto-fix`; when you apply its contract inline, run both of them too.
A push to a lower PR can create conflicts or red CI above it, so after every push re-run Step 1 for the PRs above.
Do not stop after the first PR, even when it was already green.

Rebases use `--force-with-lease`, never `--force`.
If a rebase conflict is not one you can resolve with confidence, stop and ask; do not resolve unfamiliar conflicts to make the stack green.

## Step 3: Confirm

Watch CI on each PR's new head: `gh pr checks <n> --watch`.
A PR that is not passing after the fixes is reported as blocked, with the reason.

## Step 4: Report

One line per PR:

```text
#1 already green · #2 fixed CI · #3 resolved conflicts · #4 CI not run (every required check skipped)
```

Say `Already green` only when every PR in scope is, and never for a PR whose CI did not run.

## Hard rules

- **Never** start new work, refactor, or re-review.
- **Never** weaken a check to get CI green.
- **Never** merge without `--merge`.
- **Never** merge a PR that sits above one that is still open.
