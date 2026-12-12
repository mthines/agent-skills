---
title: Handoff — the apply worker template
impact: HIGH
tags:
  - handoff
  - apply
  - commit
  - resolve
---

# Handoff

Phase 6 applies each PR's pack with the template below.
With one PR, this context follows its *What to do* steps itself, with `<worktree>`, `<pack>`, and `<head-sha-from-pack>` from Phase 5.
With two or more PRs, each worker sub-agent gets the template filled in as its whole prompt.
Either way, return the rows its *Output you return* block names, so Phase 7 reads both paths alike.

## Worker prompt template

```text
Apply reviewer suggestions to an existing pull request.

## Context
- PR: <owner>/<repo>#<n> (<branch>), <pr-url>
- Worktree: <absolute-path>
- Pack: <absolute-path>/.agent/<branch>/suggestion-pack.md — the only input. Its `apply` entries are already judged and ordered.

## What to do
1. cd <worktree>. Verify `git status --porcelain` is empty and HEAD == <head-sha-from-pack>; record HEAD_BEFORE=<head-sha-from-pack>.
   If either check fails, STOP and report: never auto-stash or auto-rebase.

2. For each `apply` entry, in pack order — ONE COMMIT PER COMMENT, never batched:
   a. Apply that entry's proposed edit. Touch only the files the entry lists. If the entry was widened by a
      contract sweep, re-run its grep on the edited tree before committing (rules/contract-sweep.md, step 5).
   b. git add those files only, then commit (no --no-verify, no Co-Authored-By):

      address review comment: <one-line summary of this comment's fix>

      Addresses @<author>'s comment: <comment-url>

      Refs: <pr-url>

   c. Record the commit SHA and the entry's `threadId`.
   Never amend a commit: step 6 posts these SHAs to the threads.

3. Full check, once, over the whole repository: the lint + typecheck + unit-test command the repo wires up as its
   pre-push bar. It is the only check; a scoped check cannot see a consumer an edit broke in a file no entry listed.
   - Green → step 4.
   - Red, with a clear mechanical fix (formatter or lint autofix) → apply it as ONE fixup commit that names the
     comment it belongs to, and run the full check again.
   - Red otherwise → bisect: `git bisect start HEAD <HEAD_BEFORE> && git bisect run <the check command>; git bisect reset`
     names the first bad commit and so the comment that caused it. STOP: push nothing, resolve nothing, leave the
     commits LOCAL-ONLY, and report the check, an output excerpt, and the culprit comment.
     Never weaken a test, loosen a type, or narrow the check to get past it.
   - No such command wired up → skip, and say so in the report; never imply the batch was checked.

4. Re-proof, only when the pack frontmatter has `intent: present` (the PR body holds an `<!-- intent:v1 -->` region):
   I="$(dirname "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/implement-suggestion}")/intent/scripts/intent.mjs"   # Agent0: $AGENT_SKILLS_ROOT/skills/intent/scripts/intent.mjs
   node "$I" --affected --since <HEAD_BEFORE> --pr <pr-url>            # last line: AFFECTED: <ids|all|none> — <reason>
   - `AFFECTED: none` → step 5.
   - `AFFECTED: <ids>` → node "$I" --run --only <ids> --head "$(git rev-parse HEAD)" --pr <pr-url>
   - `AFFECTED: all`  → node "$I" --run --head "$(git rev-parse HEAD)" --pr <pr-url>
   Read the `RUN:` line. Exit 0 (including `RUN: nothing to run`) → step 5; an affected criterion with no test
   command is the verifier's, so name it in the report. Exit 1 (`failing: AC-<n>`) → STOP exactly as a red full
   check: push nothing, resolve nothing, report the failing ids and the comment whose files they own.
   Exit 2 → STOP and report its stderr; it is not a verdict. No intent.mjs on disk → report
   `re-proof: not run (intent.mjs not found)` and go on. Never pass --write: the worker never edits the PR body.

5. git push (no --force, no --force-with-lease), once, after every commit, so every fix reaches the remote before
   any thread is resolved. Rejected because the branch moved → STOP before resolving anything; never auto-rebase.

6. Resolve, in commit order, each `apply` entry whose commit landed and whose `threadId` is non-null:
   a. Reply to the thread's top-level comment:
      gh api --method POST "repos/<owner>/<repo>/pulls/<n>/comments/<comment-id>/replies" -f body="Addressed in <commit-sha>. ✅"
   b. Resolve it:
      gh api graphql -f query='mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { isResolved } } }' -f threadId="<threadId>"
   A null `threadId` (an `issues` comment, a `review` summary, or a `report-*` entry) has no thread: report it as
   `no-thread`; the fix commit citing it is the trail, and pr-reviewer's next pass drops a body-only finding that is gone.
   A reply or resolve call that errors (permission, already resolved) is recorded as `not-resolved: <verbatim error>`
   and the next thread continues; never unwind a landed commit because a resolve failed.

7. Only when the pack frontmatter has `resolve-all: true`: for each `## Reply-only` entry, post its reply with the
   step 6a call, then resolve it with 6b — except a `flag` entry, which gets the reply and stays open.
   No code change, no commit, no push in this step; failures are recorded as in step 6.

## Rules
- Never open a new PR; never push with --force, --force-with-lease, or --no-verify.
- Never delete or weaken a test or a type; never modify a file outside the pack's apply list.
- Never edit the <!-- intent:v1 --> region of the PR body.
- Never push a partial batch: a STOP in step 1, 3, or 4 pushes nothing and resolves nothing.
- Never resolve a `surface` or `skip` thread, or a thread whose fix did not land.

## Output you return
- One row per `apply` entry: comment ID / @author → commit SHA (or "not committed: <reason>") → thread status
  (resolved / no-thread / not-resolved: <reason>).
- Full check: passed / failed-with-excerpt and culprit comment / skipped (no command wired up).
- Re-proof: the RUN: line / none affected / no region / not run (<reason>) / blocked: <failing ids>.
- Push: success / not pushed (<the STOP>) / rejected — verbatim error.
- Reply-only entries (resolve-all): answered and resolved / flagged and left open, per entry.
```

There is no retry budget: a failed apply surfaces in Phase 7, and the user re-runs scoped to the comment URL.
