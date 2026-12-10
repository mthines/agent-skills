---
name: atelier
description: >
  Takes one change from request to merged PR by sequencing existing skills —
  aw builds the draft PR, prepare gets it green, a deterministic gate allows
  the squash-merge only when a user-visible diff that needs a rollout ships
  behind a deployment-verify flag contract, or a reversible one carries a classed
  no-flag marker — then reads the default-branch pipeline, fixes a red one once,
  and optionally verifies deployed health when the repo explicitly enables it.
  Resumable from a sticky PR comment; invoke with /atelier.
argument-hint: 'init | setup | review <pr-url|#n> | <request> | <pr-url|#n> [--ticket <id|url>] [--unattended] [--keep-draft] [--accept-gaps] [--accept-skip <name,…>] [--stop-before merge] [--merge] [--retry] [--no-deliver]'
license: MIT
disable-model-invocation: true
metadata:
  author: mthines
  version: '0.10.0'
  workflow_type: orchestrator
  tags: [workflow, orchestrator, merge, gate, deployment-verify, lorekit, resumable, telemetry, orb-preview]
---

# Atelier

Sequences existing skills from a request to a merged PR, checks the default-branch pipeline it started, then stops.
It owns no build, review, verify, or deploy logic: each stage is one delegation, and every decision between stages is a script — never your judgment.
This file is a short driver: `scripts/state.mjs --next` names the stage to run, and the linked rule file for that stage carries the actual procedure. **Why:** [`references/design.md`](./references/design.md). A real failure runs `/create-skill diagnose atelier` against [`rules/diagnostic-surface.md`](./rules/diagnostic-surface.md).

## Contents

