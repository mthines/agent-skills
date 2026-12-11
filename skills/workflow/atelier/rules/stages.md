---
title: Stages — the three-stage table, the build suffix, and the record-after-every-decision procedure
impact: HIGH
tags: [atelier, stages, build, ready, merge, state]
---

# Stages

Run the stage `--next` named, then the ones after it, in order.
During Build, let `aw` own its implementation-feedback loop; keep Ready's final proof and the report-only quality pass separate rather than running either after every edit.
After **every** stage decision, do both, in this order:

1. Record it: `S="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/state.mjs"; node "$S" --record --stage <s> --decision <d> --head <sha> --reason "<r>" --pr <pr-url> --body-file state.md > next.md && node "$S" --upsert --pr <pr-url> --body-file next.md && mv next.md state.md` ([`rules/state.md`](./state.md)).
   For a repeated Build early-gate refusal pass `--gate-file gate.json` from the last repair check on this head.
   A `hold` with a free-text reason also takes `--kind <kind>`; a reason that is a script's own line decides it ([`rules/state.md` § Hold kinds](./state.md#hold-kinds)).
   Build's record also takes `--memory "lorekit=<ok|unreachable>,lessons_used=<n>"` ([`rules/telemetry.md` § What you add](./telemetry.md#what-you-add)).
   Ready `proceed` also takes `--ci-file ci.json` and `--threads-file threads.json`, the [CI evidence](./stage-1-ready.md#ci-evidence) below; `state.mjs` refuses Ready `proceed` without green CI and clear review threads at `--head` (exit 2).
2. Write one `bus` event ([`rules/decision-log.md`](./decision-log.md)).
3. On a `proceed` with a ticket: `Skill("ticket", "move <TICKET> <stage>")`; on Build also `Skill("ticket", "link <TICKET> <pr-url>")`. A tracker failure is one `Degraded:` line, never a stage outcome.

The record is part of the stage, not an afterword: a stage is not finished until step 1 has written it, and the merge gate refuses a PR whose atelier comment has no live Ready `proceed` on the head it judges (`refused_by` = `state`).
Do the record before the next stage's first action, never batched at the end; a run that dies mid-way then resumes from the comment, and anyone reading the PR sees the run as it happens.
A run that picks up an existing PR writes the comment first: the Build `skipped` baseline of [Step 0](./step0.md) item 7, before any other stage.

```text
✗ gh pr ready; prepare; merge-gate; prepare --merge        # the PR never shows the run, and the gate refuses at the merge
✓ record Build skipped → ready → record Ready proceed --ci-file ci.json --threads-file threads.json → merge-gate → merge → record Merge proceed
```

**Recording after the fact.** A stage the run did but did not record (the session lost its place, a record call failed) is written afterwards with `--record … --backfill`: the entry reads *reconstructed after the fact* in Run details, carries only checkable facts (the head, `ci.json`, `threads.json`, the merge commit), and stays out of the run's telemetry.
The merge gate never accepts a backfilled Ready as the live record, so a backfill is for a merge that already happened, not a way past the gate.
Say so under `Degraded:` (`state recorded after the fact: <stages>`).

Every failing gate line (`PROOF: fail`, `CI: red`, a `review: Stop reason:` line, a `MERGE_GATE: refuse` line) goes to `atelier.mjs next --failure-line "<the line>"` before this table's `Otherwise` cell: `NEXT: loop …` records the cell's decision and runs the stage it names now, and `NEEDS_YOU:` or `HOLD:` records the hold and ends the run ([`loops.md`](./loops.md)).
A decision of `refuse`, `hold`, `failed`, or `ask` ends the run at Step 4.
`--next` printing `escalated` ends it too, with nothing recorded: the same hold already ran twice on this head ([`rules/state.md` § Hold kinds](./state.md#hold-kinds)).
A Build that fails before a PR exists has nowhere to record: skip step 1, write the bus event, end the trace (`node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/telemetry.mjs" finish --stage build --decision failed --reason "<r>"`), and stop.

| Stage | Delegation | `proceed` when | Otherwise |
| --- | --- | --- | --- |
| **build** | the configured [builder](./stage-0-build.md#build-adapters), `aw` by default: `Skill("aw", "<request> <build suffix>")` (the suffix on its own paragraph), adding `--no-confirm` under `--unattended`; then the [after-Build checklist](./stage-0-build.md#after-build-returns) | the hand-back (aw's `AW RUN COMPLETE` block, or `handback.json` from another builder) names a PR URL, every required companion ran (or the user accepted its skip), the [sentinel](./stage-0-build.md#after-build-returns) passes, and the early gate passes | `hold` (reason `skipped: <companions>`), `failed` (reason = aw's `Needs you:` line or the failing check IDs), or `refuse` after a second early-gate refusal |
| **ready** | run the opt-in [orb preview](./orb-preview.md#when-it-runs), then unless `--keep-draft`: `gh pr ready <pr-url>` when the PR is a draft, then [wait for the fresh CI run](./stage-1-ready.md#after-undrafting); then `Skill("prepare", "<pr-url> --single")`; then the [review](./stage-1-ready.md#review); then the [CI evidence](./stage-1-ready.md#ci-evidence); then the `ready.after-review` [repo checks](./stage-1-ready.md#repo-checks); then the [proof](./stage-1-ready.md#proof); then the `ready.after-proof` repo checks | prepare printed `Already green` or fixed every PR it touched, `review-loop` stopped `all-threads-resolved` or `already-reviewed`, `ci-ran.mjs` printed `CI: green`, `threads.mjs` printed `THREADS: clear`, and `prove.mjs --check` printed `PROOF: ok` | `CI: not-run … no checks reported` in a repo with no CI → [No CI](./stage-1-ready.md#no-ci); any other `CI: not-run` → `hold`, reason = its `CI not run …` text (prefixed `CI not run: draft — ` under `--keep-draft`); `CI: pending` → [wait](./stage-1-ready.md#waiting-for-ci), then `hold` only when still pending after `--max-wait`; `CI: red` or prepare blocked → `failed`, reason = that line; `review-loop` stopped `ci-red` → `failed`, any other way → `hold`, reason = `review: <its Stop reason line>`; `THREADS: open` after prepare → `hold`, reason = that line, `Needs you: <thread links>` (prepare left them for a human); proof not `PROOF: ok` after one verifier run → `failed` (`PROOF: fail`) or `hold` (`PROOF: incomplete`, `PROOF: human`), reason = that line |
| **merge** | gate first, on the live head, saving its output as `gate.json` for the approval wait and the `merge.before` checks: `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" gate --pr <pr-url> > gate.json; echo $? > gate.exit; cat gate.json`; exit 0 → [wait for approval](./stage-2-merge.md#waiting-for-approval) on the same head, passing on the user's `--stop-before merge` or `--merge`; `approved` → `Skill("prepare", "<pr-url> --merge --single")` with the required head SHA from gate.json; merged → [finding outcomes](./stage-3-deliver.md#after-the-merge) | the `merge.before` [repo checks](./stage-2-merge.md#repo-checks-before-the-merge) printed `CHECKS: pass`, and the PR state is `MERGED`; reason = `merged <squash sha>`, plus the gate's `warning:` line when it printed one | gate exit 1 with the JSON's `refused_by` = `ci` and `pending` → [wait for CI](./stage-1-ready.md#waiting-for-ci), then run the gate again once; missing flag-off evidence → hold for the named containment check or, for an outward effect, explicit revision approval; any other `ci` refusal, or a wait that ended `pending`, records **Ready** (not Merge) `hold` (`not-run`, `pending`) or `failed` (`red`), reason = the `MERGE_GATE:` line, so `--next` runs Ready again; `refused_by` = `threads` → record **Ready** `failed`, reason = the `MERGE_GATE:` line, so `--next` runs Ready, whose `prepare` resolves the threads; `refused_by` = `proof` → record **Ready** `failed`, reason = the `MERGE_GATE:` line, so `--next` runs Ready, whose [proof](./stage-1-ready.md#proof) step runs the configured verifier; `refused_by` = `state` → run the Ready record step on the live head (`--record --stage ready --decision proceed --head <sha> --ci-file ci.json --threads-file threads.json`), then run the gate again once; `refused_by` = `contract` → `refuse`, reason = the `MERGE_GATE:` line; approval `ask` → Merge `ask`, reason = the `APPROVAL_WAIT:` line, `Needs you: /atelier <pr-url> --merge` ([the go before a merge](./stage-2-merge.md#the-go-before-a-merge)); approval `manual` or `pending` → Merge `hold`, reason = the `APPROVAL_WAIT:` line, `Needs you:` as the [approval exit table](./stage-2-merge.md#waiting-for-approval) says; approval `moved` → run the gate again on the new head once, then wait again; a second `moved` → Merge `hold`, reason = that line; prepare blocked → `hold` (`--kind needs-decision`), reason = its line |

## Repo config and hook points

`.agents/aw/atelier.yml` adds repo checks and human rules to these stages; it never removes one ([`rules/repo-checks.md`](./repo-checks.md)).
Each stage runs `config.mjs --run --at <hook>` at its hook points and maps the `CHECKS:` line to its decision there:

| Hook | Stage | When |
| --- | --- | --- |
| `build.after` | Build | after the early gate, before the record |
| `ready.after-review` | Ready | after the review and clear threads, before the proof |
| `ready.after-proof` | Ready | after the proof, before the record |
| `merge.before` | Merge | after the gate and `APPROVAL_WAIT: approved`, before `prepare --merge` |
| `deliver.after-pipeline` | Deliver | after `PIPELINE: green` |
| `deliver.after-verify` | Deliver | after Verify `PASS` or skipped |

## Build suffix

When validated `stages.ready.build_review: defer` is set, also pass `--defer-review-to-ready` to aw and persist that choice in its brief for resumes.
Resolve this skill's `scripts/verify-env.mjs` to an absolute path before Build; substitute that path for `<atelier-verify-router>` in the suffix below ([verification scope](./verification.md)).

The build suffix, appended verbatim to every new Build request (never to the one-time `Skill("aw", "continue")` resume in [Hand-back](./stage-0-build.md#after-build-returns), which stays bare so `aw` reads it as a continuation):

```text
Use AW_VERIFY_ROUTER=<atelier-verify-router> for verification routing; persist the absolute path in the brief and restore it on resume. Follow Atelier's rules/verification.md: recognised documentation/guidance-only diffs use focused checks instead of the repository's fallback product stack; explicit path rules and mixed/runtime changes keep their applicable proof. Checks mode still proves each criterion and writes the normal report.
Atelier merges this PR. Rollout scope and reversibility decide whether it needs a flag, not whether it is user-visible (a one-way door the gate counts whether or not it touches a pixel — `rules/flag-policy.md` § Two-way and one-way doors, § The one-way tiers), and a one-way door is one of three tiers, each marked `<!-- atelier:one-way:<tier> — <why> -->` when no file pattern catches it (the tier suffix is `flag-contained`, `outward`, or `irreversible`; a bare `<!-- atelier:one-way — <why> -->` with no suffix defaults to `outward`):
- **flag-contained** — the risky behavior sits entirely behind a default-off flag (an additive migration — a new nullable column, table, or index — counts here too): provide the atelier/flag-off/<flag.key> CI check and draft the same deployment-verify:v1 contract as any flagged change (`node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>`, fill "flag": {"key": "<flag>"}, adding "provider"/"cohort" only when release.yml declares a provider), and leave `"reversibility"` unset or `"flag"`. When validated `.agents/aw/atelier.yml` sets `stages.deliver.verify: true`, Atelier may step an eligible flag-contained rollout through the controller ([`rules/stage-3-deliver.md`](./stage-3-deliver.md) § Verify). With verification disabled (the default), leave flag activation to a person and report deployed health not checked.
- **outward** — Require a verified default-off flag or a current revision-specific approval. Leave flag activation to a person.
- **irreversible** — Require a collaborator’s verification and approving GitHub review on this revision. Follow the Containment and approval section in `rules/flag-policy.md`.
Unless `stages.merge.flag_policy` in .agents/aw/atelier.yml (legacy: `flag_policy` in .agents/aw/merge.yml) sets `require_flag: always` (then every user-visible change takes a flag), a two-way door — limited rollout risk and fully undone by a plain revert — needs no rollout whatever file it touches: it takes no flag, and its PR body carries `<!-- atelier:no-flag — <class>: <why> -->`, the class open (bugfix, copy, style, a11y, refactor, internal, and `already-flagged <flag>` are examples, not an enum — a reorder, a reword, or any other reason that shows a plain revert undoes it passes too) unless `flag_policy.classes` narrows it; never pick a class to call a one-way door two-way, because the gate's own mechanical signals catch it regardless of the label. Assess which users and workflows change, what effects persist after a revert, and whether limiting exposure or disabling the behavior independently would materially reduce harm. Record that reason in the PR marker. Use the existing flag-contained tier for a workflow that needs staged exposure, and the outward or irreversible tier for effects that survive rollback. Only when validated `stages.deliver.verify: true` enables deployment verification and .agents/aw/release.yml's production environment detects deploys (its `deploy.detect` is not `manual`), every other change carries a health contract too: the same draft with "service" and "root_spans" and no "flag", measured before and after its deploy; a change that deploys nothing carries `<!-- deployment-verify:none — <why nothing deployed can change> -->` instead. Disabled verification removes that hosted-health obligation only; preserve rollout containment, approvals, CI, and premerge proof. State which door and tier you picked and why, in one line in the PR body (`rules/flag-policy.md` § Explain the door decision).
When this repo has proof configured (`merge-gate.mjs`'s `proofRequired`: `.agents/aw/environments.yml` exists, or `.agents/aw/atelier.yml` sets `stages.ready.proof: always`), the PR must also carry its acceptance criteria and a verify report proving each one: atelier's gate right after this Build refuses a PR until `verify-comment.mjs --pr <n> --check` prints `report complete` (aw-verify writes it; never by hand). When it is not configured (no `environments.yml`, no override, or `stages.ready.proof: never`), skip this: do not run `aw-verify`, do not invent criteria, and record Verify as not run with that reason — the gate itself passes a PR with no report in that case.
```

Under `--unattended` add the line `No human is present: run interview with --non-interactive; a blocking question ends the run.`
With a ticket, add the line `Link ticket <TICKET>: put "<node "$TK" --pr-line --ticket <TICKET>>" in the PR body.`
With `--improve <id>`, add the line `Put <!-- improve:v1 id=<id> --> on its own line in the PR body.`

- Ready records the head it ran on and the CI evidence; `--next` returns `ready` when the head moved, or when the Ready `proceed` carries no green evidence for this head (a comment written before evidence existed, or by hand).
- The merge gate reads CI again at the head, right before the merge: a Ready `proceed` never stands in for CI that is not green now.
- The gate judges one head, `GATED`; prepare can still push a fix before it merges.
  After the merge, read `gh pr view <pr-url> --json headRefOid -q .headRefOid`; when it differs from `GATED`, run the gate again on the merged PR, and a refusal goes into the merge reason and under `Needs you:` (`merged unchecked head <sha>: <MERGE_GATE line> — add the contract or revert`).
- `--single` keeps atelier to its one PR; prepare's stack walk would merge PRs atelier never built.
- Never run the merge with a gate that exited 1 or 2, and never edit the PR body to make the gate pass: the contract is the author's ([`rules/merge-gate.md`](./merge-gate.md)).

```text
✗ MERGE_GATE: refuse — … → add a placeholder flag to the contract, re-run the gate, merge
✓ MERGE_GATE: refuse — … → record refuse, print the gate's how-to under Needs you:, stop
```

```text
✗ prepare: Already green (draft, 16 of 18 checks skipped) → record ready proceed
✓ gh pr ready <pr-url> → prepare watches the real CI → proceed; under --keep-draft → hold "CI not run: draft"
```
