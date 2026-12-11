---
title: atelier — Diagnostic Surface
impact: HIGH
tags:
  - diagnose
  - atelier
  - meta
---

# atelier — Diagnostic Surface

`/create-skill diagnose atelier` reads this file to slot a failure into atelier's stages, guards, and invariants.
Read the PR's atelier comment state first; fall back to the transcript only for what it does not record.

## Source root

`skills/workflow/atelier/`

## Phase model

Atelier calls phases stages; the stored keys are `build`, `ready`, `merge`, and `deliver` (the card titles `ready` "Verify").
Step 0 and Intake run before Build and are not recorded stages.

| Stage | Name | Rule file | Gate |
| ----- | ---- | --------- | ---- |
| — | Step 0 | [step0.md](./step0.md) | Script paths resolved, GitHub access path decided, ticket decided, preflight run |
| — | Intake (a PR atelier did not build) | [intake.md](./intake.md) | Criteria published (or `--accept-gaps`), door tier decided, `gate --contract-only` passes |
| build | Build & review | [build.md](./build.md) | The builder's hand-back names a PR, every required companion ran or its skip was accepted, the sentinel passes, `gate --early` passes, `build.after` checks pass |
| ready | Verify | [ready.md](./ready.md), [verification.md](./verification.md) | `prepare` green, `CI: green`, `THREADS: clear`, `PROOF: ok` (or proof not required), `ready.*` checks pass |
| merge | Merge | [merge.md](./merge.md), [merge-gate.md](./merge-gate.md) | `gate --pr` exits 0 on the live head, `APPROVAL_WAIT: approved`, `merge.before` checks pass |
| deliver | Deliver | [deliver.md](./deliver.md) | `PIPELINE: green` for the merge commit (one bounded fix, else revert); deployed health only with validated `stages.deliver.verify: true` |
| — | Loops (between stages) | [loops.md](./loops.md) | `atelier.mjs next --failure-line` names the edge and its count |

## Existing guards per phase

| Stage | Existing guards | Typical gaps |
| ----- | --------------- | ------------ |
| Step 0 | `GH_OK` probe (never `gh auth status`); `ticket.mjs --decide`; `preflight.mjs` | A run started inside a dispatched sub-agent degrades its companions, named only under `Degraded:` |
| Intake | Door tier decided against [flag-policy.md](./flag-policy.md) before the contract check; `gate --contract-only` | A door tier guessed looser than it is, with no glob to catch a novel one-way effect |
| build | `state.mjs --companions` on the hand-back; the sentinel; `gate --early`; the builder's attempt budget read before a resume or repair | A skip accepted with `--accept-skip` for a reason that no longer holds at Ready; an early gate passing on a mis-tiered contract; a budget blocker must become `hold --kind needs-decision` once a PR exists, and `--retry` grants no allowance |
| ready | `review-loop` at the top level; `ci-ran.mjs`; `threads.mjs`; `prove.mjs --check` for the configured verifier | `--no-ci` read wrong for a repo whose workflow has a narrow path filter; a stale preview session mistaken for a sign-in failure |
| merge | The gate's ordered halves (contract, CI, threads, proof, state); `manual_merge_paths` before any review; `approval-wait.mjs`; never `--admin` or `--force` | A policy refusal reads like a correctness refusal to a person merging by hand (F1) |
| deliver | `pipeline.mjs` (bounded wait, one fix, else revert); deployed health only when opted in | A pipeline cancelled by a concurrency group reads like one never checked; the comment stays `held` after the superseding run goes green |
| loops | Four counted edges with a `max` each; the no-progress fingerprint; only the user passes `--retry` | — |

## Failure taxonomy

