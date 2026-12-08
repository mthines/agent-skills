---
title: Merge gate — green CI, proven criteria, a flag (or a classed no-flag marker) for a one-way door, and a contract or opt-out for every diff to a hosted service
impact: HIGH
tags: [atelier, merge, gate, deployment-verify, ui, reversibility]
---

# Merge gate

Run `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/merge-gate.mjs" --pr <pr-url>` in the merge stage, on the current head, immediately before `prepare --merge`; its exit code is the decision.
The merge stage saves that output as `gate.json` ([`stages.md`](./stages.md)), replacing Build's early-gate file, and runs it again on every new head.
After Build, run it with `--early`: the contract half, and the proof half without `--proven` (the report must exist in its template shape), but no CI read, since CI on a fresh draft has not run.
A missing report is then caught while Build can still fix it, by one `aw-verify` run, instead of at Ready after CI and review.
`--contract-only` judges the contract half alone; only the decision log's `user_visible` fill uses it.
**Why:** [`../references/design.md` § The merge gate](../references/design.md#the-merge-gate).

Once the contract half passes, CI decides: unless `--early` or `--contract-only`, the gate reads the head's checks through `prepare`'s `scripts/ci-ran.mjs` and refuses (exit 1) on anything but `CI: green` — `not-run` (every required check, or with none required every GitHub Actions run, skipped or absent; an external status counts only when required), `pending`, or `red`.
One `not-run` passes: `no checks reported` in a repo whose `--repo-dir` has no workflow on pull_request, push, or merge_group (`preflight.mjs` `repoHasCi()`); the reason then ends `no CI in this repo`, and the JSON's `ci.no_ci` is `true`.
The directory must be the PR's repository: under `--pr`, the directory's `origin` must name the PR's repo, and offline only an explicit `--repo-dir` counts; otherwise `no checks reported` refuses on `ci` as before.
A repo that has such a workflow and reports no checks (a path filter, a broken trigger) is still refused.
Once CI is green, review threads decide: unless `--early` or `--contract-only`, the gate reads the head's review threads through `prepare`'s `scripts/threads.mjs` (offline: `--threads-file <json>`, a saved response of its query) and refuses with `refused_by: threads` on any unresolved thread, outdated or not, or on threads read at another head (`pending`).
Bot comments land after Ready, so this half catches what Ready's `prepare` run could not see.
Once threads are clear, proof decides — but only when this repo has proof configured at all (`proofRequired()`): `.agents/aw/environments.yml` exists (aw-verify is set up, aw-verify's own rule in `rules/config.md`), or `.agents/aw/atelier.yml` sets `stages.ready.proof: always`; an explicit `never` turns it off even with `environments.yml` present (with no `atelier.yml`, the legacy `.agents/aw/merge.yml` `stage_requirements.proof` says the same).
A repo with neither carries no criteria format and no stack to verify against, so the gate never invents the requirement: the JSON's `proof_required` is `false`, `proof` reads `"not required (not configured for this repo)"`, and the half never refuses — this is not a gap in the repo's setup, it is the repo's own choice not to configure one, and the PR's atelier report says so plainly (not run) rather than treating it as blocked or holding one of atelier's own excuses for skipping it (`rules/flag-policy.md` is the same model already in use for the flag requirement).
With proof configured (`proof_required: true`, the default once `environments.yml` exists), unless `--contract-only` the gate runs `aw-verify`'s own end-of-run gate (`checkReport()` and `provenProblems()` from `scripts/verify-comment.mjs`, what `verify-comment.mjs --pr <pr> --check --proven` prints) over the PR body and comments, with `--ui` when the diff is user-visible, and refuses on any problem: no `intent` region, a criterion still `⬜` or without a Proof cell, no `aggregate` in `report.md.template`'s shape, a UI diff with no `ui-verify` spec block, a criterion marked `❌`, or a `❌ Not verified` / `⛔ Blocked` verdict.
Last, under `--pr` (not `--early`, `--contract-only`, or the offline modes), the record decides: the PR's atelier comment must hold a live Ready `proceed` on the head the gate judged (`readyRecordProblem()`), and a missing comment, a Ready on another head, or a `--backfill` entry refuses with `refused_by: state`.
The JSON's `refused_by` names which half refused (`contract`, `ci`, `threads`, `proof`, or `state`); a `pending` refusal is first waited out with `scripts/ci-wait.mjs` (rules/stage-1-ready.md, *Waiting for CI*) and the gate runs again once; every other `ci` refusal, and a wait that ends `pending`, is recorded on Ready, not Merge (`hold` for `not-run` or `pending`, `failed` for `red`), and so are a `threads` refusal and a `proof` refusal (`failed`; a thread only a human can answer is `hold` with `Needs you: <thread link>`), so the next run re-runs Ready (`prepare`, whose `implement-suggestion --resolve-all` resolves the threads, then the proof step's `aw-verify`) instead of refusing at Merge again.
A passing gate is not an approval: the merge stage then runs `scripts/approval-wait.mjs` (rules/stage-2-merge.md, *Waiting for approval*) and merges only when the review the repo requires is given, by a person or by the automatic check `.agents/aw/atelier.yml` `stages.merge.approval.wait_for` names, and only when no `human:` rule still needs a person ([`repo-checks.md`](./repo-checks.md#human-rules)); otherwise it records Merge `hold` for a person.
Offline (`--files … --body-file …`) it needs `--rollup-file <json>` (a saved response of `ci-ran.mjs`'s query), `--early`, or `--contract-only`; a user-visible diff with an `atelier:no-flag` marker also needs `--files-json <gh pr view --json files>` (without it the diff's size is unknown and the marker is refused); the proof half reads the body file, plus `--comments-file <json array of bodies>` when the report is a comment.

```text
✗ Ready proceed in the state comment → skip the CI read → prepare --merge on a head whose checks all skipped
✓ MERGE_GATE: refuse — CI not run at b56dfb5: every required check skipped (4)
```

```text
✗ docs-only diff, CI green, no verify report → merge                 # nothing shows the criteria hold
✓ MERGE_GATE: refuse — no proof the criteria hold: no intent region: publish the criteria (intent.md § Step 6) (+1 more)
```

A refusal is never judged against the user's instruction: "ship it" never covers running `aw-verify` as optional, calling it disproportionate, or substituting a manual browser or Storybook check and recording the stage as if that satisfied the gate.
The refusal's `how` line names the one remedy (almost always one `aw-verify` mode); that is what runs next, and nothing else counts as having run it.
`gh pr merge`, GitHub's merge queue, and any repo auto-merge setting are never used ahead of a passing gate on the live head — not to hold a queue slot, not because CI and review already look clean, and not after the gate refuses once, since a merge already enqueued before the gate ran is not a merge the gate approved.
When the remedy itself cannot run (no preview environment, no browser, no telemetry backend reachable), first try the owning skill's own setup (`aw-verify`'s `setup`, `deployment-verify`'s `setup`) in this same session; only once that setup itself fails does the run stop, recording the blocked stage `hold` (`--kind blocked-env`) or `failed` with the real reason and never merging past it.

## Contract half

The diff, the body, and the repo decide the contract half.
A repo is **hosted** when `.agents/aw/release.yml` loads a `production` environment whose `deploy.detect` is set and is not `manual`: there is a deployed service `deployment-verify` can watch, and Deliver [verifies](./stage-3-deliver.md#verify) every no-flag change on it.

| Diff | PR body | Exit | Decision |
| --- | --- | --- | --- |
| not user-visible, no one-way-door trigger, repo not hosted (`detect: manual`, no `release.yml`) | anything | 0 | `pass` |
| not user-visible, a `flag-contained` or `outward`-tier trigger hits (a flag-contained additive migration, an always-flag path) | a valid flag contract, or a live human-verified signal | 0 | `pass`, `not user-visible, behind flag <flag>` or `not user-visible, human-verified by <name> …` |
| not user-visible, a mechanical `outward` trigger hits (an outward-effect path), with **no** `atelier:one-way` marker | anything | 0 | `pass`, `not user-visible, ships flag-off (outward side effect): <trigger>` — the flip, not the merge, is what still needs a human |
| not user-visible, an `irreversible`-tier trigger hits (a destructive/unclassifiable migration, a schema/contract file, an auth/billing/permissions path, a removed/reshaped route, an API route removed, or an `atelier:one-way[:irreversible]` marker) | a live human-verified signal (a flag alone is never enough for this tier) | 0 | `pass`, `not user-visible, human-verified by <name> …` |
| not user-visible, a `flag-contained`/`outward`/`irreversible` trigger hits, or an author-declared marker hits at any tier | no human-verified signal, and (for `irreversible`) no flag either | 1 | `refuse`, `not user-visible, but a[n irreversible] one-way door: <trigger>`, naming the flag and/or human-verified ways through |
| not user-visible, hosted | a valid `deployment-verify:v1` contract, with a `flag` or without one (measured before/after the deploy) | 0 | `pass` |
| not user-visible, hosted | no contract and `<!-- deployment-verify:none — <reason> -->` with a non-empty reason | 0 | `pass`, the reason quoted |
| not user-visible, hosted | neither, an opt-out with no reason, or a contract `deployment-verify` would refuse | 1 | `refuse`, naming both fixes |
| user-visible | a valid `deployment-verify:v1` contract with `flag.key` whose `flag.provider` `release.yml` declares, and the diff's hard triggers are not `irreversible` | 0 | `pass`, `door.tier` at least `one-way-flag-contained` (a stronger trigger such as `outward` still outranks that floor) |
| user-visible | a contract with `flag.key` and no provider to step it (no `release.yml`, `providers: []`, or no `flag.provider`), triggers not `irreversible` | 0 | `pass` + `warning: deployment-verify cannot step this flag here: no provider; a human flips it` |
| user-visible | a valid flag contract, but the diff's hard triggers are `irreversible` (a destructive migration, a schema/contract file, auth/billing/permissions, a removed route) | 1 | `refuse`, `behind flag <flag>, but an irreversible one-way door needs a human's recorded approval whatever flag it carries` — the flag never clears this tier alone |
| user-visible, a live [human-verified signal](./flag-policy.md#human-verified) on the PR's atelier comment, not hosted | anything (a flag contract, a marker, or neither) | 0 | `pass`, ignoring every trigger, its tier, and `require_flag`; a flag contract already present gets a warning offering to remove it |
| user-visible, a live human-verified signal, hosted | a valid before/after `deployment-verify:v1` contract (no `flag`), or a flag contract | 0 | `pass`, `verified on the deploy` or behind the flag |
| user-visible, a live human-verified signal, hosted | neither | 1 | `refuse`, asking for the before/after contract: a human's review is not Deliver's post-deploy watch |
| user-visible, a mechanical `outward`-tier trigger, no author marker, no flag contract | anything | 0 | `pass`, `ships flag-off (outward side effect): <trigger>`, no no-flag marker needed |
| user-visible, an `atelier:one-way` marker (any tier), a `flag-contained`/`irreversible` mechanical trigger, or `flag_policy.require_flag: always` | no flag contract (none, one that does not parse, one with no `flag`, a `flag.provider` that a non-empty `providers` list lacks (a typo), or any other `deployment-verify` refusal); a marker never changes this | 1 | `refuse`, naming the trigger and, for `irreversible`, asking for a human's word instead of a flag |
| user-visible, only a size trigger hits (over `max_unflagged_lines`/`max_new_ui_files`, nothing else) | no flag contract, a before/after contract whose `root_spans` names at least one span, or a live human-verified signal | 0 | `pass`, `no flag (<class>): <why>; large, but cleared by …` ([Large two-way doors](./flag-policy.md#large-two-way-doors)) |
| user-visible, only a size trigger hits | no flag contract, no contract naming a span, and no live human-verified signal | 1 | `refuse`, `a flag is required: <size trigger>`, or (with a no-flag marker present) `large, but cleared by evidence — only the atelier:no-flag marker is missing`, naming the bypass that would apply |
| user-visible, no trigger | no flag contract (none, one that does not parse, one with no `flag`, a `flag.provider` that a non-empty `providers` list lacks (a typo), or any other `deployment-verify` refusal) and no `atelier:no-flag` marker | 1 | `refuse`, naming both ways through |
| user-visible, no trigger, hosted | a valid `atelier:no-flag` marker and a valid `deployment-verify:v1` contract with no `flag` | 0 | `pass`, `no flag (<class>): <why>; verified on the deploy` |
| user-visible, no trigger, not hosted | a valid `atelier:no-flag` marker | 0 | `pass` + `warning: no deploy verify runs here: nothing watches this change after the merge` |
| user-visible, no trigger, hosted | a valid marker and no valid before/after contract | 1 | `refuse`, asking for the before/after contract |
| user-visible, no trigger | a marker with no class, a class `flag_policy.classes` narrowed out (only when that key is set), no reason, or `already-flagged` with no flag; or a diff whose size is unknown (no file list) | 1 | `refuse` |
| — | — | 2 | error: record `failed`, never merge |

1. **User-visible** is `ui-verify`'s `scripts/is-ui-diff.mjs` answer, run by path, with the repo's `.agents/aw/ui.yml` surface when it has one (run the gate from the repo root, or pass `--repo-dir`).
   Reversibility, not user-visibility, decides the door ([flag policy](./flag-policy.md)): hard triggers run on **every** diff, UI or not, from the file list and, for a migration, its content (`--repo-dir`); the limits and globs come from `flag_policy` in `.agents/aw/merge.yml`.
   A blocking trigger refuses whatever the marker says; with none (or only a bypassed size trigger, or a free mechanical `outward` one), the gate reads the no-flag marker instead, whose class is open unless `flag_policy.classes` narrows it.
   The JSON gains `flag_triggers` (`[]` none, `null` unknown), `trigger_kinds` (which rules fired, e.g. `"route,size_lines"`, deduped in first-hit order; `null` when none), `ui_lines`/`story_lines` (the matched-UI-diff line count, split into production UI vs. Storybook lines by path, of which only `ui_lines` counts against the size limit; both `null` with no stats to measure from), `no_flag_class` (set only when a marker let a user-visible diff through), and `door` (`{ tier, why }`, read off the contract half's own verdict — [flag policy](./flag-policy.md#explain-the-door-decision)).
2. **The contract** is the block `deployment-verify` reads, parsed by its own `parseContract()` and checked by its own `validateContract()`, against `.agents/aw/release.yml` when it exists; its format is `deployment-verify`'s `rules/contract.md`.
   With no matching provider, `cohort` is not required: only a provider splits traffic on it.
3. On a refusal, print the gate's how-to lines verbatim under `Needs you:`; they name a provider only when `release.yml` declares one.
4. On a pass with a `warning:`, carry the warning into the stage reason and the Step 4 `Needs you:` line.
5. **Live** means the signal's head is the diff's current one, or the diff since then touches no UI file (the same staleness test the verify report's `media:unchanged-since` applies to a screenshot — [flag policy](./flag-policy.md#human-verified)); a stale signal is read as absent, and the refusal names it and why.
   The JSON gains `human_verified` (`null` when none was recorded, else `{by, sha, note, valid}` plus `stale` on a stale one).
```text
✗ src/components/Header.tsx changed, PR body has a contract with no "flag"   → merge
✓ MERGE_GATE: refuse — user-visible diff, the deployment-verify:v1 contract names no flag
```

```text
✗ docs/guide.md only, no contract, repo not hosted → refuse
✓ MERGE_GATE: pass — not user-visible — no UI file in the diff
```

The opt-out is the author's word that nothing deployed can change: docs, CI config, a skill file. It never passes a user-visible diff, which needs a flag or a classed `atelier:no-flag` marker.

```text
✗ hosted repo, worker change, no contract → merge          # Deliver has nothing to verify the deploy against
✓ MERGE_GATE: refuse — hosted production service, neither a deployment-verify:v1 contract nor a deployment-verify:none marker in the PR body
✓ hosted repo, README only, <!-- deployment-verify:none — docs only, nothing deploys --> → MERGE_GATE: pass — deploys nothing to verify: docs only, nothing deploys
✗ <!-- deployment-verify:none — -->                          # refuse: an opt-out says why
```

```text
✗ release.yml has providers: [] → refuse, "add \"provider\": \"<release.yml provider>\""   # no provider exists to add
✓ MERGE_GATE: pass — user-visible, behind flag newHeader; deployment-verify cannot step this flag here: no provider; a human flips it
```
