---
title: Intent design — why a shared contract, why the PR description, why widen on doubt
tags: [intent, design, rationale]
---

# Intent design

## A contract no builder owns

Acceptance criteria used to live in `aw`'s `.agent/<branch>/plan.md`, and `aw-verify` copied them, so a run built any other way had nowhere to state what done meant.
An orchestrator that wants to check any builder's work needs the criteria to exist before Build and outside every builder, so they live in their own skill that the orchestrator, the builders, and the verifiers all read.

## One artifact, sealed in place

`plan.md`, `checks.yaml`, `specs.md`, and `verify/intent.md` each held a copy of the criteria, and the copies drifted.
The intent region is now the only copy, and its `Sealed:` hash replaces `checks.lock`: rewording a criterion, adding one, or swapping a test's command for `true` fails `--check`, while prose and checkboxes stay free to edit.
A test row carries its command because the command is the proof; a criterion whose proof lives in another file can be weakened without touching the criterion.

## Depth comes from the methods, not a tier

Micro, Lite, and Full were three procedures picked before the work was understood.
The methods in the region already say what proof needs: a region of `test` rows needs no stack, a `ui` row needs a browser.
So proof scales with the change and no criterion is ever without proof.

## The PR description, not a state comment

Reviewers read the description first, edit it freely, and with squash merges it often becomes the commit body, so the criteria land in history beside the code.
An orchestrator's state comment is rewritten by a script on every record; a person's correction there would vanish on the next stage.

## The proof method is declared up front

A criterion only a person can satisfy used to surface as a surprise at the end of a run.
Declaring `proof: human` in the region lets `--check` count those stops before Build starts, and tells a verifier which tool decides each criterion.

## Re-prove only what moved

Browser, telemetry, and human proofs are slow or need a person; re-running all of them after a one-line fix wastes most of a loop.
Each criterion's owned globs say what it depends on, so a change elsewhere cannot have broken it.
CI reruns tests on every head anyway, so the saving is in the other methods.

## Widen on doubt

Narrowing wrongly ships an unproven criterion; widening wrongly costs one extra proof.
So every case the script cannot reason about — a shared file such as a lockfile, a changed file no criterion owns, a criterion with no owned files — proves everything again.

## Proof has one owner

Verdicts live only where the configured verifier writes them (aw-verify's verify report, or `prove.mjs` rows), and the merge gate checks either.
A second verdict region would be a second gate an agent could satisfy by writing a row, so intent declares what to prove and never records that it was proven.
