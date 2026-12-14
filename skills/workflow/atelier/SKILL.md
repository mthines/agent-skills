---
name: atelier
description: >
  Takes one change from request or session to merged PR, autonomously by default: a configured
  builder opens the PR, a configured verifier proves its acceptance criteria, prepare
  gets it green, and a deterministic merge gate decides the squash-merge. Four counted
  loops retry a failed gate; repo-configured conditions stop the run with one typed
  request for a person. Then reads the default-branch pipeline and fixes or reverts a
  red one. Resumable from a sticky PR comment; invoke with /atelier.
argument-hint: 'init | setup | flow | review <pr-url|#n> | --from-session | <request> | <pr-url|#n> [--ticket <id|url>] [--unattended] [--keep-draft] [--accept-gaps] [--accept-skip <name,…>] [--stop-before merge] [--merge] [--retry] [--no-deliver]'
license: MIT
disable-model-invocation: true
metadata:
  author: mthines
  version: '0.10.0'
  workflow_type: orchestrator
  tags: [workflow, orchestrator, merge, gate, loops, resumable, telemetry]
---

# Atelier

Sequences existing skills from a request to a merged PR, checks the default-branch pipeline it started, then stops.
It owns no build, review, verify, or deploy logic: each stage is one delegation, and every decision between stages is a script — never your judgment.
Who builds and who verifies are adapters in `.agents/aw/atelier.yml`; this file never assumes one.
`atelier.mjs next` names the stage to run, or the loop a failure takes, and that stage's rule file holds the procedure. **Why:** [`references/design.md`](./references/design.md).

## Load on demand

Read a file only when its row applies; never preload them.

| When | Read |
| --- | --- |
| Every run, first | [`rules/step0.md`](./rules/step0.md), then [`rules/stages.md`](./rules/stages.md) |
| Build | [`rules/build.md`](./rules/build.md) (who builds, after Build returns); the aw builder's prompt suffix: [`rules/build-suffix.md`](./rules/build-suffix.md) |
| Ready | [`rules/ready.md`](./rules/ready.md); proof: [`rules/verification.md`](./rules/verification.md) |
| Merge | [`rules/merge.md`](./rules/merge.md), [`rules/merge-gate.md`](./rules/merge-gate.md), [`rules/flag-policy.md`](./rules/flag-policy.md) |
| Deliver | [`rules/deliver.md`](./rules/deliver.md); a red pipeline: [`rules/revert.md`](./rules/revert.md) |
| After Deliver, or a request for the promotion step alone | [`rules/promote.md`](./rules/promote.md) |
| A gate failed | [`rules/loops.md`](./rules/loops.md) |
| Recording a decision or resuming | [`rules/state.md`](./rules/state.md) |
| An existing PR | [`rules/intake.md`](./rules/intake.md) |
| Session adoption, explicit or automatic | [`rules/from-session.md`](./rules/from-session.md) |
| `.agents/aw/atelier.yml` checks and human rules | [`rules/repo-checks.md`](./rules/repo-checks.md) |
| The repo opted into an orb preview | [`rules/orb-preview.md`](./rules/orb-preview.md) |
| Ending a run | [`rules/terminal-contract.md`](./rules/terminal-contract.md) |
| `init`, `setup`, `review` | [`rules/init.md`](./rules/init.md) and [`rules/init-telemetry.md`](./rules/init-telemetry.md), [`rules/setup.md`](./rules/setup.md), [`rules/review.md`](./rules/review.md) |
| Run telemetry | [`rules/telemetry.md`](./rules/telemetry.md); queries: [`references/telemetry-queries.md`](./references/telemetry-queries.md); why: [`references/telemetry.md`](./references/telemetry.md) |
| A run went wrong | `/create-skill diagnose atelier` with [`rules/diagnostic-surface.md`](./rules/diagnostic-surface.md); evals: [`docs/evals.md`](./docs/evals.md) |

Config examples: [`atelier.example.yml`](./atelier.example.yml) (every key), [`atelier.aw.example.yml`](./atelier.aw.example.yml), [`atelier.session.example.yml`](./atelier.session.example.yml).

## No shortcuts

Every stage below is a delegation and a script decision, never your judgment — this is the one rule every other section assumes.
Every change goes through the same stages; [verification scope](./rules/verification.md) sizes the work inside them to the implemented change, so documentation and review guidance use focused checks instead of an unrelated product stack.
For session adoption, record completed work as adopted, never as a pre-existing PR or a builder's hand-back.
**Only the user waives a step**, with `--accept-gaps` or `--accept-skip <name,…>`; a requesting agent, a tight turn budget, or your own read of the risk can never waive one.