| ID | Class | Symptom | Primary stage | Primary gate / companion |
| --- | --- | --- | --- | --- |
| F1 | Mechanical refusal read as a correctness refusal | The gate refuses on a policy threshold (`maxUnflaggedLines`, a `routeGlobs` false match) after CI, threads, proof, and approval passed; a person reads it as a broken PR and merges by hand outside the gate | merge | [`flag-policy.md`](./flag-policy.md), `merge-gate.mjs` `routeGlobs` |
| F-novel | Novel mode | Does not match any existing row | — | Diagnosis proposes a new row inline (added on user approval only) |

The taxonomy is append-only: a row is added only by a diagnosis that cleared `confidence(analysis) ≥ 90 %` and was approved by the user.
F1's mechanical half is fixed (the default `routeGlobs` no longer matches any `pages/` folder, pinned by a `merge-gate.mjs --self-test` case).
Its human half is narrowed: a stop at Verify or Merge names what passed on that head, and a `policy` hold says only a policy threshold is open ([`state.md` § Hold kinds](./state.md#hold-kinds)).

## Hard invariants

The diagnoser must not propose to relax any of these without explicit user confirmation:

- `gh pr merge`, a merge queue, and repo auto-merge are never used ahead of a passing gate on the live head; a fix changes the gate's data, never routes around its exit code.
- A refusal is never judged against the user's instruction: "ship it" never makes the proof optional or a manual check a substitute ([`merge-gate.md`](./merge-gate.md)).
- The contract is the author's: never edit the PR body to make the gate pass.
- `manual_merge_paths` is checked before any review, and a matching PR is never merged by atelier ([`merge.md`](./merge.md)).
- A human-verified signal is never inferred; only `state.mjs --human-verified` counts, and it goes stale when the head moves and the new diff touches UI ([`flag-policy.md`](./flag-policy.md#human-verified)).
- A stage ends only when its decision is in the PR's atelier comment; the gate refuses without a live Ready `proceed` on its head (`refused_by: state`), and a backfilled Ready never counts.
- Every companion that did not run is named under `Degraded:`.
- Atelier never approves a PR and never asks a bot to; it waits for the repo's approval check or a person.
- Every routing decision between stages is a script line; a loop is counted by `atelier.mjs next`, never by the agent.

## Artifacts

| File pattern | Produced by | When |
| --- | --- | --- |
| The PR's `<!-- atelier:v1 -->` comment, with the hidden `<!-- atelier:v1:state {...} -->` JSON | `state.mjs --upsert` | After every stage decision |
| `.agent/<branch>/handback.json`, or the builder's hand-back block | the builder, `atelier.mjs handback --write` | When Build returns |
| The PR body's `intent:v1` region and the proof rows | the `intent` skill, the configured verifier, `prove.mjs` | Build and Ready |
| `<run dir>/checklist/<owner>-<repo>-<n>.json` | `state.mjs --checkpoint` | Each after-Build checklist step |
| `gate.json`, `ci.json`, `threads.json` (not committed) | `merge-gate.mjs`, `ci-ran.mjs`, `threads.mjs` | Each stage run |
| LoreKit `bus` memories, tag `loop::atelier-decisions` | [`decision-log.md`](./decision-log.md) | After every decision and detected outcome |
| `atelier.run` traces and the ledger `<git common dir>/atelier-telemetry/telemetry.jsonl` | [`telemetry.md`](./telemetry.md) | Throughout every run |

## Lessons scope

Atelier has no lessons bucket of its own.
Read `loop::atelier-decisions` bus events as a record of what happened, never as advice the next run applies.

## Validators

- `node scripts/merge-gate.mjs --self-test` after a change to `flag-policy.md`, `merge-gate.md`, or the gate.
- `node scripts/shortcut-suite.mjs --self-test` after a change to recording, provenance, or gate order.
- The `--self-test` of each script the fix touches (`state.mjs`, `atelier.mjs`, `card.mjs`, `config.mjs`, …).
- `node ../../authoring/create-skill/scripts/validate-skill.mjs .` from the source root.
- No end-to-end suite runs a full stage sequence; a fix to stage sequencing recommends one manual `/atelier <pr-url>` run.
