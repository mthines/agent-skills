---
title: Sub-step D — read CI and delegate a red check to ci-auto-fix
impact: HIGH
tags:
  - review-loop
  - ci
  - convergence
---

# Sub-step D — CI

Read this file when `NO_CI == 0`, before the first sub-step D of the run.
This file owns CI classification for `review-loop` and for `implement-suggestion --watch`, which reads it to decide only whether to stop.
Under `--no-ci` it does not apply and `ci_is_settled()` is always true.
Why it is shaped this way: [`references/design-rationale.md` § Sub-step D](../references/design-rationale.md#sub-step-d--ci).

After the iteration's push, read the check state **once** — a stateless query at the current remote head, never a watch.
Classify it with `prepare`'s `ci-ran.mjs`, the one definition of "CI ran" that Atelier's Ready stage and merge gate also use, so a check the repo scopes to other paths (`.agents/aw/atelier.yml` `stages.ready.ci.scoped_checks`, for example a Vercel preview on a server-only PR) never turns this loop red:

```bash
SHA=$(gh pr view "$PR_NUMBER" --repo "$RESOLVED_REPO" --json headRefOid -q .headRefOid)
node "${PREPARE_DIR:-$HOME/.claude/skills/prepare}/scripts/ci-ran.mjs" --pr "https://github.com/$RESOLVED_REPO/pull/$PR_NUMBER" --head "$SHA"; echo "exit $?"
```

Its last line is `CI: green|pending|red|not-run — <reason>`; exit 2 with a message on stderr is a tooling failure.
When the script is not installed, or the table below sends you to it (a repo with no Actions workflow on `pull_request`, `pull_request_target`, `push`, or `merge_group`), read a bare `gh pr checks "$PR_NUMBER" --repo "$RESOLVED_REPO"` and classify its output as the table says; the fallback ignores scoped checks, so a scoped-out check can read red.
A bare `gh pr checks` exits non-zero while merely pending, printing to stdout, so non-zero with empty stderr means "registered and running", not an error.

| Check state | `CI_STATE` | This loop does |
| --- | --- | --- |
| `CI: green`, or all terminal and passing | `green` | Nothing. Convergence may proceed |
| `CI: pending`, or any still pending | `pending` | Nothing this iteration — never wait. A continuing loop re-reads it next iteration; a loop that exits here can converge on `pending` |
| `CI: red`, or any check failing | `red` | Dispatch `ci-auto-fix` as a subagent (its output is loud and belongs out of this context), unless `CI_HANDOFFS` is already 2 |
| `CI: not-run` with `reported; only <names>` in its reason, and the repo has no GitHub Actions workflow on `pull_request`, `pull_request_target`, `push`, or `merge_group` (`ls .github/workflows` shows none that triggers on any of them, the events of `CI_EVENTS` in atelier's `preflight.mjs`; or the atelier preflight `ci` row says none) | per the bare `gh pr checks` read | `ci-ran.mjs` has no required check or Actions run to judge, because this repo's CI is an external status. Classify the bare `gh pr checks` output (`green`, `pending`, `red`), as before |
| `CI: not-run` with `reported; only <names>` in its reason, and the repo has such a workflow | `pending` | Its Actions runs have not registered yet, or were never created: that reason string is also what the script prints before they register, so a lone passing external status is not green. Report the reason, and never merge on it ([`merge.md`](./merge.md)) |
| any other `CI: not-run` except `no checks reported` | `pending` | A required or scoped check did not run or was skipped: nothing to fix here, and never merge on it ([`merge.md`](./merge.md)). Report the reason. A scoped check names what it needs (`no passing <name> commit status\|check run`) |
| Query errored (exit 127, ci-ran exit 2, or stderr naming auth / network / rate limit / not-logged-in) | `error` | **Tooling failure, not "no CI".** Report and escalate. Never route to `ci-auto-fix` |
| Nothing reported (`CI: not-run — … no checks reported`), query succeeded, and this iteration just pushed | — | Not registered yet. Run the shared [registration poll](../../../delivery/create-pr/rules/registration-poll.md#the-poll) and re-classify from its outcome; `no-ci` means this repo genuinely has no CI, and counts as `green` for convergence |

The convergence predicate over this state:

```text
ci_is_settled():
    NO_CI == 1                      → true    # caller owns CI
    CI_STATE == "unread"            → read check state now, then re-evaluate
    CI_STATE == "green"             → true
    CI_STATE == "pending", 1st time → re-read at head once, then re-evaluate
    CI_STATE == "pending", re-read  → true    # not red, and this loop never waits for CI
    CI_STATE == red                 → false
    CI_STATE == error               → abort, do not converge
```

Exactly **one** `pending` re-read, and only at that predicate.
A `ci-auto-fix` handoff resets `CI_STATE` to `"unread"`, so the next `ci_is_settled()` re-reads at head; the cap check reads the same way, so the loop never reports a CI state it has not read at the current head.

**Cap: 2 `ci-auto-fix` handoffs per `review-loop` run** (`CI_HANDOFFS`).
Never wrap a handoff in another loop. At the cap with CI still red, stop and surface the failing checks — never extend it, and never converge a red PR.

**This loop never fixes CI itself.** It classifies and delegates.
Every refusal in [`ci-auto-fix`'s anti-patterns](../../../delivery/ci-auto-fix/rules/anti-patterns.md) holds transitively: no `--no-verify`, no `continue-on-error`, no skipped suites, no weakened assertions to reach green.
