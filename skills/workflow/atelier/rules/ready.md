---
title: Ready — draft review, undraft, review, CI evidence, repo checks, proof
impact: HIGH
tags: [atelier, ready, review-loop, ci, proof]
---

# Ready

Load this file when the Ready stage runs.
Order: [orb preview](./orb-preview.md#when-it-runs) → [draft review](#draft-review), while the draft's CI runs → [undraft](#after-undrafting) → `Skill("prepare", "<pr-url> --single --no-threads")` → [review](#review) → [CI evidence](#ci-evidence) → [`ready.after-review` checks](#repo-checks) → [proof](#proof) → `ready.after-proof` checks → [decide](#decide).
`$A` is the scripts dir ([`step0.md`](./step0.md)).

## Decide

Pass every failing line to [`atelier.mjs next --failure-line`](./loops.md#ask-the-driver) before recording: `NEXT: loop …` runs the stage it names, `NEEDS_YOU:` or `HOLD:` records the hold.

| Outcome line | Decision | Reason |
| --- | --- | --- |
| `prepare` green, review `all-threads-resolved` or `already-reviewed`, `CI: green`, `THREADS: clear`, `PROOF: ok` (or proof not required), `CHECKS: pass` | `proceed` with `--head "$SHA" --ci-file ci.json --threads-file threads.json` | — |
| `CI: not-run — … no checks reported` in a repo with no CI | `proceed --no-ci` ([No CI](#no-ci)) | `no CI in this repo` |
| `--keep-draft`, and `ready-reviews.mjs` exits 1 with `external review waits for a ready-for-review PR` | `hold` | `CI not run: draft — external review waits for a ready-for-review PR` |
| any other `CI: not-run` | `hold` | its `CI not run …` text; under `--keep-draft` prefixed `CI not run: draft — ` |
| `CI: pending` | [wait](#waiting-for-ci); `hold` only if still pending | the `CI_WAIT:` line |
| `CI: red` | [`ci-red` hold](#red-ci-is-a-snapshot) | that line |
| `prepare` blocked | `failed` | that line |
| review `Stop reason: ci-red` | [`ci-red` hold](#red-ci-is-a-snapshot) | the `CI: red — …` line from `ci-ran.mjs` |
| review stopped any other way | `hold` | `review: <the line>` |
| `EXTERNAL_REVIEW: pending` | `hold` | that line; resume when the reviewer posts |
| `THREADS: open` | `hold` | that line, `Needs you: <thread links>` |
| `PROOF: fail` | `failed` | that line |
| `PROOF: incomplete` or `PROOF: human` | `hold` | that line |
| `CHECKS:` not `pass` | as [repo-checks.md](./repo-checks.md#what-the-result-does) says | its line |

## Draft review

Runs while the PR is a draft, before anything undrafts it: Build's push already started CI, so the review overlaps it wherever CI runs on drafts.
Skip it on a PR that is already ready for review (`gh pr view <pr-url> --json isDraft -q .isDraft` prints `false`); the [review](#review) step below covers it.
**Why:** a reviewer that runs once, when the PR leaves draft, would spend its one review on unreviewed code ([design](../references/design.md#review-before-undraft)).

1. `Skill("review-loop", "<pr-url> --no-ci [--cap <n>]")` at the top level of the session, never with `--external-ready`, `--force`, or `--merge`.
   The ordinary reviewer runs even when `stages.ready.review_sources` is configured: those reviewers wait for the undraft.
   `--no-ci` leaves CI to the steps below.
2. Read its `Stop reason:` line with the [review](#review) table, except `ci-red`, which `--no-ci` never returns.
3. Read the head again: `SHA=$(gh pr view <pr-url> --json headRefOid -q .headRefOid)`.
   When the loop pushed a fix, its checks may not exist yet: run the registration poll (`skills/delivery/create-pr/rules/registration-poll.md`) once before the evidence in step 4, so a repo whose CI runs on drafts is not read as one whose CI skips them.
   `registered` or `no-ci` → step 4 (the evidence then reads `not-run` for `no-ci`); `tooling-failure` → `hold`, `Needs you: fix-env — <the poll's error>`.
4. Run the [CI evidence](#ci-evidence) command on that head. `CI: red` → `Skill("prepare", "<pr-url> --single --no-threads")` on the draft, then step 1 once more on its new head; go on to [After undrafting](#after-undrafting) either way.
   Any other state goes straight there.

```text
✗ gh pr ready; review-loop        # a once-per-PR reviewer reads the code before the review fixes
✓ review-loop on the draft → fixes pushed → CI evidence at the new head → gh pr ready
```

## After undrafting

Run the [CI evidence](#ci-evidence) command at the head the [draft review](#draft-review) ended on, before `gh pr ready`; a head that moved since needs the command again.
`CI: green`, `red`, or `pending` → CI already ran on the draft: undraft, then go to `prepare` (`prepare` waits out `pending`; the CI evidence after the review reads the latest head again).
`CI: not-run` → after `gh pr ready`, re-read `gh pr checks <pr-url> --json name,state,startedAt` until a check started after the undraft, then [wait for CI](#waiting-for-ci), then `prepare`.
No new check within 5 minutes → `hold`, reason `CI not run: no checks started after undraft`.

```text
✗ gh pr ready; prepare        # reads the draft's skipped checks as Already green
✓ gh pr ready; a check started after the undraft; wait for CI; prepare
```

## Review

The review runs after `prepare` and before the proof, so every commit Ready pushes is reviewed and the proof sees the final head.
On a PR the [draft review](#draft-review) already reviewed, `review-loop` stops `already-reviewed` on an unmoved head and reviews only what `prepare` pushed since.
**Why:** atelier merges without a person reading the diff.

1. `stages.ready.review_sources` configured → `Skill("review-loop", "<pr-url> --external-ready [--cap <n>] --max-wait <minutes>")`, even on an unchanged head; pass its receipt to the Ready record with `--review-receipt`.
2. Otherwise → `Skill("review-loop", "<pr-url> [--cap <n>]")` at the top level of the session, never with `--force` or `--merge`.
3. Read its `Stop reason:` line:

| Line | Do |
| --- | --- |
| `all-threads-resolved`, `already-reviewed` | continue |
| `ci-red` | read CI again with `ci-ran.mjs`, then a [`ci-red` hold](#red-ci-is-a-snapshot) with its `CI: red — …` line |
| `cap-reached`, `no-progress` | `next --failure-line "review: <the line>"`; a stop → `hold`, `Needs you: resolve the open threads on <pr-url>, then /atelier <pr-url> --retry` |
| `skipped (nested dispatch …)` | `hold`, `Needs you: run /atelier <pr-url> at the top level of a session` |
| anything else | `hold`, reason `review: <the line>`, `Needs you: <the line>` |

## CI evidence

`prepare` always runs, even on green CI: it resolves conflicts and red CI. It skips review threads (`--no-threads`), because the [review](#review) step's `review-loop` applies and resolves them, so each thread is applied once.
After it returns, re-read the head and keep both outputs as evidence:

```bash
SHA=$(gh pr view <pr-url> --json headRefOid -q .headRefOid)
node "${PREPARE_DIR:-$HOME/.claude/skills/prepare}/scripts/ci-ran.mjs" --pr <pr-url> --head "$SHA" > ci.json; tail -1 ci.json
node "${PREPARE_DIR:-$HOME/.claude/skills/prepare}/scripts/threads.mjs" --pr <pr-url> --head "$SHA" > threads.json; tail -1 threads.json
```

Only `CI: green` and `THREADS: clear` allow `proceed`.
"CI ran" means a required check, or with none required a GitHub Actions run, completed without being skipped; an external status counts only when required.

```text
✗ 16 checks SKIPPED, 2 Vercel statuses SUCCESS → proceed
✓ CI: not-run — CI not run at b56dfb5: every required check skipped (4) → hold
```

## Scoped checks

A repo can scope an external check, such as a Vercel preview, to the paths it builds, in `.agents/aw/atelier.yml`:

```yaml
stages:
  ready:
    ci:
      scoped_checks:
        - name: "^Vercel"          # case-insensitive regex on the check or status name
          paths: ["apps/web/**", "package.json"]
          why: "Vercel builds only the web app"
          # type: status         # status (default) | check_run, for an integration that reports a check run (Netlify)
```

`ci-ran.mjs`, and so `ci-wait.mjs`, `prepare`, the merge gate, and `review-loop`, set a check aside only when it is not required, is not a GitHub Actions run, and no changed file matches the rule's `paths`.
When a changed file matches, or the changed files cannot be read at the head, or the PR changes `.agents/aw/`, the check must have passed as the rule's `type`: a commit status of that name (the default), or with `type: check_run` a non-Actions check run of that name.
A missing, skipped, stale, failing, or pending one is not green, and a context of the other kind, such as a sibling check run from the same app, does not stand in for it, so name it exactly (`^Vercel$`).
The `not-run` reason says what it needs (`no passing <name> commit status|check run`) and what it found instead.
The policy belongs to the checkout's own repo (its origin remote); for a PR in another repo every scoped check applies.
The set-aside checks appear as `scoped_out` in `ci.json` and in the `CI:` reason.
Never record Ready `proceed` from a CI line you scoped by hand; the evidence is `ci.json` from the script.

```text
✗ server-only PR, Vercel FAILURE → proceed after reading `gh pr checks` yourself
✓ ci-ran.mjs prints CI: green — … ignored, outside the paths they are scoped to: Vercel
```

## No CI

When preflight's `ci` row is a gap and `ci-ran.mjs` prints `CI: not-run — CI not run at <sha>: no checks reported`, skip the undraft wait and record:

```bash
node "$A/atelier.mjs" state --record --stage ready --decision proceed --head "$SHA" --ci-file ci.json --threads-file threads.json --no-ci --reason "no CI in this repo" --pr <pr-url> --body-file state.md > next.md
```

`--no-ci` exits 2 when the repo has a workflow on pull_request or push, or is not a clone of the PR's repo.

## Waiting for CI

```bash
node "$A/telemetry.mjs" wait ci -- node "$A/ci-wait.mjs" --pr <pr-url> --head "$SHA" --max-wait <minutes> --out ci.json; tail -1 ci.json
```

`--max-wait` defaults to 5; never raise it instead of [subscribing](#wake-on-ci-instead-of-polling).

| Exit | Last line | Do |
| --- | --- | --- |
| 0 | `CI_WAIT: green` | carry on with `--ci-file ci.json`, or run the gate again before a merge |
| 1 | `CI_WAIT: red` | the `CI: red — …` line through `next --failure-line`; a stop → [`ci-red` hold](#red-ci-is-a-snapshot) |
| 1 | `CI_WAIT: not-run` | `hold`, reason = its `CI not run …` text |
| 3 | `CI_WAIT: pending` | `hold`, reason = that line, then [subscribe](#wake-on-ci-instead-of-polling) |
| 4 | `CI_WAIT: moved` | read the head again and re-run the stage on it |
| 2 | stderr | `failed`, reason = stderr |

### Red CI is a snapshot

CI changes without atelier (a re-run, a flaky job, a fix someone else pushes), so red CI is never Ready's own `failed`.
Pass the `CI: red — …` line to `next --failure-line`: `NEXT: loop ready.ci-red` runs Ready again (prepare fixes CI); `NEEDS_YOU: decide — loop ready.ci-red stopped …` or a red CI the run cannot fix records `hold` with that line as the reason.
`state.mjs` gives it kind `ci-red`, which never escalates, refuses `failed` or `refuse` with a red-CI reason, and stamps the comment with the commit CI was read at and a link to the PR's live checks.
Then [subscribe to CI](#wake-on-ci-instead-of-polling) on that head, so the thread resumes and rewrites the comment once CI finishes.
The merge gate still reads CI live and refuses on red.

```text
✗ CI: red — 1 failing: l1 → --record --stage ready --decision failed   # the comment stays red after CI goes green
✓ CI: red — 1 failing: l1 → next → NEEDS_YOU … ready.ci-red stopped → --decision hold --reason "<that line>" → subscribe to CI at <sha>
```

### Wake on CI instead of polling

On `CI_WAIT: pending` or `ci-red`, record the hold and [reconcile the wait](./state.md#reconcile-a-wake) around this exact-head subscription:

```text
BRANCH=$(gh pr view <pr-url> --json headRefName -q .headRefName)
amp.create_github_subscription({ title: "CI for <sha>", repository: "<owner>/<name>", filter_kind: "ci", commit_sha: "<sha>", branch: "<BRANCH>", automatic: true })
```

| Subscription | `Needs you:` |
| --- | --- |
| call returned | `nothing — this thread resumes itself once CI finishes at <sha>` |
| call threw, or no such tool | `re-run /atelier <pr-url> when CI finishes` |

## Repo checks

Run `node "$A/atelier.mjs" config --run --at ready.after-review --pr <pr-url>` after `THREADS: clear`, and `--at ready.after-proof` after `PROOF: ok` ([`repo-checks.md`](./repo-checks.md)).
Only `CHECKS: pass` lets Ready go on.

## Suite failures and the baseline

When a suite fails in Ready and `preflight.baseline` is configured, compare the same setup, command, selection, and failure parser on the current base and head.
Use saved output only from that exact head run; otherwise prepare the head identically and use `--run`.
Read individual results even on exit zero. Report advisory base failures separately; a required red check still blocks, even when every failure predates the PR.

```bash
node "$A/atelier.mjs" baseline --compare --base origin/<base> --output-file <the suite's saved output>   # or --run in the PR's checkout
```

| Last line | Do |
| --- | --- |
| `BASELINE: pre-existing — …` | cite the line: the failure is on the base too; never fix it in this PR, never call it this PR's regression |
| `BASELINE: introduced — …` | the new ids are this PR's: fix them through the normal loop |
| `BASELINE: unknown — …` | the suite crashed or `failure_pattern` matched nothing, so nothing is classified: fix the run or the `failure_pattern`, then compare again; never treat it as this PR's failures, never as clean |
| `BASELINE: missing — …` | run `baseline --record --base origin/<base>` once, then compare again |
| `BASELINE: none`, `clean` | nothing to classify |

```text
✗ 24 UI tests fail → "probably flaky on main" → waive
✓ 24 fail → BASELINE: pre-existing — 24 failing, all also failing on 1a2b3c4 → cite it; nothing to fix here
```

## Rollback

Run only when the PR body has a `rollback:v1` region ([`rollback.md`](./rollback.md#how-it-is-tested)).
`prepare` and the review fixes move the head, so run the test again on the head Ready ends on, after `prepare` and before the proof check:

```bash
node "$A/atelier.mjs" rollback --run --pr <pr-url> --head <sha> --repo-dir <the PR's checkout at <sha>>   # ROLLBACK: test passed | failed (exit <n>)
```

`test failed` → Ready `failed`, reason = the line, `Needs you:` the failing plan; never edit the plan to pass.
Exit 2 because the checkout is not at `--head` or has uncommitted changes → Ready `failed`, reason = its stderr; check out the head, then run Ready again.
Exit 2 because no test is configured, the plan was edited after publishing, the plan is invalid (`no usable plan: …`), or the test was killed by a signal → Ready `hold --kind needs-decision`, reason = its stderr.
`Needs you:` configure `stages.merge.rollback.test`, fix the plan and run `rollback.mjs --publish` again, or re-run the test.
Any other exit 2, such as a failed `gh pr view` or a failed `gh pr edit` that writes `Tested:` after a pass → Ready `failed`, reason = its stderr.
The merge gate refuses the missing test, the edited plan, and the invalid plan, and Merge records the same `needs-decision` hold ([`merge.md`](./merge.md#decide)).

## Proof

Run the configured verifier as [`verification.md`](./verification.md#who-verifies) says: skip when proof is not required, else check, run once, check again, and decide by the `PROOF:` line ([Decide](#decide)).
Under `aw-verify`, a criterion that needs a running app routes by environment ([verification.md](./verification.md#routing-by-environment)).
