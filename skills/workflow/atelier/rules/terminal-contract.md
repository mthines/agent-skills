---
title: Terminal contract — how each ATELIER RUN line is filled, and the typed Needs you line
impact: HIGH
tags: [atelier, report, needs-you, stages]
---

# Terminal contract

Fill the `ATELIER RUN` block in [`SKILL.md`](../SKILL.md#terminal-contract) from scripts, never from memory.

## Stages

Read `Stages:` straight off the state comment (`state.mjs --parse`, one entry per recorded stage): the decision each stage actually got, never summarized as if every stage simply ran.
A merged PR whose Verify stage was ever `hold`, `failed`, or `refuse` says so here, even though the PR later merged.
State a skip, a substitution, or an override as what it is (a stage that did not run as designed, or a gate that was bypassed), never as a caveat on an otherwise clean run.

```text
✗ - Stages: Build proceed · Ready proceed · Merge proceed          # Ready held twice before it proceeded
✓ - Stages: Build proceed · Ready hold → proceed · Merge proceed
```

## Proof and deployed health

1. `merge-gate.mjs` prints `proof_required: false` → report proof, criteria, and visual tests as `not run (not configured for this repo)`; never `blocked` or `hold`.
2. `proof_required: true` and proof did not run → report `blocked: <reason>` or the stage's real outcome, never `not run`.
3. `stages.deliver.verify` is `false` (the default) → report deployed health as `not opted in; deployed health not checked`, never as verified.
   The setting changes neither premerge proof, CI, risk containment, nor required approval.

## Needs you

`Needs you:` is `nothing`, or one typed request: `<type>: <the one action> — then <resume command>`.
Take the type from the script that stopped the run, never from your own reading:

| Stop | Type |
| --- | --- |
| `atelier.mjs next` printed `NEEDS_YOU: <type>` | that type |
| a hold whose kind is `needs-decision` or `abandoned` | `decide` |
| a hold whose kind is `policy` or `user-requested`, or Merge `ask` | `approve` |
| a hold whose kind is `needs-review` | `review` |
| a hold whose kind is `blocked-env` (a missing secret, token, or sign-in included) | `fix-env` |
| a `waiting-*` or `ci-red` hold | none: nothing to do, the run resumes on its own (`Needs you: nothing — waiting on <what>`) |

A Build or Intake `FORECAST: person — …` line does not stop the run.
When the run ends with `Needs you: nothing` (or a `waiting-*` or `ci-red` hold) and that forecast is on the current head, `Needs you:` is `review: <the forecast's reasons> on <pr-url> — then /atelier <pr-url>`; any other stop wins, and the forecast stays in the Build reason on the state comment.

`state.mjs --needs-you --kind <kind>` prints the type for a hold, from the kind alone, so the table is never applied by hand.

```text
✗ - Needs you: have a look at the PR when you get a chance
✓ - Needs you: review: review PR #445 with the other redesign PRs — then /atelier https://github.com/o/r/pull/445
```
