---
title: State — the stage machine lives in one sticky PR comment
impact: HIGH
tags: [atelier, state, resume, pr-comment]
---

# State

The run's state is one PR comment that starts with `<!-- atelier:v1 -->`, edited in place on every decision.
`scripts/state.mjs` is the only reader and writer of its format; never hand-edit the hidden state line.
**Why:** [`../references/design.md` § State in the PR](../references/design.md#state-in-the-pr).

## Shape

Per stage (`build`, `ready`, `merge`, and display-only `deliver`): `decision` (`proceed | skipped | refuse | hold | failed | ask`), `at` (ISO 8601), `sha` (head the stage ran on), `reason`.
A `hold` also carries `kind` ([Hold kinds](#hold-kinds)) and, from its second recording on one head, `repeat`.
Only Merge can be `ask`: the gate and the approval passed, and the repo or the run wants a person's go before the merge ([`stage-2-merge.md` § The go before a merge](./stage-2-merge.md#the-go-before-a-merge)).
A Ready `proceed` also carries `ci`: the `prepare` helper `ci-ran.mjs`'s verdict (`state`, `ran`, `head`, `reason`), passed as `--record … --ci-file ci.json`, and `threads`: `prepare`'s `threads.mjs` verdict (`state`, `head`, `count`, `reason`), passed as `--threads-file threads.json`, which must be `clear` at the recorded head.
`--record` refuses Ready `proceed` (exit 2) unless that verdict is `green` with `ran: true` at `--head`.
The preflight line is stored at the top level of the state by the first `--record … --preflight "<line>"` and kept by every later record.
A `human_verified` object (`by`, `sha`, `note`, `at`) is stored at the top level too, the same way: `state.mjs --human-verified --by "<who>" --head <sha> [--note "<text>"]` writes it (`--clear` removes it), independently of any stage, and `merge-gate.mjs` reads it to decide whether a user-visible diff still needs a flag (`rules/flag-policy.md` § Human-verified).
A Build `hold` for companions that did not run carries reason `skipped: <names>`, which `state.mjs --companions` prints.
A Ready `proceed` recorded with `--no-ci` stores `ci.no_ci: true` on `no checks reported` evidence; `--record` exits 2 when the repo (cwd, or `--repo-dir`) has a workflow on pull_request or push, or, with `--pr`, when that directory's `origin` is not the PR's repo, and `--next` accepts the entry as Ready evidence only with that flag.

A stage entry written with `--backfill` carries `backfilled: true`: Run details shows it as *reconstructed after the fact*, telemetry skips it, and `merge-gate.mjs` does not count a backfilled Ready as the live record (rules/stages.md, *Recording after the fact*).
`merge-gate.mjs --pr` reads the PR's atelier comment and refuses (`refused_by: state`) unless its Ready entry is a live `proceed` on the head the gate judges; offline modes skip that check.

```text
✗ node state.mjs --record --stage build --decision proceed --reason "Degraded: review-loop skipped"   # an unreviewed PR walks on
✓ node state.mjs --companions --aw-file aw.txt   # COMPANIONS: hold — skipped: review-loop → record Build hold with that reason
```

```text
✗ node state.mjs --record --stage ready --decision proceed --head b56dfb5 --reason "16 checks skipped on draft"
✓ node ci-ran.mjs --pr <pr-url> --head b56dfb5 > ci.json   # CI: not-run → record Ready hold instead
```

## Hold kinds

Every `hold` names what it waits on, from one closed list; `--record` refuses a hold with another kind or with none (exit 2).
A reason that starts with a script's own line, or with one of the fixed prefixes below, decides the kind itself: pass `--kind` only with a free-text reason, and a `--kind` that contradicts the line is refused.
**Why:** [`../references/design.md` § Typed holds and the go before a merge](../references/design.md#typed-holds-and-the-go-before-a-merge).

| Kind | The run waits on | A reason starting with this decides it | Escalates |
| --- | --- | --- | --- |
| `waiting-ci` | CI that is still running | `CI_WAIT: pending`, `CI: pending`, `MERGE_GATE: refuse — CI pending` | no |
| `waiting-approval` | an approval check that is still running | `APPROVAL_WAIT: pending` | no |
| `waiting-pipeline` | a pipeline, a fix or revert PR, or a rollout that is still running | `PIPELINE: pending`, `PIPELINE: cancelled`, `DEPLOY_STATUS: waiting`, `verifying`, `VERIFY: hold — verifying`, `fix PR <url>`, `revert PR <url>` | no |
| `waiting-check` | a repo check from `.agents/aw/atelier.yml` that printed `CHECK: hold` ([`repo-checks.md`](./repo-checks.md)) | `CHECKS: hold` | no |
| `policy` | a repo policy the run cannot meet by itself (a merge freeze, a change window) | none: pass `--kind policy` | yes |
| `needs-review` | a person's review | `APPROVAL_WAIT: manual`, `THREADS: open`, `review:` | yes |
| `needs-decision` | a person's decision | `skipped:`, `COMPANIONS: hold — skipped:`, `intake:`, `VERIFY: hold`, `verifying — … IN PROGRESS (hold)` (a rollout parked at a `hold_after` step), any other `MERGE_GATE: refuse` (a revert PR's gate), `PIPELINE: none`, `no pipeline run for`, `revert needs a human`, `APPROVAL_WAIT: moved`, `CHECKS: human` | yes |
| `blocked-env` | an environment the run cannot fix (no CI run, no sign-in, an expired secret) | `CI not run`, `CI_WAIT: not-run`, `CI: not-run`, `MERGE_GATE: refuse — CI not run`, `proof: sign-in` | yes |
| `user-requested` | the user's own word | `CI not run: draft` (`--keep-draft`) | no |

```text
✗ --decision hold --reason "waiting for a final look"                                    # refused: no kind, and the reason is no script line
✗ --decision hold --kind policy --reason "CI_WAIT: pending — l1 still running"           # refused: the line says waiting-ci
✓ --decision hold --reason "CI_WAIT: pending — l1 still running"                         # waiting-ci, from the line itself
✓ --decision hold --kind blocked-env --reason "the deploy secret expired: rotate DEPLOY_TOKEN"
```

No kind fits → the stage did not hold: record `failed` (it needs a fix) or `refuse` (the gate said no).
A stop the user asked for before the merge is never a hold: it is Merge `ask`.

**The same hold does not run a third time.**
A hold of the same kind recorded again on the same head counts up in `repeat`.
The count compares the kind and the head, never the reason's wording: a reworded reason is the same hold.
At `repeat: 2`, a kind that escalates makes `--next` print `escalated` instead of the stage: run no stage, and end the run with the hold's reason and `/atelier <pr-url> --retry` under `Needs you:`.
A new head returns the stage by itself; `--next --retry` returns it on the same head, and only the user passes `--retry`.
The user's `--accept-skip` or `--merge` on an escalated run is that word too: pass `--retry` to `--next` with it, because a waiver that cannot reach its stage waives nothing.

```text
✗ --next → escalated → run Ready once more "to see if it clears"     # the third identical run of a hold a person has to end
✓ --next → escalated → terminal contract, Needs you: <the hold's reason>; /atelier <pr-url> --retry once it is fixed
```

## Comment

`render()` writes, in order:

1. A title line: the mascot's face in the state's mood (`assets/mascot/<mood>.png`), a bold "Atelier" linked to the skill's [`README.md`](../README.md) (`README_URL`), and the state in a few words from `card.mjs`'s `verdict().title` ("Verified, merge next", "Held at Verify").
   It is plain bold text, not a heading, so it never outweighs the card or the action box.
2. The status card, its stages titled by `card.mjs`'s `STAGE_TITLE` ("Build & review", "Verify", "Merge", "Deliver"); the stored stage keys stay `build`, `ready`, `merge`, and `deliver`, so `--next`, `--record`, and old comments are unchanged: `assets/cards/<build>-<ready>-<merge>-<deliver>-<light|dark>.png` in a `<picture>` at `width="700"` (its design width; GitHub caps it at the comment width on narrow screens), picked by `card.mjs` from the last recorded stage (`state.stage`), linked from `main` on `raw.githubusercontent.com`.
   The card is the pipeline alone on a transparent background: one node per stage with its icon, a status badge, the stage name, and a status word, so the state never rests on colour alone.
   Nothing run-specific goes in the card: one PNG serves every PR in that state, so the head and the time stay text.
3. The action, only when a person must act: one GitHub alert, `[!CAUTION]` after `failed` or `refuse`, `[!WARNING]` after an environment or machine hold, and `[!NOTE]` after a `needs-review`, `needs-decision`, or `user-requested` hold or Merge `ask`.
   A human handoff titles the comment `<Stage> needs your input`, omits the amber held card, and lists each action as `- [ ]`.
   Keep the stored decision and merge gate unchanged; a human handoff pauses automation without claiming either broken code or permission to merge.
   A `hold` names its kind and what to do about it; a stop at Verify or Merge adds `Passed at <sha>:` with whichever of CI, review threads, and proof passed on that head, and a `policy` hold with none of the three open, says only a policy threshold is open.
   An escalated hold says how often it was held and shows the command with `--retry`; Merge `ask` says the gate passed and shows the command with `--merge`.
   A run that is moving on or done shows no alert, since the title and card already say so; its `**Next:**` or `**Done:**` line opens Run details.
   A stop leads with a bold `<Stage> <outcome>: <reason>.`, or `<Stage> <outcome>: fix N things, then re-run.` and one numbered line per problem when the reason holds several, then the re-run command on its own fenced line with the PR's URL.
   Preflight never shows above the footer: a gap that caused the stop is already a problem in the reason (Step 0's preflight table puts it there), and any other gap is in Run details.
4. A footer: the head and `<relative-time>`, which GitHub shows as "2 minutes ago".
5. `Run details`, collapsed: one row per stage with `<relative-time>`, the `**Next:**` or `**Done:**` line, the CI evidence, the review-threads evidence, the human-verified line (when one is recorded), the preflight line, and the re-run command.

### Reasons

Write a recorded reason as one clause per problem, separated by `; `, each naming what is wrong in words a reader can act on; the comment turns each clause into its own line.
A script's machine line (`CI_WAIT: …`, `APPROVAL_WAIT: …`, `PIPELINE: …`) stays one problem: its own `; ` joins parts of one result.
Name the human prerequisite when it is the only remaining action: `Approve rollout verification in the authorized environment`, rather than `Rollout blocked; do not merge`.
Publish with `state.mjs --upsert` so the live comment's manual checkmarks survive unchanged tasks on unchanged code.
Changed task text or code resets the checkbox; missing Git objects reset it too.
Checkboxes never set `human_verified`, clear a hold, or approve a merge.

```text
✗ --reason "merge gate could not run, gh GraphQL is blocked (HTTP 403) and companions hold since review-loop hit its cap"
✓ --reason "merge gate could not run: gh GraphQL is blocked in this session (HTTP 403); review-loop hit its cap, so the last fixes are unreviewed"
```

`--record` refuses a stage and decision pair `card.mjs` has no card for (`ENDINGS`), and `--stage deliver` before a merge recorded `proceed`.
A change to `card.mjs` or `mascot.mjs` re-renders the cards (`render-cards.mjs`, needs Chrome) and the [gallery](../scripts/fixtures/comments/README.md) (`gallery.mjs`) in the same commit.

```text
✗ edit card.mjs, commit                         # comments link cards that no longer match the code
✓ node render-cards.mjs && node gallery.mjs      # gallery.mjs --self-test fails on a stale README or a missing card
```

## Checklist

The after-Build checklist (rules/stage-0-build.md § After Build returns) runs before Build is recorded, so it has no comment to live in; `state.mjs --checkpoint` writes it to `<run dir>/checklist/<owner>-<repo>-<n>.json`, beside the telemetry ledger.
Steps run in order: `companions` (stores aw's hand-back, holds across heads), `sentinel`, and `early-gate` (each holds only for the head it ran on).
`state.mjs --resume-step --pr <url> --head <sha>` prints `RESUME: none` (no checkpoint), the first step not done, or `record` (every step done on this head); `--aw-out <f>` writes the stored hand-back back out.

```text
✗ /atelier <pr-url> on a PR whose run died after the companions check → Build skipped (existing PR)   # sentinel and early gate never ran
✓ /atelier <pr-url> → state.mjs --resume-step → RESUME: sentinel → Build resumes at step 3 with aw.txt
```

## Resume

`state.mjs --next --head <current head>` returns the stage to run:

| State | Next |
| --- | --- |
| no comment | `build` (or `ready` once Build is recorded `skipped` for an existing PR) |
| a stage with no entry, or `refuse` / `hold` / `failed` | that stage |
| a `hold` of an escalating [kind](#hold-kinds) recorded twice on the current head | `escalated`; the stage with `--retry`, or on a new head |
| merge `ask` | `merge`; `ready` when the head moved |
| Ready `proceed` on a head other than the current one, merge not done | `ready` |
| Ready `proceed` with no `ci` evidence, or evidence that is not `green` on the current head | `ready` |
| merge `proceed` | `stop` |

```text
✗ head moved after Ready (a review fix was pushed) → run the merge gate on the old Ready result
✓ state.mjs --next --head <new sha> → ready → prepare runs again on the new head
```

```text
✗ gh pr comment <n> --body-file next.md          # a second comment; the next run reads the first
✓ state.mjs --upsert --pr <n> --body-file next.md  # edits the one marked comment
```