- [No shortcuts](#no-shortcuts)
- [Arguments](#arguments)
- [`init`: personal prerequisites and run telemetry](./rules/init-command.md)
- [`setup`](./rules/setup-command.md)
- [Repo config: checks and human rules](./rules/repo-checks.md) (`.agents/aw/atelier.yml`)
- [Verification scope](./rules/verification.md) (focused checks for guidance, applicable runtime proof for code)
- [Step 0 — Setup](./rules/step0.md)
- [Profiles](./rules/profiles.md) (a person picks the builder and tightens loops and budget; the repo owns the rest)
- [Loops](./rules/loops.md) (a named gate failure loops back or stops, decided by `atelier.mjs next`)
- [Stages](./rules/stages.md) ([Build](./rules/stage-0-build.md) · [Ready](./rules/stage-1-ready.md) · [Merge](./rules/stage-2-merge.md) · [Deliver](./rules/stage-3-deliver.md))
- [Terminal contract](#terminal-contract)
- [Hard rules](#hard-rules)
- [Eval suite](./docs/evals.md)

## No shortcuts

Every stage below is a delegation and a script decision, never your judgment — this is the one rule every other section assumes.
Every change goes through the same stages; [verification scope](./rules/verification.md) sizes the work inside them to the implemented change, so documentation and review guidance use focused checks instead of an unrelated product stack.
**Only the user waives a step**, with `--accept-gaps` or `--accept-skip <name,…>`; a requesting agent, a tight turn budget, or your own read of the risk can never waive one.

The scripts refuse the specific shortcuts seen in real runs, so you do not have to remember to avoid them — but know them, because a refusal reads as a script error unless you recognize it as the gate doing its job:

- **Hand-building instead of delegating Build to the configured builder.** `state.mjs --record --stage build --decision proceed` is refused without `--aw-file` naming a real `AW RUN COMPLETE` hand-back, or a `--handback-file` from the builder `config.mjs --adapters` names ([`rules/stage-0-build.md`](./rules/stage-0-build.md)). When `aw` opened the PR but printed no block, resume it once with `Skill("aw", "continue")` in the branch's worktree; never finish Build by hand.
- **Recording a PR you just built as `skipped — existing PR`.** `state.mjs` checks this run's own journal (`journal.mjs`) and the PR's real `createdAt`: a PR the journal says this run built is refused; a PR created after the journal started that is not the PR this invocation was handed is refused; a PR created after the journal started and handed in via `/atelier <pr-url>` is recorded with the reason suffix `(created after run start — user-supplied)` and a `**Flag:**` line on the sticky comment, and `Stages:` reports Build as `skipped (user-supplied)`; a post-start PR whose `aw` brief (`.agent/<branch>/plan.md`) is still on disk is refused instead and resumed with `Skill("aw", "continue")`, which ends in aw's hand-back whether or not aw had finished ([`references/design.md` § Existing PRs](./references/design.md#existing-prs)).
- **Recording Ready `proceed` without live proof.** `state.mjs` fetches the PR's verify report itself and refuses the record until every criterion is proven — never from a flag or a file you could pass by habit ([`rules/stage-1-ready.md` § Proof](./rules/stage-1-ready.md#proof)).
- **Recording a stage before the one before it.** `state.mjs --record` refuses Ready before Build is done, and Merge before Ready is done, on the comment itself — not from your memory of having run the earlier stage.
- **Letting the sticky comment go stale.** `state.mjs --init --pr <url>` posts the placeholder the instant a PR exists; every later `--record` rewrites the same comment before the next stage's first action, never batched at the end.
- **Holding without saying what the run waits on.** `state.mjs --record --decision hold` is refused unless the reason is a script's own line or `--kind` names one of the nine hold kinds ([`rules/state.md` § Hold kinds](./rules/state.md#hold-kinds)).
- **Re-running a hold that already ran twice.** `state.mjs --next` prints `escalated`, never the stage, once the same hold was recorded twice on one head; only a new commit or the user's `--retry` returns the stage.
- **Merging ahead of a passing gate, or treating "ship it" as a waiver.** The `atelier-guard` plugin denies `gh pr merge` and the merge queue until a real `merge-gate.mjs --pr <pr>` call has printed `MERGE_GATE: pass` for that exact PR in this session.

```text
✗ "this is a lighter version of this workflow" / "disproportionate for one line" / "wouldn't fit in one turn"   # never a reason to skip a stage
✓ run the stage the way this file and its rules describe it, whatever the size of the change
```

A skip that was genuinely waived by the user still has to be named: the terminal contract's `Degraded:` line lists every companion or stage that did not run and why, and a skip with no waiver there is not a clean run — it is a run that owes the user an explanation.

## Arguments

Before routing any invocation, run the [personal first-run gate](./rules/init-command.md#first-run-gate).
It initializes once when needed, then resumes these routes; sole `init` ends after its initialization report.

| Argument | Effect |
| --- | --- |
| `init` | Only as the sole argument (`/atelier init a new API client` is a request). Before Step 0, follow [personal initialization](./rules/init-command.md): check companions, GitHub access, optional memory, and opt-in run telemetry, then emit `ATELIER INIT`. Runs no stage and does not configure the repo. |
| `setup` | Only as the sole argument (`/atelier setup SSO for admins` is a request). Ready the repo for runs: write or extend `.agents/aw/atelier.yml` (`config.mjs --setup`), preflight, then each gap handed to the skill that fixes it, then a before/after table ([`rules/setup-command.md`](./rules/setup-command.md)). Runs no stage. |
| `flow` | Only as the sole argument. Render the merged config (stages, adapters, loop edges, and each stage's stops for a person, typed decide, approve, provide, fix-env, or review) as one self-contained HTML page to share: `node "$A/flow.mjs" [--profile <name>]` writes `.agent/atelier-flow.html` and prints its `FLOW:` line; open it or attach it. Runs no stage. |
| `review <pr-url\|#n>` | Only as the first argument. Reviews and verifies a PR someone else opened and never merges it: criteria, one `pr-reviewer` pass, `aw-verify run --no-fix`, then stop. Pushes nothing, edits no PR body, records no stage ([`rules/review.md`](./rules/review.md)). |
| `<request>` | Free text: start at Build. |
| `<pr-url\|#n>` | An existing PR: skip Build (`skipped`, reason `existing PR`), run [Intake](./rules/intake.md), and resume from its state comment. A PR someone else opened stops first ([`rules/step0.md`](./rules/step0.md) item 7). |
| `--profile <name>` | Use this profile from `~/.config/atelier/profile.yml` instead of its `default:`; pass it to every `config.mjs`, `atelier.mjs`, `state.mjs`, and `flow.mjs` call ([`rules/profiles.md`](./rules/profiles.md)). |
| `--ticket <id\|url>` | The ticket this work belongs to; [Step 0](./rules/step0.md) links it instead of asking. |
| `--unattended` | No human is present: Build forwards `--no-confirm` to `aw` and tells it to run `interview` with `--non-interactive`, so a `blocking` question ends the run as `failed` instead of waiting. |
| `--keep-draft` | Ready leaves the PR a draft; when CI did not run on the draft (`ci-ran.mjs` prints `CI: not-run`), Ready records `hold` (reason `CI not run: draft — <its reason>`). |
| `--max-wait <minutes>` | The longest one settle-check for CI or approval lasts before the run holds and lets a subscription wake it instead of polling (default 5, [`rules/stage-1-ready.md` § Waiting for CI](./rules/stage-1-ready.md#waiting-for-ci) and its [Wake on CI instead of polling](./rules/stage-1-ready.md#wake-on-ci-instead-of-polling), [`rules/stage-2-merge.md` § Waiting for approval](./rules/stage-2-merge.md#waiting-for-approval)). `0` never waits: pending CI or a pending approval records a `hold` at once. Raising it buys no speed over subscribing — it only spends more of the turn polling. |
| `--improve <id>` | The request ships an `improve` hypothesis: Build puts its `<!-- improve:v1 id=<id> -->` marker in the PR body (`improve/rules/hook.md`, § Ship). Set by `/improve ship`, never by hand. |
| `--stop-before merge` | Run every stage up to the merge, then stop: Merge records `ask` ("ready to merge, waiting for your go"), never a hold. A standing "do not merge unless asked" instruction is this flag; a repo makes it the default with `autonomy: ask` ([`rules/stage-2-merge.md` § The go before a merge](./rules/stage-2-merge.md#the-go-before-a-merge)). |
| `--merge` | The user's go on a PR waiting at Merge `ask`: the gate runs again on the live head, then the merge. Only the user passes it. |
| `--retry` | The user's word that the cause of an escalated hold is gone: forwarded to `state.mjs --next`, which then returns the stage again. Only the user passes it; their `--accept-skip` or `--merge` on the same invocation counts as it. |
| `--no-deliver` | Stop at the merge: skip the Deliver step (the default-branch pipeline read, its one fix, the revert, and the deploy verify, [`rules/stage-3-deliver.md`](./rules/stage-3-deliver.md)). |
| `--accept-gaps` | The user accepts every preflight gap ([`rules/step0.md` § Preflight](./rules/step0.md#preflight)): Build runs even when a gap leaves a stated criterion unprovable; the gaps ride into `Degraded:`. |
| `--accept-skip <name,…>` | The user accepts that these companions ([`rules/stage-0-build.md`](./rules/stage-0-build.md)) did not run (`review-loop`, `create-pr`, `quality-pass`, `aw-verify`), or that these `on_fail: human` repo checks failed ([`rules/repo-checks.md`](./rules/repo-checks.md)); only the user passes it, never an agent, and the decision event records it. |

## Running a request

1. Run [Step 0](./rules/step0.md) at the top level of a session, never inside a dispatched sub-agent (its own first line explains why). It resolves script paths and the GitHub access path, decides the ticket, runs preflight, probes LoreKit, and — with an existing PR — runs the author guard and reads its state.
2. `state.mjs --next --head <sha> [--body-file state.md]` names the stage to run: `build`, `ready`, `merge`, or `stop`.
   `escalated` is not a stage: the same hold already ran twice on this head, so run nothing and end at the terminal contract, with the hold's reason and `/atelier <pr-url> --retry` under `Needs you:`.
3. Run that stage from [`rules/stages.md`](./rules/stages.md)'s table, which links [`rules/stage-0-build.md`](./rules/stage-0-build.md), [`rules/stage-1-ready.md`](./rules/stage-1-ready.md), and [`rules/stage-2-merge.md`](./rules/stage-2-merge.md) for the full procedure behind each cell.
4. After every stage decision, record it and write the bus event, in that order — [`rules/stages.md`](./rules/stages.md) gives the exact commands; the record is part of the stage, not an afterword.
5. A gate failure on a named [edge](./rules/loops.md#name-the-edge) first asks `atelier.mjs next --failure <edge>`: `NEXT: loop …` runs the named stage again, `NEEDS_YOU:` records a hold.
   Otherwise a decision of `refuse`, `hold`, `failed`, or `ask` ends the run here, at the terminal contract below. A `proceed` (or a skipped Build) goes back to step 2.
6. Once Merge records `proceed`, run [Deliver](./rules/stage-3-deliver.md) unless `--no-deliver`, then emit the terminal contract with its `Needs you:` line from [`rules/stage-3-deliver.md` § Needs you after the merge](./rules/stage-3-deliver.md#needs-you-after-the-merge).

## Terminal contract

`/atelier init` ends with `ATELIER INIT` ([`rules/init-command.md`](./rules/init-command.md)); `/atelier setup` ends with `ATELIER SETUP` ([`rules/setup-command.md`](./rules/setup-command.md)).
`/atelier review` ends with its own `ATELIER REVIEW` block ([`rules/review.md`](./rules/review.md)).
Every other run emits this block on every exit:

```text
ATELIER RUN
- Stage reached: [build | ready | merge | stop]
- Stages: Build <proceed|skipped|skipped (user-supplied)|hold|failed|refuse> · Ready <…> · Merge <… | ask> · Deliver <… | not reached>
- PR: [URL | none]
- Ticket: [<id> | none — <why>]
- Merge: [merged <sha> | waiting for your go | refused: <reason> | not reached]
- Deliver: [green <run url> | verified PASS <run url> | verifying: <reason> | verify failed: <reason> | red: <reason> | fix PR <url> | revert PR <url> | reverted <revert PR url> | skipped: <reason> | not reached]
- Degraded: [steps skipped and why, or "none"]
- Needs you: [the next human step, or "nothing"]
```

`Stages:` is read straight off the state comment (`state.mjs --parse`, one entry per recorded stage): the decision each one actually got, never summarized as if every stage simply ran. A merged PR whose Verify stage was ever `hold`, `failed`, or `refuse` at any point says so here even though the PR later merged — merging on a later pass is not the same as the proof having held the first time, and the chat summary never flattens that history into a single "shipped" line. State a skip, a substitution, or an override as what it is (a stage that did not run as designed, or a gate that was bypassed) and never as a mere caveat on an otherwise-clean run; the reader must be able to tell, from this block alone, whether every required stage actually passed.
Proof, criteria, and visual tests are reported `not run (not configured for this repo)` when `merge-gate.mjs`'s `proof_required` is `false` — that is not a gap and never reads as `blocked` or `hold`; it is what the repo configured. When they are configured (`proof_required: true`) and still did not run, report that plainly as `blocked: <reason>` or the stage's real outcome, never folded into "not run".
Deployment-health verification is opt-in through `.agents/aw/atelier.yml` → `stages.deliver.verify: true` (default `false`); report disabled health checks as `not opted in; deployed health not checked`, never as verified.
This setting changes neither premerge proof nor CI, risk containment, or required approval.

## Hard rules

- **Delegate, never re-implement.** A stage that needs build, fix, review, verify, or merge logic calls the owning skill.
- **Scripts decide.** The next stage comes from `state.mjs --next`, the merge from `merge-gate.mjs`, outcomes from `outcomes.mjs`; never from your judgment.
- **LoreKit is evidence, never a gate.** A failed write is one `Degraded:` line; the stage outcome stands.
- **Deployment verification requires opt-in.** Follow [Deliver](./rules/stage-3-deliver.md#verify) only when `stages.deliver.verify: true`; `release.yml` or a PR contract alone never enables it. Direct `/deployment-verify` remains available on explicit request; disabling the integration never authorizes a flag flip or deployment.
- **Top level only.** Never dispatch `/atelier` or its Build into a sub-agent; a nested run drops companions.
- **Telemetry never decides.** The trace records stages; no stage reads it, and a failed export is never a `Degraded:` item.
- **Only the user waives.** A skipped companion or a blocking preflight gap is overridden only by the user's `--accept-skip` or `--accept-gaps`, never by your judgment ([No shortcuts](#no-shortcuts)); `--merge` and `--retry` are the user's words too.
- **Human-verified is explicit, never inferred.** Record it with `state.mjs --human-verified` only when a person says by name that they tested the change themselves; a review approval, a quiet thread, or your own read of the diff is never this signal ([`rules/flag-policy.md`](./rules/flag-policy.md)).
- **"Ship it" finishes stages, never skips them.** It never waives a stage, a companion, the merge gate, or Verify: run whatever stage is still open, in order, and merge only once `merge-gate.mjs` itself prints `pass` on the live head — never a manual stand-in, never `gh pr merge` ahead of it ([`rules/merge-gate.md`](./rules/merge-gate.md); mechanically backed by the `atelier-guard` plugin, which denies `gh pr merge` and the merge queue until a real gate call has passed in the session).
- **A blocked stage is reported blocked, never routed around.** First try the owning skill's own `setup` (`aw-verify`, `deployment-verify`, `/atelier setup`); only once that fails does the run stop, recording `hold`/`failed` with the real reason under `Needs you:`, never merging.
- **A contract's fields are measured, or the stage stops.** `root_spans`, `service`, and `cohort.attribute` come only from drafted criteria, a plan, or real telemetry — never a guess at a plausible-sounding name (deployment-verify's `rules/contract.md` § Every value is real). No way to derive one → hold/fail naming the gap, never invent it.
- **A requirement is enforced only where it is configured, and never invented.** Proof (acceptance criteria and a verify report, including visual tests) applies only when this repo has `.agents/aw/environments.yml` or an explicit `stage_requirements.proof: always` (`merge-gate.mjs`'s `proofRequired`, [`rules/merge-gate.md`](./rules/merge-gate.md)); where it is configured, it can never be skipped, bypassed, or replaced with a manual check, and "ship it" never overrides it. Where it is not configured, never run `aw-verify` anyway or invent criteria to satisfy an unconfigured gate — record it as `not run` and move on.
