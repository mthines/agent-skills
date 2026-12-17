---
title: --merge — squash-merge a converged PR on a PASS or WARN approval
impact: HIGH
tags:
  - review-loop
  - merge
  - convergence
---

# `--merge`

Read this file only when `MERGE == 1`, after Step 2 and before Step 3.
This is the one step that overrides *never undraft*.
Why each gate exists: [`references/design-rationale.md` § --merge](../references/design-rationale.md#--merge).

## Post-refresh re-review — before the gates

The loop's last review judged the PR body as it was before Step 2.
Run **exactly one** more review pass, before reading the gates, only when **all** of these hold:

| Condition | Why |
| --- | --- |
| `STOP_REASON == "all-threads-resolved"` | Any other stop fails the first gate whatever the verdict says |
| `DESCRIPTION_REFRESHED == 1` | An unchanged body cannot change the verdict; Step 2 runs only when the description drifted, so this is rare |
| `FINAL_VERDICT != "PASS"` | A `PASS` needs no second look; a stale `WARN` or `FAIL` may have been fixed by the refresh, or a `WARN` turned into a `FAIL` |

1. Dispatch it exactly as sub-step A does, on the same `REVIEWER_ROUTE` with the same flags. The head has not moved, so `pr-reviewer` takes its zero-delta path and re-reads the description from the live PR.
2. Set `FINAL_VERDICT` to its verdict and record it as `MERGE_REREVIEW`.
3. It is not an iteration: it does not count against `CAP`, runs no sub-step B, C, or D, pushes nothing, and is never retried.
4. A refusal or `BLOCKED` reply → `MERGE_REREVIEW = refused`, report `not merged (post-refresh re-review refused)`. New actionable findings → `not merged (post-refresh re-review found <N> new findings)`, left for the next run.

## Gates

Merge if and **only if all** hold; any failure means do not merge, record the reason, and leave the PR review-ready:

| Gate | Merge requires | Read from |
| --- | --- | --- |
| **Clean convergence** | `STOP_REASON == "all-threads-resolved"` | the loop's exit; `no-progress`, `cap-reached`, `ci-red`, and `ci-error` never merge |
| **Zero open threads** | `unresolved_thread_count() == 0` | re-read now: merging is irreversible |
| **Approval** | `FINAL_VERDICT` is `PASS` or `WARN`, never `FAIL` | the last review pass, the post-refresh re-review when one ran |
| **CI green** | CI actually **green**, or the repo has no CI; pending is not green | a fresh `ci-ran.mjs` read of the live head, the same read [`ci.md`](./ci.md) describes (`CI: green`; `not-run` is not green), **even under `--no-ci`**; only a repo with no GitHub Actions workflow on `pull_request`, `pull_request_target`, `push`, or `merge_group` (atelier's preflight `ci` row) and an external status as its CI (`not-run … reported; only <names>`) reads a bare `gh pr checks`, as [`ci.md`](./ci.md) says; with such a workflow, `not-run` is pending and never merges |
| **Merge-gate bot** | `GATE_BOT_STATE` is not `needs-human` or `declined-no-fix` | [`merge-gate-bot.md` § Convergence and `--merge`](./merge-gate-bot.md#convergence-and---merge); always holds when unconfigured |

A `WARN` is an approval only because the first two gates already hold: no blocking finding stands, and the remaining ⚠️ (a `Description vs. code` warning, or a Gate 6 finding deferred to the report body) never becomes a thread.

```text
# correct: WARN with a non-blocking gate warning, every thread resolved
Final verdict WARN, all-threads-resolved, 0 open threads, CI green → merged (squash)

# incorrect: refusing a converged WARN, or merging on a FAIL
Final verdict WARN, all-threads-resolved, 0 open threads, CI green → not merged (verdict WARN)
```

When every gate passes:

```bash
# Undraft first if the PR is a draft — the scoped override of "never undraft".
if [ "$(gh pr view "$PR_NUMBER" --repo "$RESOLVED_REPO" --json isDraft -q .isDraft)" = "true" ]; then
  gh pr ready "$PR_NUMBER" --repo "$RESOLVED_REPO"
fi
gh pr merge "$PR_NUMBER" --repo "$RESOLVED_REPO" --squash
```

If `gh pr merge` fails, never retry with `--admin` or force anything: record `merge failed (<verbatim gh error>)` and stop; a human completes the merge.
