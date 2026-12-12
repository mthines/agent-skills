---
title: Iteration 1 — stop on an already-reviewed head, or apply first
impact: HIGH
tags:
  - review-loop
  - apply-first
  - already-reviewed
  - convergence
---

# Iteration 1 — apply first when the last review still stands

Read this file at iteration 1, before sub-step A, on every run with a PR reference and `FORCE == 0`.
Why each condition is required: [`references/design-rationale.md` § Iteration 1 apply-first](../references/design-rationale.md#iteration-1-apply-first) and [§ Already-reviewed guard](../references/design-rationale.md#already-reviewed-guard).

Read the mode from exactly one `prepare-review.mjs` run in the loop's own context:

| `REVIEWER_ROUTE` | Where `context.json` comes from | After the check |
| --- | --- | --- |
| `named` | The `prepare-review.mjs` run of [the named dispatch](../SKILL.md#sub-step-a--the-named-dispatch), item 1 — run it before the check | Review skipped: run its `--cleanup`. Review runs: hand the same `context.json` to the dispatch |
| `agent0` | The prepare of [Agent0 sub-step A](./agent0-runtime.md#sub-step-a--workers-first-then-a-general-reviewer-pointed-at-the-bundle), step 1 — run it before the check | Review skipped: run its `--cleanup`. Review runs: continue at its step 2 with the same `context.json` |
| `generic` | none — the route never pre-runs prepare | The check reads no mode, so `APPLY_FIRST=0` and the run reviews first |

Run the block as **one** Bash call with the loop's values written in for `<ITERATION>`, `<NO_FEEDBACK>`, `<OWNER>`, `<REPO>`, `<PR_NUMBER>`, and `<dir>`, and read every value from its printed line, never from a variable set in another call.

```bash
# Iteration 1 only. Every failed read leaves APPLY_FIRST=0, so the iteration reviews first.
ITERATION=<ITERATION>; NO_FEEDBACK=<NO_FEEDBACK>; OWNER=<OWNER>; REPO=<REPO>; PR_NUMBER=<PR_NUMBER>
MODE=$(jq -r '.mode // empty' "<dir>/context.json" 2>/dev/null)
PRIOR_SHA=$(jq -r '.priorRun.priorSha // empty' "<dir>/context.json" 2>/dev/null)
THREADS=$(gh api graphql -f query='
  query($owner:String!,$repo:String!,$pr:Int!){
    repository(owner:$owner,name:$repo){
      pullRequest(number:$pr){
        reviewThreads(first:100){ nodes{ isResolved comments{ totalCount } } }
      }
    }
  }' -F owner="$OWNER" -F repo="$REPO" -F pr="$PR_NUMBER" \
  --jq '.data.repository.pullRequest.reviewThreads.nodes' 2>/dev/null)
OPEN=$(printf '%s' "$THREADS" | jq '[.[] | select(.isResolved==false)] | length' 2>/dev/null)
REPLIED=$(printf '%s' "$THREADS" | jq '[.[] | select(.isResolved==false and .comments.totalCount > 1)] | length' 2>/dev/null)
APPLY_FIRST=0
if [ "$ITERATION" -eq 1 ] && [ "$NO_FEEDBACK" -eq 0 ] && [ "$MODE" = "zero-delta" ] \
   && [ "${OPEN:-0}" -ge 1 ] && [ "${REPLIED:-1}" -eq 0 ]; then
  APPLY_FIRST=1
fi
echo "APPLY_FIRST=$APPLY_FIRST MODE=${MODE:-none} OPEN=${OPEN:-unread} REPLIED=${REPLIED:-unread} PRIOR_SHA=${PRIOR_SHA:-none}"
```

Never skip a review on a state you could not read: a failed prepare, a `context.json` with no `.mode`, or a failed thread query all mean "review first".

## Decide from the printed line

The first matching row wins:

| # | Printed values and flags | Do |
| --- | --- | --- |
| 1 | `MODE=zero-delta`, `OPEN=0`, `REPLIED=0`, and `MERGE == 0` | [Stop as already reviewed](#stop-as-already-reviewed) |
| 2 | `APPLY_FIRST=1` (`MODE=zero-delta`, `OPEN >= 1`, `REPLIED=0`, `NO_FEEDBACK == 0`) | [Apply first](#apply-first) |
| 3 | anything else, including any `unread` or `none` | Review first: `APPLY_FIRST = 0`, sub-step A runs |

`REPLIED >= 1` always reviews first: a reply is the one thing a zero-delta review acts on.
`--merge` never takes row 1: it applies the open findings, re-reviews the pushed head, and merges on a `PASS` or `WARN` per [`merge.md`](./merge.md).

## Apply first

1. Set `NEW_FINDINGS = true` and go straight to sub-step B; the run converges, and `--merge` merges, only after a review pass from iteration 2 on.
2. Leave `FINAL_VERDICT = "n/a"`; iteration 2's review sets it.
3. Change nothing else: B, C, D, the no-progress guard, and the cap run as in every iteration.
4. Report iteration 1 as `review skipped (prior review at <PRIOR_SHA> still stands)`; when the loop stops before iteration 2 reviews, report the final verdict as `n/a (no review this run — prior review at <PRIOR_SHA>)`.

## Stop as already reviewed

1. Run `prepare-review.mjs --cleanup <dir>/context.json`.
2. Set `STOP_REASON = "already-reviewed"`, leave `ITERATION` at `0`, and dispatch nothing: no review, no sub-steps B, C, D, no Step 2, no Step 2.5.
3. Report with Step 3's block: `Iterations: 0 of <CAP>`, `Final pr-reviewer verdict: n/a (already reviewed at <PRIOR_SHA>)`, and this last line:

```text
review-loop — skipped (head <sha7> already reviewed). Pass --force to run it again.
```

An already-reviewed stop is not convergence and not `report-only`: say plainly that nothing ran.

```text
# correct: unmoved head, two open threads nobody replied to → apply first
Iteration 1: zero-delta · 2 open · 0 replied → review skipped → B applies 2 → push
Iteration 2: pr-reviewer (incremental) → PASS, 0 new → all-threads-resolved

# correct: unmoved head, no open threads, no flag → stop
Iteration 0: zero-delta · 0 open · 0 replied → skipped (head 4fedd19 already reviewed)

# incorrect: skipping the review with no open thread — polish simplify pushes to a finished PR
Iteration 1: zero-delta · 0 open → review skipped → C applies a recipe → push

# incorrect: skipping when the author replied "won't fix" — B meets the declined thread still open
Iteration 1: zero-delta · 1 open · 1 replied → review skipped → B re-applies the declined fix

# incorrect: --merge stopping as already-reviewed — the PR never merges
Iteration 0: skipped (head 4fedd19 already reviewed)
```
