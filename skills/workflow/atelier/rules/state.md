---
title: State — the stage machine lives in one sticky PR comment
impact: HIGH
tags: [atelier, state, resume, pr-comment]
---

# State

Load this file to record a stage, pick a hold's kind, write a reason, or resume.
The state is one PR comment that starts with `<!-- atelier:v1 -->`; `state.mjs` is its only reader and writer, so never hand-edit it.
**Why:** [`../references/design.md` § State in the PR](../references/design.md#state-in-the-pr).

## Record

Each stage (`build`, `ready`, `merge`, display-only `deliver`) stores `decision` (`proceed | skipped | refuse | hold | failed | ask`), `at`, `sha`, and `reason`; a `hold` adds `kind` and, from its second record on one head, `repeat`.
Only Merge can be `ask`: the gate and approval passed and a person's go is needed ([`merge.md` § The go before a merge](./merge.md#the-go-before-a-merge)).
`--record` exits 2 on any of these:

1. A Ready `proceed` without `--ci-file ci.json` (`ci-ran.mjs`) that is `green` with `ran: true` at `--head`, or without `--threads-file threads.json` (`threads.mjs`) that is `clear` at that head.
2. A Ready `proceed --no-ci` when the repo (cwd, or `--repo-dir`) has a workflow on `pull_request` or `push`, or, with `--pr`, when that directory's `origin` is not the PR's repo.
3. A `hold` with no valid kind ([Hold kinds](#hold-kinds)).
4. A stage and decision pair `card.mjs` has no card for, or `--stage deliver` before Merge recorded `proceed`.

`--record --stage build --decision skipped --from-session --pr <url> --head <sha>` adopts completed session work after `preflight.mjs --from-session` started this run, or resumes that PR's recorded adoption.
It binds the journal to one PR, refuses work this run built or an existing builder result, and records `adopted from session` with flag `from-session`.
An Intake hold retains that flag; resume it through Intake, never the builder.

```text
✓ preflight --from-session → create-pr → state --record --stage build --decision skipped --from-session --pr <url> --head <sha>
✗ state --record --stage ready --decision proceed --from-session   # adoption cannot waive proof, CI, or review
```

Top-level fields, kept by every later record: the preflight line (first `--record … --preflight "<line>"`) and `human_verified`, written by `state.mjs --human-verified --by "<who>" --head <sha> [--note "<text>"]` (`--clear` removes it; [`flag-policy.md` § Human-verified](./flag-policy.md#human-verified)).
`risk_approval` is separate: record or clear it only through [Approval and resume](./flag-policy.md#approval-and-resume); it accepts a named risk without claiming manual testing.
`merge-gate.mjs --pr` refuses (`refused_by: state`) unless Ready is a live `proceed` on the head it judges; a `--backfill` entry never is.

```text
✗ --record --stage build --decision proceed --reason "Degraded: review-loop skipped"
✓ COMPANIONS: hold — skipped: aw-verify → record Build hold with that reason
✗ --record --stage ready --decision proceed --reason "16 checks skipped on draft"
✓ ci-ran.mjs → CI: not-run → record Ready hold
```

## Hold kinds

Every `hold` names what it waits on, from this closed list.
A reason that starts with a script's line or a prefix below decides the kind: pass `--kind` only with a free-text reason; a `--kind` that contradicts the line is refused.
**Why:** [`../references/design.md` § Typed holds and the go before a merge](../references/design.md#typed-holds-and-the-go-before-a-merge).

| Kind | The run waits on | A reason starting with this decides it | Escalates |
| --- | --- | --- | --- |
| `waiting-ci` | CI that is still running | `CI_WAIT: pending`, `CI: pending`, `MERGE_GATE: refuse — CI pending` | no |
| `ci-red` | CI that was red when last read, a snapshot of one commit that a re-run or a fix changes ([`ready.md`](./ready.md#red-ci-is-a-snapshot)) | `CI: red`, `CI_WAIT: red`, `MERGE_GATE: refuse — CI red`, `NEEDS_YOU: decide — loop ready.ci-red stopped` | no |
| `waiting-approval` | an approval check that is still running | `APPROVAL_WAIT: pending` | no |
| `waiting-pipeline` | a pipeline, a fix or revert PR, or a rollout that is still running | `PIPELINE: pending`, `PIPELINE: cancelled`, `DEPLOY_STATUS: waiting`, `verifying`, `VERIFY: hold — verifying`, `fix PR <url>`, `revert PR <url>` | no |
| `waiting-check` | a repo check that printed `CHECK: hold` ([`repo-checks.md`](./repo-checks.md)) | `CHECKS: hold` | no |
| `policy` | a repo policy the run cannot meet (a merge freeze, a change window) | none: pass `--kind policy` | yes |
| `needs-review` | a person's review | `APPROVAL_WAIT: manual`, `THREADS: open`, `review:` | yes |
| `needs-decision` | a person's decision | `skipped:`, `COMPANIONS: hold — skipped:`, `intake:`, `VERIFY: hold`, `verifying — … IN PROGRESS (hold)`, any other `MERGE_GATE: refuse`, `PIPELINE: none`, `no pipeline run for`, `revert needs a human`, `APPROVAL_WAIT: moved`, `CHECKS: human` | yes |
| `blocked-env` | an environment the run cannot fix (no CI run, no sign-in, an expired secret) | `CI not run`, `CI_WAIT: not-run`, `CI: not-run`, `MERGE_GATE: refuse — CI not run`, `proof: sign-in` | yes |
| `user-requested` | the user's own word | `CI not run: draft` (`--keep-draft`) | no |
| `abandoned` | a session that kept stopping with this stage unrun; `atelier-guard` records it past its stop bound | `abandoned:` | yes |

No kind fits → the stage did not hold: record `failed` (it needs a fix) or `refuse` (the gate said no).
A stop the user asked for before the merge is Merge `ask`, never a hold.

```text
✗ --decision hold --reason "waiting for a final look"                           # no kind, no script line
✗ --decision hold --kind policy --reason "CI_WAIT: pending — l1 still running"  # the line says waiting-ci
✓ --decision hold --reason "CI_WAIT: pending — l1 still running"
✓ --decision hold --kind blocked-env --reason "the deploy secret expired: rotate DEPLOY_TOKEN"
```

Repeat the original script line for the same blocker: `repeat` compares stage, head, kind, and reason ignoring timestamps, durations, URLs, and commit hashes.
Keep the failing criterion or job in the reason, including the first line of a stopped loop.
At `repeat: 2`, `--next` prints `escalated`: run no stage, and end with the hold's reason and `/atelier <pr-url> --retry` under `Needs you:`.
A new head returns the stage; `--next --retry` returns it on the same head, and only the user passes `--retry`.
The user's `--accept-skip` or `--merge` on an escalated run counts as that word: pass `--retry` to `--next` with it.

## Reconcile a wake

After upserting a pre-merge hold, arm its wait with the command below, subscribe, then run the command again without `--watch` immediately and on every notification.
Use `ci` for pending or red checks, `review` for review or thread changes, `queue` for an enqueued PR, and `proof` only with `--evidence` set to the SHA-256 of the normalized failing probe result on each invocation (exclude secrets and timestamps).
Use the current thread ID as `--owner` outside Amp; without a stable owner or GitHub access, report the manual resume command.

```bash
node "$A/atelier.mjs" state --wake --pr <pr-url> --watch ci --out wake.md
# Reuse or create the exact-head CI subscription, then reread GitHub.
node "$A/atelier.mjs" state --wake --pr <pr-url> --out wake.md
node "$A/atelier.mjs" state --fetch --pr <pr-url> > state.md
```

Reuse the thread's matching subscription or create one: [CI](./ready.md#wake-on-ci-instead-of-polling), `pr-comments` for reviews, and PR merge or queue events where supported.
Use one host-provided timeout wake at the saved deadline (30 minutes) where available; otherwise report that fallback requires a later invocation.
Immediately after subscribing, check the original wait condition once even if it settled before arming.
`--wake` updates the comment itself; fetch again before recording a stage.
Run `--wake` and `--upsert` for one PR in worktrees of the same clone: they share a per-PR lock under Git's common directory.
Independent clones and external edits can race after the comment reread; GitHub does not atomically check the expected body on write.
On `publisher busy`, fetch fresh state after the writer finishes instead of replaying a stale `--body-file`.
After a crash, remove the reported lock directory with `rmdir` only after confirming no publisher is active in any linked worktree.

1. `merged`: GitHub confirmed a merge without a recorded Atelier pass. Read `pipeline.mjs --pr <pr-url>` and follow pending main CI by merge SHA unless `--no-deliver`. Report the outcome without recording a gate pass, retrying merge, or starting a deploy or revert.
2. `ignore`, `wait`, `stop`, `superseded`, or read error: do no recovery work. A new head needs normal intake and fresh proof, never the old event. On error fetch again before resuming.
3. `recheck` or `fallback`: run only the named read-only check once, never enqueue or merge on that result. Keep normal CI and review resumes through `next` and all gates. For an escalated hold or stopped loop, report the changed evidence in observation mode and retain the user's `--retry` requirement. A wake never grants approval or overrides a user stop.

```text
✓ CI rerun completed → read ci-ran on the current head; stopped loop → report the result and preserve its cap.
✗ Late green event → reset stopped loops or resubmit a queued PR.
```

## Comment

`state.mjs` renders a title line, the status card for the last recorded stage, an action alert only when a person must act, a footer, and a collapsed `Run details` table.
A `needs-review`, `needs-decision`, or `user-requested` hold shows the calm blue `input` card (`needs your input`, paused and not broken) in place of the amber `hold` card; every other hold keeps the amber one.
Publish with `state.mjs --upsert`, which edits the one marked comment and keeps a person's checkmarks on unchanged tasks and unchanged code.
Checkboxes never set `human_verified`, clear a hold, or approve a merge.
A change to `card.mjs` or `mascot.mjs` re-renders the cards (`render-cards.mjs`, needs Chrome) and the [gallery](../scripts/fixtures/comments/README.md) (`gallery.mjs`) in the same commit.

```text
✗ gh pr comment <n> --body-file next.md            # a second comment; the next run reads the first
✓ state.mjs --upsert --pr <n> --body-file next.md
```

### Reasons

Write one clause per problem, separated by `; `, each naming what is wrong in words a reader can act on; the comment puts each clause on its own line.
A script's machine line (`CI_WAIT: …`, `APPROVAL_WAIT: …`, `PIPELINE: …`) stays one problem even when it contains `; `.
When a person's step is the only thing left, name it: `Approve rollout verification in the authorized environment`, not `Rollout blocked; do not merge`.

```text
✗ --reason "merge gate could not run, gh GraphQL is blocked (HTTP 403) and companions hold since review-loop hit its cap"
✓ --reason "merge gate could not run: gh GraphQL is blocked in this session (HTTP 403); review-loop hit its cap, so the last fixes are unreviewed"
```

## Checklist

The after-Build checklist ([`build.md`](./build.md)) runs before Build is recorded; `state.mjs --checkpoint` stores it in `<run dir>/checklist/<owner>-<repo>-<n>.json`.
Steps run in order: `companions` (stores the hand-back, holds across heads), `sentinel`, and `early-gate` (each holds only for its head).
`state.mjs --resume-step --pr <url> --head <sha>` prints `RESUME: none`, the first step not done, or `record`; `--aw-out <f>` writes the stored hand-back back out.

## Resume

`state.mjs --next --head <current head>` prints the stage to run:

| State | Next |
| --- | --- |
| no comment | `build`, or `ready` once Build is recorded `skipped` for an existing PR |
| a stage with no entry, or `refuse`, `hold`, or `failed` | that stage |
| an escalating hold recorded twice on the current head | `escalated`; the stage with `--retry` or on a new head |
| Merge `ask` | `merge`; `ready` when the head moved |
| Ready `proceed` on another head, or without `green` CI evidence on this head | `ready` |
| Merge `proceed` | `stop` |
