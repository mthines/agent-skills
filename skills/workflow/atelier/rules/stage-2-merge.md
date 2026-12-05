---
title: Merge — waiting for an approval check, and when a person is needed
impact: HIGH
tags: [atelier, merge, approval, human]
---

# Merge

## Waiting for approval

A repo can block the merge on a required review that something other than a person gives: an auto-approval app, a policy check.
Which one is the repo's choice, so it is configuration, not something atelier knows.
After the merge gate passes, atelier waits for the named checks to approve, up to `--max-wait` minutes, and merges only on an approval; otherwise the merge is a person's job and the run says so.

The repo names them in `.agents/aw/merge.yml` (committed, no secrets; every field optional), or a run passes `--check <regex>` (repeatable), which wins:

```yaml
version: 1
approval:
  wait_for: ["Darkplane auto-approval"]   # regexes, case-insensitive, on check-run or status names; all must pass
  max_wait_minutes: 30                    # default for --max-wait
  start_grace_minutes: 5                  # how long a named check may take to show up
manual_merge_paths: ["infra/**", "**/*.pem", ".github/workflows/"]   # globs; a PR changing any is never merged by atelier
```

`manual_merge_paths` is checked first, before any review or approval: a PR whose changed files match (`**` crosses folders, `*` and `?` stay in one; a pattern with no `/` matches at any depth; a trailing `/` is a folder) ends `APPROVAL_WAIT: manual`, even with the review decision `APPROVED`, so a person merges it.
`gh` lists at most the first 100 changed files of a PR.

No `merge.yml` and no `--check` → a required review is a person's job at once (`manual`), with no wait; nothing about the repo is assumed.
A named check that passes is not yet the review: the wait ends `approved` only when the review decision itself is `APPROVED` (a person's review counts too), because `prepare --merge` is refused until then.
Pass `--max-wait` only when the user gave it, so `approval.max_wait_minutes` applies otherwise.
`approval-wait.mjs` reads the live PR every 30 seconds; run it through the telemetry wrapper so the trace books the time as waiting:

```bash
T="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/telemetry.mjs"
W="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/approval-wait.mjs"
node "$T" wait review -- node "$W" --pr <pr-url> --head "$GATED" [--max-wait <minutes>] [--check <regex>]...
```

| Exit | Last line | Do |
| --- | --- | --- |
| 0 | `APPROVAL_WAIT: approved` | the review decision is `APPROVED`, or no review is required: run `Skill("prepare", "<pr-url> --merge --single")` right away |
| 0 | `APPROVAL_WAIT: merged` | already merged: carry on with [After the merge](./stage-3-deliver.md#after-the-merge) |
| 1 | `APPROVAL_WAIT: manual` | a named check finished without approving or did not appear, its review never landed, changes were requested, or a review is required and none is configured: Merge `hold`, reason = that line, `Needs you: review and approve <pr-url>`; never use `--admin` or `--force` |
| 3 | `APPROVAL_WAIT: pending` | a named check was still running, had not started, or its review had not landed when `--max-wait` ended: Merge `hold`, reason = that line, `Needs you: re-run /atelier <pr-url> once the approval check has finished, or review and approve it` |
| 4 | `APPROVAL_WAIT: moved` | the head changed while waiting: run the merge gate again on the new head |
| 2 | stderr | `failed`, reason = stderr |

Only an approval of the head the gate judged counts (`--head`), so a push during the wait is never mistaken for an approval.
Atelier never approves a PR itself and never asks a bot to; it only waits for the repo's own automatic approval; merging after the approval is `prepare`'s job, which enqueues on a repo with a merge queue.
`/atelier setup` does not write `merge.yml`: add it by hand when the repo has an auto-approval to wait for.

```text
✗ gate passed, reviewDecision REVIEW_REQUIRED → gh pr merge --admin                   # skips the review the repo requires
✗ approval-wait names one vendor's check in the script itself                          # another repo has a different bot, or none
✗ the named check already finished NEUTRAL → wait the full 30 minutes                 # it did not approve, and will not change
✓ gate passed → approval-wait (merge.yml names the check) → approved → prepare --merge
✓ gate passed → approval-wait (nothing named) → manual → Merge hold, "Needs you: review <pr>"
```

## When a person is needed

Atelier merges on its own, and a person is needed only where one cannot be replaced:

| Needed | Why | Where it shows |
| --- | --- | --- |
| The default branch requires an approving review and no `approval.wait_for` check gives it | atelier never approves a PR or bypasses the rule | `APPROVAL_WAIT: manual`, `MANUAL: merge` in setup |
| The PR changes a `manual_merge_paths` glob in `.agents/aw/merge.yml` | the repo marked it as never auto-merged | `APPROVAL_WAIT: manual` |
| A reviewer requested changes | a human's objection is not the agent review's to overrule | `APPROVAL_WAIT: manual` |
| Build's `review-loop` ended `flagged`, `checks-red` or `NOT REVIEWED`, or `aw` skipped a companion | the agent review did not pass | Build `hold` |
| Ready's [`review-loop`](./stage-1-ready.md#review) stopped without resolving every thread (`cap-reached`, `no-progress`) | flags remain that the loop could not fix or answer | Ready `hold`, reason `review: …` |
| The merge gate refused the contract, the proof or CI | the change is not shown to work | Ready/Merge `hold`, `failed` or `refuse` |
| A `--max-wait` ended with CI or an approval check still pending | nothing to act on yet | `hold` with the `APPROVAL_WAIT: pending` line |

Everything else proceeds without asking: a PR the gate passes, whose review converged, and whose repo requires no review merges at once.
Never hold a merge for "a final look"; a hold names one row above and prints its `Needs you:`.
`/atelier setup` reports which side of the first row a repo is on, so you know before a run.

```text
✗ gate passed, no review required, review converged → "ready to merge, shall I?"   # nothing in the table applies
✓ gate passed, no review required, review converged → prepare --merge --single → merged
```

