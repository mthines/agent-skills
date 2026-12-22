---
title: Merge — the gate, the approval wait, and the go before a merge
impact: HIGH
tags: [atelier, merge, approval, human]
---

# Merge

Load this file when `--next` returns `merge`: gate the live head, wait for the repo's approval, and let `prepare` merge.

## Decide

```bash
node "$A/atelier.mjs" gate --pr <pr-url> > gate.json; echo $? > gate.exit; cat gate.json   # GATED = the head it judged
```

On a human reply to a scoped risk question, first follow [Approval and resume](./flag-policy.md#approval-and-resume), then rerun the gate.
Send a remaining `MERGE_GATE: refuse …` line to `atelier.mjs next --failure-line "<line>"` first ([loops.md](./loops.md)); "the line" is the row's printed line.

| Outcome | Record | Next |
| --- | --- | --- |
| gate exit 0 | — | [wait for approval](#waiting-for-approval) on `GATED` |
| `refused_by: ci`, CI `pending` | — | [wait for CI](./ready.md#waiting-for-ci), then the gate once more |
| `refused_by: ci`, flag-off containment unproven | Merge `hold`, reason = the line | `Needs you:` the `atelier/flag-off/<flag>` check, or (outward) an approval of this revision |
| other `refused_by: ci`, or a CI wait still `pending` | **Ready** `hold` (`not-run`, `pending`, or `red` as a [`ci-red` hold](./ready.md#red-ci-is-a-snapshot)), reason = the line | `--next` runs Ready |
| `refused_by: rollback`, the line says the plan is untested, stale, or for an older plan, or its `Tested:` line ran another command | **Ready** `failed`, reason = the line | Ready's [rollback test](./ready.md#rollback) runs it again |
| any other `refused_by: rollback` line: no `rollback:v1` region, no rollback test configured, an invalid plan, an edited plan, or a malformed `Tested:` line (`the Tested: line does not read …`) | Merge `hold --kind needs-decision`, reason = the line | the how-to under `Needs you:`: configure `stages.merge.rollback.test`, fix the plan and run `rollback.mjs --publish` again, or re-run the test; Ready's [rollback test](./ready.md#rollback) holds the same way on its exit 2 (no test, an edited or invalid plan, or a test killed by a signal) |
| `refused_by: threads` or `proof` | **Ready** `failed`, reason = the line | Ready's `prepare` or [proof](./ready.md#proof) step |
| `refused_by: state` | Ready `proceed` on the live head (`--ci-file ci.json --threads-file threads.json`) | the gate once more |
| `refused_by: contract`, `door.merge: human-required` | Merge `hold` (kind `policy`), reason = the line | ask for scoped [risk acceptance](./flag-policy.md#approval-and-resume) in this conversation |
| other `refused_by: contract` | Merge `refuse`, reason = the line | the gate's how-to under `Needs you:`; never edit the PR body |
| `APPROVAL_WAIT: approved`, then `merge.before` `CHECKS: pass` | — | `Skill("prepare", "<pr-url> --merge --single")`, requiring head `GATED` |
| `APPROVAL_WAIT: ask` | Merge `ask`, reason = the line | `Needs you: /atelier <pr-url> --merge` ([the go](#the-go-before-a-merge)) |
| `APPROVAL_WAIT: manual` or `pending` | Merge `hold`, reason = the line | `Needs you:` from the [exit table](#waiting-for-approval) |
| `APPROVAL_WAIT: moved` | — | the gate once more on the new head, then wait again; a second `moved` → Merge `hold` |
| `prepare` blocked | Merge `hold --kind needs-decision`, reason = its line | stop |
| GitHub queued the PR | Merge `hold --kind waiting-pipeline` | [Watch the queue](./state.md#reconcile-a-wake); never submit the merge again on a wake. |
| PR state `MERGED` | Merge `proceed`, reason `merged <squash sha>` plus the gate's `warning:` line | [After the merge](./deliver.md#after-the-merge), then Deliver |

After the merge, when `gh pr view <pr-url> --json headRefOid -q .headRefOid` differs from `GATED`, gate the merged PR; a refusal goes into the reason and under `Needs you:` as `merged unchecked head <sha>: <MERGE_GATE line> — add the contract or revert`.
Never merge on gate exit 1 or 2, and never use `--admin` or `--force`.

## Waiting for approval

The repo names the checks that give its required review in `.agents/aw/atelier.yml`; `--check <regex>` (repeatable) wins:

```yaml
version: 1
autonomy: auto                     # ask: stop before every merge for a person's go
stages:
  merge:
    approval:
      wait_for: ["Darkplane auto-approval"]   # case-insensitive regexes on check-run or status names; all must pass
      max_wait_minutes: 30                    # default 5
      start_grace_minutes: 5                  # how long a named check may take to appear
human: []                          # repo-checks.md § Human rules
```

- Schema: [`merge.schema.json`](../merge.schema.json).
- Legacy `.agents/aw/merge.yml` (`approval:`, `autonomy:`) applies when `atelier.yml` lacks them; its `manual_merge_paths:` is always checked first and a match ends `manual`.
- No `wait_for` and no `--check`: a required review is `manual` at once.
- `approved` needs the review decision `APPROVED` on `--head`; a passing check alone is not it.
- Pass `--max-wait` only when the user gave it; a `--gate-file` for another head exits 2.

```bash
node "$A/telemetry.mjs" wait review -- node "$A/approval-wait.mjs" --pr <pr-url> --head "$GATED" --gate-file gate.json [--max-wait <minutes>] [--check <regex>]... [--stop-before merge] [--merge]
```

| Exit | Last line | Do |
| --- | --- | --- |
| 0 | `APPROVAL_WAIT: approved` | run the `merge.before` [repo checks](#repo-checks-before-the-merge), then `prepare --merge --single` |
| 5 | `APPROVAL_WAIT: ask` | Merge `ask`; never merge ([The go before a merge](#the-go-before-a-merge)) |
| 0 | `APPROVAL_WAIT: merged` | [After the merge](./deliver.md#after-the-merge) |
| 1 | `APPROVAL_WAIT: manual` | Merge `hold`, [watch](./state.md#reconcile-a-wake) `review` for a person, `Needs you: review and approve <pr-url>` (`need: verify`: `test it and record state.mjs --human-verified --by "<name>" --head <sha>` instead of watching reviews) |
| 3 | `APPROVAL_WAIT: pending` | Merge `hold`; [watch](./state.md#reconcile-a-wake) `ci` for the approval check. Without a subscription, `Needs you: re-run /atelier <pr-url> once the approval check has finished, or review and approve it`. |
| 4 | `APPROVAL_WAIT: moved` | the gate again on the new head |
| 2 | stderr | `failed`, reason = stderr |

Never approve a PR yourself or ask a bot to.

## Repo checks before the merge

After `APPROVAL_WAIT: approved`, run `node "$A/atelier.mjs" config --run --at merge.before --pr <pr-url> --gate-file gate.json` and act on its `CHECKS:` line ([repo-checks.md](./repo-checks.md#what-the-result-does)); only `pass` reaches `prepare --merge`.

## The go before a merge

`autonomy: ask`, a `need: approve` [human rule](./repo-checks.md#human-rules), or `--stop-before merge` makes `approval-wait.mjs` end `ask` (exit 5).
Record Merge `ask` and stop; it is not a hold and never escalates.
The go is the user's `/atelier <pr-url> --merge`: Merge reruns from the gate and passes `--merge` to the wait; a needed review stays `manual`.
A standing "do not merge unless asked" instruction (the user's words or `AGENTS.md`) is `--stop-before merge` on every run it covers.

```text
✗ AGENTS.md says "do not merge unless asked" → Merge hold "withheld per instruction"
✓ same instruction → approval-wait --stop-before merge → ask → Merge ask, Needs you: /atelier <pr-url> --merge
✗ APPROVAL_WAIT: ask → "the user said ship it earlier" → prepare --merge
```

## When a person is needed

Stop a merge only on a row of [Decide](#decide) or a failed `on_fail: human` repo check (cleared by `--accept-skip <check name>`); a hold carries its [kind](./state.md#hold-kinds) and `Needs you:` line.
The same hold twice on one head makes `--next` print `escalated`.

```text
✗ gate passed, no review required → "ready to merge, shall I?"
✓ gate passed, no review required → prepare --merge --single → merged
```
