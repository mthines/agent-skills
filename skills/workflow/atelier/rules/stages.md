---
title: Stages — dispatch, the record after every decision, and hook points
impact: HIGH
tags: [atelier, stages, build, ready, merge, deliver, state]
---

# Stages

Load this file once `--next` names a stage: run that stage, then the ones after it, in order.
During Build the builder owns its own feedback loop; run Ready's proof and the quality pass once, not after every edit.

## Dispatch

| Stage | Delegation | Decide |
| --- | --- | --- |
| **build** | the configured builder with the [build suffix](./build-suffix.md), then the [after-Build checklist](./build.md#after-build-returns) | [`build.md#decide`](./build.md#decide) |
| **ready** | [orb preview](./orb-preview.md#when-it-runs) when opted in; the [draft review](./ready.md#draft-review) on a draft, which overlaps the draft's CI; then, unless `--keep-draft`, `gh pr ready <pr-url>` and [wait for the fresh CI](./ready.md#after-undrafting) at the head the review ended on; `Skill("prepare", "<pr-url> --single --no-threads")`; the [review](./ready.md#review), [CI evidence](./ready.md#ci-evidence), [repo checks](./ready.md#repo-checks), and [proof](./ready.md#proof) | [`ready.md#decide`](./ready.md#decide) |
| **merge** | `node "$A/atelier.mjs" gate --pr <pr-url> > gate.json; echo $? > gate.exit` on the live head (`GATED`), then [wait for approval](./merge.md#waiting-for-approval), then `Skill("prepare", "<pr-url> --merge --single")` with the gated SHA | [`merge.md#decide`](./merge.md#decide) |
| **deliver** | [after the merge](./deliver.md#after-the-merge), unless `--no-deliver` | [`deliver.md#decide`](./deliver.md#decide) |

## Record every decision

A stage is not finished until its decision is recorded, before the next stage's first action, never batched at the end.
After every stage decision, in this order:

1. Record it ([`state.md`](./state.md)):

   ```bash
   node "$A/atelier.mjs" state --record --stage <s> --decision <d> --head <sha> --reason "<r>" --pr <pr-url> --body-file state.md > next.md \
     && node "$A/atelier.mjs" state --upsert --pr <pr-url> --body-file next.md && mv next.md state.md
   ```

   | Stage or decision | Also pass |
   | --- | --- |
   | a `hold` with a free-text reason | `--kind <kind>` ([`state.md` § Hold kinds](./state.md#hold-kinds)); a script's own line decides it |
   | Build | `--memory "lessons_used=<n>"` ([`telemetry.md` § What you add](./telemetry.md#what-you-add)) |
   | a repeated Build early-gate refusal | `--gate-file gate.json` from the last repair check on this head |
   | Ready `proceed` | `--ci-file ci.json --threads-file threads.json`; without green CI and clear threads at `--head`, `state` exits 2 |

2. On a `proceed` with a ticket: `Skill("ticket", "move <TICKET> <stage>")`; on Build also `Skill("ticket", "link <TICKET> <pr-url>")`.
   A tracker failure is one `Degraded:` line, never a stage outcome.

A run that picks up an existing PR records the Build `skipped` baseline first ([Step 0](./step0.md) item 5).
A stage the run did but did not record is written afterwards with `--record … --backfill`, carrying only checkable facts (head, `ci.json`, `threads.json`, merge commit), and named under `Degraded:` (`state recorded after the fact: <stages>`).
The merge gate never accepts a backfilled Ready, so a backfill is only for a merge that already happened.

```text
✗ gh pr ready; prepare; merge-gate; prepare --merge        # the PR never shows the run; the gate refuses at the merge
✓ record Build skipped → Ready → record Ready proceed --ci-file ci.json --threads-file threads.json → gate → merge → record Merge proceed
```

## A failing gate line

Pass every failing gate line (`PROOF: fail`, `CI: red`, a `review: Stop reason:` line, a `MERGE_GATE: refuse` line) verbatim to `atelier.mjs next --failure-line "<the line>" --out next.md` (the full call is in loops.md) before applying the stage's Decide ([`loops.md`](./loops.md#ask-the-driver)).
`NEXT: loop …` → record the decision and run the stage it names now; `NEEDS_YOU:` or `HOLD:` → record the hold and end the run.
A decision of `refuse`, `hold`, `failed`, or `ask` ends the run with the terminal contract.
`--next` printing `escalated` ends it too, with nothing recorded ([`state.md` § Hold kinds](./state.md#hold-kinds)).

## Every stage

- Never merge after a gate exit 1 or 2, and never edit the PR body to make the gate pass: the contract is the author's ([`merge-gate.md`](./merge-gate.md)).
- The gate judges one head, `GATED`. After the merge, when `gh pr view <pr-url> --json headRefOid -q .headRefOid` differs from it, run the gate on the merged PR; a refusal goes into the merge reason and under `Needs you:` (`merged unchecked head <sha>: <MERGE_GATE line> — add the contract or revert`).
- A Ready `proceed` never stands in for CI: the gate reads CI again at the head before the merge.
- `--single` keeps atelier to its one PR.

```text
✗ MERGE_GATE: refuse — … → add a placeholder flag to the contract, re-run the gate, merge
✓ MERGE_GATE: refuse — … → record refuse, print the gate's how-to under Needs you:, stop
```

## Repo config and hook points

`.agents/aw/atelier.yml` adds repo checks and human rules to these stages and never removes one ([`repo-checks.md`](./repo-checks.md)).
At each hook point run `node "$A/atelier.mjs" config --run --at <hook>` and map its `CHECKS:` line to the stage's decision:

| Hook | Stage | When |
| --- | --- | --- |
| `build.before` | Build | before the builder starts, no PR yet ([step0.md](./step0.md#before-build)) |
| `build.after` | Build | after the early gate, before the record |
| `ready.after-review` | Ready | after the review and clear threads, before the proof |
| `ready.after-proof` | Ready | after the proof, before the record |
| `merge.before` | Merge | after the gate and `APPROVAL_WAIT: approved`, before `prepare --merge` |
| `deliver.after-pipeline` | Deliver | after `PIPELINE: green` |
| `deliver.after-verify` | Deliver | after Verify `PASS` or skipped |