The scripts refuse the specific shortcuts seen in real runs, so you do not have to remember to avoid them — but know them, because a refusal reads as a script error unless you recognize it as the gate doing its job:

- **Hand-building instead of delegating Build to the configured builder.** `state.mjs --record --stage build --decision proceed` is refused without the builder's own hand-back: `--aw-file` with aw's `AW RUN COMPLETE` block, or `--handback-file` for any other builder ([`rules/build.md`](./rules/build.md)). When the builder opened the PR but handed nothing back, resume the builder once; never finish Build by hand.
- **Recording a PR you just built as `skipped — existing PR`.** `state.mjs` checks this run's own journal (`journal.mjs`) and the PR's real `createdAt`: a PR the journal says this run built is refused; a PR created after the journal started that is not the PR this invocation was handed is refused; a PR created after the journal started and handed in via `/atelier <pr-url>` is recorded with the reason suffix `(created after run start — user-supplied)` and a `**Flag:**` line on the sticky comment, and `Stages:` reports Build as `skipped (user-supplied)`; a post-start PR whose builder brief (`.agent/<branch>/intent.md`) is still on disk is refused instead and the builder is resumed ([`references/design.md` § Existing PRs](./references/design.md#existing-prs)).
- **Recording Ready `proceed` without live proof.** `state.mjs` judges the proof itself (`prove.mjs`) and refuses the record until every criterion is proven — never from a flag or a file you could pass by habit ([`rules/ready.md` § Proof](./rules/ready.md#proof)).
- **Recording a stage before the one before it.** `state.mjs --record` refuses Ready before Build is done, and Merge before Ready is done, on the comment itself — not from your memory of having run the earlier stage.
- **Letting the sticky comment go stale.** `state.mjs --init --pr <url>` posts the placeholder the instant a PR exists; every later `--record` rewrites the same comment before the next stage's first action, never batched at the end.
- **Holding without saying what the run waits on.** `state.mjs --record --decision hold` is refused unless the reason is a script's own line or `--kind` names one of the nine hold kinds ([`rules/state.md` § Hold kinds](./rules/state.md#hold-kinds)).
- **Re-running a hold that already ran twice.** `state.mjs --next` prints `escalated`, never the stage, once the same hold was recorded twice on one head; only a new commit or the user's `--retry` returns the stage.
- **Merging ahead of a passing gate, or treating "ship it" as a waiver.** The `atelier-guard` plugin denies `gh pr merge` until `merge-gate.mjs --pr <pr>` prints `MERGE_GATE: pass` for that PR, denies bypassed hooks, and requires human confirmation for `--reseal`. For a wrong criterion, follow intent's human-approved reseal procedure: the person confirms in the thread, and the agent runs the command. Without the plugin, keep these rules and require explicit user authorization for the proposed reseal. A user's "merge" means the Merge stage: run the gate; when it refuses, report its line and let the user merge by hand.

```text
✗ "this is a lighter version of this workflow" / "disproportionate for one line" / "wouldn't fit in one turn"   # never a reason to skip a stage
✓ run the stage the way this file and its rules describe it, whatever the size of the change
```

Three more shortcuts no script can see, so they are on you:

- `Skill("<name>", "<args>")` means loading that skill with those arguments (in Amp, the skill tool's `name` and `arguments`) and running every step it lists. A step done by hand, such as `gh pr create` in place of `Skill("create-pr")`, is a skipped step: list it under `Degraded:` as `<skill> skipped (done by hand)`; the companions check repairs a hand-opened PR with `create-pr --existing` and holds Build on any other required skip.
- Run the script and record the line it printed, verbatim; never record a reason, a result, or a skip from what you expect it to print ("the gate would refuse anyway").
- Only an instruction that names the action waives a rule: "existing errors can be ignored" does not authorize a reseal (Build's own bounded `intent.mjs --amend`, set by `stages.build.amend`, is not one), a bypassed hook, or a raised `--max-wait`.

A skip that was genuinely waived by the user still has to be named: the terminal contract's `Degraded:` line lists every companion or stage that did not run and why, and a skip with no waiver there is not a clean run — it is a run that owes the user an explanation.

## Arguments

Before routing any invocation, run the [personal first-run gate](./rules/init.md#first-run-gate).
It initializes once when needed, then resumes these routes; sole `init` ends after its initialization report.

Apply [entry routing](./rules/from-session.md#select-route) before Build, including for bare `/atelier`.

| Argument | Effect |
| --- | --- |
| `init` | Only as the sole argument (`/atelier init a new API client` is a request). Before Step 0, follow [personal initialization](./rules/init.md): check companions, GitHub access, optional memory, and opt-in run telemetry, then emit `ATELIER INIT`. Runs no stage and does not configure the repo. |
| `setup` | Only as the sole argument (`/atelier setup SSO for admins` is a request). Ready the repo for runs: write or extend `.agents/aw/atelier.yml` (`config.mjs --setup`), preflight, then each gap handed to the skill that fixes it, then a before/after table ([`rules/setup.md`](./rules/setup.md)). Runs no stage. |
| `flow` | Only as the sole argument. Render the merged config (stages, adapters, loop edges, and each stage's stops for a person, typed decide, approve, fix-env, or review) as one self-contained HTML page to share: `node "$A/atelier.mjs" flow` writes `.agent/atelier-flow.html` and prints its `FLOW:` line; open it or attach it. Runs no stage. |
| `review <pr-url\|#n>` | Only as the first argument. Reviews and verifies a PR someone else opened and never merges it: criteria, one `pr-reviewer` pass, the configured verifier without fixes, then stop. Pushes nothing, edits no PR body, records no stage ([`rules/review.md`](./rules/review.md)). |
| `<request>` | New or unfinished implementation starts at Build; a continuation of completed session work uses entry routing. |
| `--from-session` | Explicitly select [session adoption](./rules/from-session.md), also selected automatically for completed session work. |
| `<pr-url\|#n>` | An existing PR: skip Build (`skipped`, reason `existing PR`), run [Intake](./rules/intake.md), and resume from its state comment. A PR someone else opened stops first ([`rules/step0.md`](./rules/step0.md) item 7). |
| `--ticket <id\|url>` | The ticket this work belongs to; [Step 0](./rules/step0.md) links it instead of asking. |
| `--unattended` | No human is present: Build tells the builder not to ask (aw: `--no-confirm` and `interview --non-interactive`), so a `blocking` question ends the run as `failed` instead of waiting. |
| `--keep-draft` | Ready leaves the PR a draft; when CI did not run on the draft (`ci-ran.mjs` prints `CI: not-run`), Ready records `hold` (reason `CI not run: draft — <its reason>`). |
| `--max-wait <minutes>` | The longest one settle-check for CI or approval lasts before the run holds and lets a subscription wake it instead of polling (default 5, [`rules/ready.md` § Waiting for CI](./rules/ready.md#waiting-for-ci) and its [Wake on CI instead of polling](./rules/ready.md#wake-on-ci-instead-of-polling), [`rules/merge.md` § Waiting for approval](./rules/merge.md#waiting-for-approval)). `0` never waits: pending CI or a pending approval records a `hold` at once. Raising it buys no speed over subscribing — it only spends more of the turn polling. |
| `--improve <id>` | The request ships an `improve` hypothesis: Build puts its `<!-- improve:v1 id=<id> -->` marker in the PR body (`improve/rules/hook.md`, § Ship). Set by `/improve ship`, never by hand. |
| `--stop-before merge` | Run every stage up to the merge, then stop: Merge records `ask` ("ready to merge, waiting for your go"), never a hold. A standing "do not merge unless asked" instruction is this flag; a repo makes it the default with `autonomy: ask` ([`rules/merge.md` § The go before a merge](./rules/merge.md#the-go-before-a-merge)). |
| `--merge` | The user's go on a PR waiting at Merge `ask`: the gate runs again on the live head, then the merge. Only the user passes it. |
| `--retry` | The user's word that the cause of an escalated hold or a stopped loop is gone: run `atelier.mjs next --retry --out next.md` once on resume and upsert it, so each stopped edge gets its rounds back once ([`rules/loops.md` § Retry](./rules/loops.md#retry)). Only the user passes it; their `--accept-skip` or `--merge` on the same invocation counts as it. |
| `--no-deliver` | Stop at the merge: skip the Deliver step (the default-branch pipeline read, its one fix, the revert, and the deploy verify, [`rules/deliver.md`](./rules/deliver.md)). |
| `--accept-gaps` | The user accepts every preflight gap ([`rules/step0.md` § Preflight](./rules/step0.md#preflight)): Build runs even when a gap leaves a stated criterion unprovable; the gaps ride into `Degraded:`. |
| `--accept-skip <name,…>` | The user accepts that these companions ([`rules/build.md`](./rules/build.md)) did not run (`create-pr`, `aw-verify`), or that these `on_fail: human` repo checks failed ([`rules/repo-checks.md`](./rules/repo-checks.md)); only the user passes it, never an agent, and the decision event records it. |

## Running a request

Every script runs through one entry point, `node "$A/atelier.mjs" <command> …`: `state`, `gate`, `prove`, `config`, `init`, `flow`, `handback`, `next`, and `loops`; `atelier.mjs help` prints one `COMMAND:` line each.
Each command keeps its own one-line output and exit code.

1. Apply [entry routing](#arguments): [session adoption](./rules/from-session.md) or [Step 0](./rules/step0.md), at the top level, never in a sub-agent.
2. `atelier.mjs next --head <sha> --body-file state.md` names the stage to run: `build`, `ready`, `merge`, or `stop`.
   `escalated` is not a stage: the same hold already ran twice on this head, so run nothing and end at the terminal contract, with the hold's reason and `/atelier <pr-url> --retry` under `Needs you:`.
3. Run that stage from [`rules/stages.md`](./rules/stages.md)'s table, which links [`rules/build.md`](./rules/build.md), [`rules/ready.md`](./rules/ready.md), and [`rules/merge.md`](./rules/merge.md) for the full procedure behind each cell.
4. After every stage decision, record it — [`rules/stages.md`](./rules/stages.md) gives the exact command; the record is part of the stage, not an afterword.
5. A failing gate line first goes to [`atelier.mjs next --failure-line "<the line>"`](./rules/loops.md#ask-the-driver): `NEXT: loop …` runs the named stage now, `NEEDS_YOU:` or `HOLD:` records a hold.
   Otherwise a decision of `refuse`, `hold`, `failed`, or `ask` ends the run here, at the terminal contract below. A `proceed` (or a skipped Build) goes back to step 2.
6. Once Merge records `proceed`, run [Deliver](./rules/deliver.md) unless `--no-deliver`, then emit the terminal contract with its `Needs you:` line from [`rules/deliver.md` § Needs you after the merge](./rules/deliver.md#needs-you-after-the-merge).

## Terminal contract

`/atelier init` ends with `ATELIER INIT` ([`rules/init.md`](./rules/init.md)); `/atelier setup` ends with `ATELIER SETUP` ([`rules/setup.md`](./rules/setup.md)).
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
- Needs you: [<decide|approve|fix-env|review>: <the one action> — then <resume command>, or "nothing"]
```

Fill every line from scripts, never from memory, as [`rules/terminal-contract.md`](./rules/terminal-contract.md) says: `Stages:` off the state comment, proof and deployed health as configured, and `Needs you:` as one typed request.

## Hard rules

- **Delegate, never re-implement.** A stage that needs build, fix, review, verify, or merge logic calls the owning skill.
- **Scripts decide.** The next stage and every loop come from `atelier.mjs next`, the merge from `merge-gate.mjs`, never from your judgment.
- **Deployment verification requires opt-in.** Follow [Deliver](./rules/deliver.md#verify) only when `stages.deliver.verify: true`; `release.yml` or a PR contract alone never enables it. Direct `/deployment-verify` remains available on explicit request; disabling the integration never authorizes a flag flip or deployment.
- **Top level only.** Never dispatch `/atelier` or its Build into a sub-agent; a nested run drops companions.
- **Telemetry never decides.** The trace records stages; no stage reads it, and a failed export is never a `Degraded:` item.
- **Only the user waives.** A skipped companion or a blocking preflight gap is overridden only by the user's `--accept-skip` or `--accept-gaps`, never by your judgment ([No shortcuts](#no-shortcuts)); `--merge` and `--retry` are the user's words too.
- **Human-verified is explicit, never inferred.** Record it with `state.mjs --human-verified` only when a person says by name that they tested the change themselves; a review approval, a quiet thread, or your own read of the diff is never this signal ([`rules/flag-policy.md`](./rules/flag-policy.md)).
- **"Ship it" finishes stages, never skips them.** It never waives a stage, a companion, the merge gate, or Verify: run whatever stage is still open, in order, and merge only once `merge-gate.mjs` itself prints `pass` on the live head — never a manual stand-in, never `gh pr merge` ahead of it ([`rules/merge-gate.md`](./rules/merge-gate.md); mechanically backed by the `atelier-guard` plugin, which denies `gh pr merge` and the merge queue until a real gate call has passed in the session).
- **A blocked stage is reported blocked, never routed around.** First try the owning skill's own `setup` (the configured verifier's, `deployment-verify`, `/atelier setup`); only once that fails does the run stop, recording `hold`/`failed` with the real reason under `Needs you:`, never merging.
- **A contract's fields are measured, or the stage stops.** `root_spans`, `service`, and `cohort.attribute` come only from drafted criteria, a plan, or real telemetry — never a guess at a plausible-sounding name (deployment-verify's `rules/contract.md` § Every value is real). No way to derive one → hold/fail naming the gap, never invent it.
- **A requirement is enforced only where it is configured, and never invented.** Proof applies only where [`rules/verification.md` § Is proof required](./rules/verification.md#is-proof-required) says it does; where it is configured, it can never be skipped, bypassed, or replaced with a manual check, and "ship it" never overrides it. Where it is not configured, never run a verifier anyway or invent criteria to satisfy an unconfigured gate — record it as `not run` and move on.
