---
title: Deliver — follow the merge pipeline; verify deployed health when opted in
impact: HIGH
tags: [atelier, deliver, pipeline, post-merge, ci, release, revert, deployment-verify]
---

# Deliver

A merged PR is not delivered until the pipeline GitHub starts for the merge commit on the default branch has gone green.
That pipeline builds, versions, and releases the change, and PR CI does not exercise all of it: a release job that only runs on `main` can fail on a PR that was green.
Deliver runs after the merge, reads that pipeline with `scripts/pipeline.mjs`, and starts one bounded fix when it is red; when the fix does not turn it green, it reverts the merge through a PR.
Once the pipeline is green, an opted-in repo [verifies](#verify) eligible changes on the deploy itself, with `deployment-verify`, and reverts through the same lane when that verify asks a human to roll back.
**Why:** [`../references/design.md`](../references/design.md#delivery).

## Run

```bash
P="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/pipeline.mjs"
node "$P" --pr <pr-url>               # PIPELINE: green|pending|cancelled|red|none — <reason>
```

`--pr` resolves the merge commit and base branch from the merged PR; the config comes from `.agents/aw/release.yml` → `pipeline:` (the `deployment-verify` skill's `rules/config.md`, § Pipeline).
The wait is `pipeline.timeout_minutes` (default 20; `--wait <minutes>` overrides it), polled every 30 seconds; `none` right after a merge also waits, because GitHub registers the run a few seconds late.

| Exit | Line | Deliver decision |
| --- | --- | --- |
| 0 | `PIPELINE: green` | [Verify](#verify); when it is skipped, `proceed`, reason `pipeline green <run url>` |
| 3 | `PIPELINE: cancelled` | `hold`, reason = the line: a concurrency group usually cancelled it for a later push; `Needs you:` names that later run to read, never a fix |
| 3 | `PIPELINE: pending` after `--wait` | `hold`, reason = the line, `Needs you:` names the run to watch |
| 1 | `PIPELINE: none` | `hold`, reason `no pipeline run for <sha>`: the repo may not run one on merge; the user confirms |
| 1 | `PIPELINE: red — <workflow › job › step>` | read the cause, then follow the [order](#order): the fix start records `hold` (reason `fix PR <url>`), a revert start records `hold` (reason `revert PR <url>`), and the last PR's own green result records `proceed` |
| 2 | stderr | `failed`, reason = stderr; never fix on a read that errored |

A required job that is `skipped` counts as red: a job that should always run but skipped means a step before it failed, and a green run hides that.
Name a job in `required_jobs` only when it runs on every merge: a job gated on "a release is due" also skips when nothing is due, and would read red.
A repo with no `pipeline:` block reads every run of the merge commit and requires none by name, so only a failed run or job is red.

## `deploy_status` — a release-status comment as the authoritative "did this ship" signal

`PIPELINE: cancelled` is correct about the merge commit's own default-branch CI run — a concurrency group really did cancel it when a later push landed — but it says nothing about whether the change actually shipped: the later push's run usually builds and releases both commits together, so the change is live. `PIPELINE: none` has the same gap right after a merge GitHub has not registered a run for yet. A repo whose deploy pipeline posts its own release-status comment once every environment has finished deploying can declare it in `.agents/aw/release.yml` → `deploy_status:` (the `deployment-verify` skill's `rules/config.md`, § Pipeline), and `pipeline.mjs` reads it automatically on exactly those two states — never instead of the CI read, and never on a real `red` or a still-`pending` run, where the CI result already answers the question:

```text
DEPLOY_STATUS: delivered|problem|waiting — <reason>
```

| `PIPELINE:` | `deploy_status` declared? | `DEPLOY_STATUS:` | Deliver decision |
| --- | --- | --- | --- |
| `cancelled` or `none` | no | — | as the table above: `hold`, reason = the `PIPELINE:` line |
| `cancelled` or `none` | yes | `delivered` | `proceed`, reason = the `DEPLOY_STATUS:` line (it supersedes the `PIPELINE:` cancellation/absence, which named a CI-run artifact, not a shipping failure) |
| `cancelled` or `none` | yes | `problem` | `failed`, reason = the `DEPLOY_STATUS:` line: a comment that actually reports a failing environment is a real problem, not noise, and `PIPELINE:`'s own `cancelled`/`none` must not soften it into a mere hold |
| `cancelled` or `none` | yes | `waiting` (no matching comment within the wait) | `hold`, reason = the `DEPLOY_STATUS:` line, same as the undeclared case — still in flight, not a failure |
| `green` or `red` | yes or no | not read | unchanged: the `PIPELINE:` result already answers the question, so `deploy_status` is never consulted |

```text
✗ PIPELINE: cancelled → hold, "Needs you: read the superseding run" — the change actually shipped fine
✓ PIPELINE: cancelled, deploy_status declared → DEPLOY_STATUS: delivered — 7 row(s) all match ok_pattern → proceed
✗ DEPLOY_STATUS: problem → fold it into the same hold as an undeclared cancellation
✓ DEPLOY_STATUS: problem (one environment's row matches fail_pattern) → failed, the fix/revert lanes below apply
```

No field of `deploy_status` is repo-specific to this skill: `comment_marker`, `author`, `ok_pattern`, and `fail_pattern` are declared per repo in its own committed `release.yml`, the same way `pipeline.workflow`/`required_jobs` are — a repo with no `deploy_status` block is entirely unaffected, and every table above collapses to the first row.

## Verify

A green pipeline proves the release built, not that the deployed change keeps working.
Deployment-health verification runs only when `.agents/aw/atelier.yml` explicitly sets `stages.deliver.verify: true`.
The default is `false`; an existing `release.yml` or deployment contract does not enable it.
When disabled, `verify-deploy.mjs` returns `skipped` before reading the PR or invoking the controller; report `not opted in; deployed health not checked` and continue the normal pipeline checks.
When enabled in a hosted repo, every PR needs a `deployment-verify:v1` contract or a `deployment-verify:none` opt-out ([`merge-gate.md`](./merge-gate.md#contract-half)); Deliver delegates measurement and rollback decisions to `deployment-verify`'s controller.
When the PR's `run preview` also compiled and committed a smoke script (`aw-verify`'s `rules/smoke-compile.md`) and the repo opted a production identity into `environments.yml` (`deployment-verify`'s `rules/probes.md` § Identity — a browser session), that replay stands in for the volume real traffic has not sent yet, so a low-traffic route can still `PASS — verified by synthetic run` instead of `INCONCLUSIVE`; Deliver reads this from `tick.mjs`'s status line the same as any other verdict and adds nothing itself. Neither opt-in present → the controller falls back to the service-wide before/after comparison alone, and the report says plainly that is all it checked — never implying a per-route or smoke-backed check that did not run.
`scripts/verify-deploy.mjs` decides whether to run, runs `tick.mjs`, and maps its status line; it owns no verdict.

```bash
V="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/verify-deploy.mjs"
node "$V" --pr <pr-url>                 # in a session: start it in the background, record when it exits
node "$V" --pr <pr-url> --unattended    # one tick, then exit; the scheduled tick finishes the rollout
# REVERT: yes — <reason>                 (only when the revert lane takes over)
# VERIFY: proceed|hold|failed|skipped — <reason>
```

| Situation | Run |
| --- | --- |
| A session | `verify-deploy.mjs --pr <url>` with the Bash tool's `run_in_background`: it runs `tick.mjs --pr <n> --run`, which waits on telemetry for the deploy and each window. Record the result when it exits. Never a foreground tick loop |
| `--unattended` | `verify-deploy.mjs --pr <url> --unattended`: it labels the PR `deployment-verify`, ticks once, and exits. The repo's scheduled `tick.mjs --all --unattended` (with `release.yml` → `on_exception`) finishes the rollout; record `hold`, reason `verifying …` |
| A re-run of `/atelier <merged-pr>` | The same command: a finished rollout is read from the PR's deployment-verify comment and never ticked again |

| Line | Deliver decision |
| --- | --- |
| `VERIFY: skipped` | `proceed`, reason `pipeline green <run url>; verify skipped: <reason>` (not opted in, a flag contract requiring human activation, an opt-out, no contract, or no hosted service); never label deployed health verified |
| `VERIFY: proceed` (PASS) | `proceed`, reason `verified PASS; pipeline green <run url>` |
| `VERIFY: hold` (INCONCLUSIVE, STOPPED, a hold, still running) | `hold`, reason = the line; `Needs you:` names the deployment-verify report comment on the PR |
| `VERIFY: failed` (ROLLED_BACK, ESCALATE) | `failed`, reason = the line; `Needs you:` carries the report's `next:` line |
| `REVERT: yes`, then `VERIFY: failed` (ESCALATE `rollback needs a human`) | the [revert lane](#revert-lane) on the merged PR's squash sha, under `policies.rollback`; its revert PR's green pipeline records `proceed`, reason `reverted <revert PR url>` |

```text
✗ verification opted in, pipeline green → Deliver: green, while the deploy doubled /memories' latency and nobody looked
✓ pipeline green → verify-deploy.mjs (background) → VERIFY: failed — ESCALATE rollback needs a human → revert lane → Deliver: reverted <url>
✗ verification disabled → Deliver activates a flag
✓ verification disabled → VERIFY: skipped — deployed health not checked; flag activation stays with a person
✓ verification opted in, eligible flag-contained contract → controller steps and verifies the flag; outward or irreversible rollout → human activation
```

## Improve

Opt-in: runs only when `.agents/aw/improve.yml` exists **and** has `atelier_hook: true`.
Every merge is a chance to settle an earlier change, so it runs on every merged PR, not only one that carries an `improve:v1` marker.

1. Run it after `VERIFY: proceed` or `VERIFY: skipped`, and never after `VERIFY: hold` or `failed`: a deploy still being judged is not a clean point to measure against.
2. Call `Skill("improve", "verify --sha <merge sha> --unattended")` (`improve/rules/hook.md`, § Verify).
   It judges every deployed hypothesis whose after-window has closed and prints one `Improve:` line.
3. Put that line in the terminal contract's `Degraded:` slot only when it starts `Degraded:`; otherwise show it under `Needs you:` when a hypothesis escalated, and nowhere when none was judged.

```text
✗ hold Deliver because improve could not reach LoreKit
✓ Degraded: improve bus not listed — LoreKit unreachable; Deliver outcome unchanged
✗ run improve on a merge whose deploy verify ended `failed`
✓ VERIFY: proceed → improve verify --sha <sha> → "Improve: judged 1 (api-orders-p95-1 CONFIRMED +39 %), waiting 0"
```

improve never gates: it is evidence, and it never changes Deliver's recorded decision.

## Fix lane

One round, never more.
The lane exists because the pipeline broke after review, so the fix gets its own PR with its own gates; atelier never pushes to the default branch.

1. Read the failing job's log (`gh run view <id> --log-failed`) and decide the cause class:

   | Cause | Do |
   | --- | --- |
   | The merged change broke the build or a test only `main` runs | fix lane below |
   | A flake, an expired secret, a runner outage, a rate limit | no fix: `hold` (`--kind blocked-env`), reason = the cause, `Needs you:` names the re-run (`gh run rerun <id> --failed`) or the secret to rotate |
   | The pipeline's own state: a missing tag, a version already bumped, a protected-branch push, a release that needs credentials | no fix: `hold` (`--kind needs-decision`), `Needs you:` carries the exact command, never run by atelier |

2. Fix lane: a new branch from the updated default branch, `Skill("aw", "fix the default-branch pipeline failure of <pr-url>: <failing job and step, log excerpt> <build suffix>")`, which opens its own PR.
   After a `revert-first` revert, the default branch no longer holds the change, so the request reads `re-apply the change <pr-url> reverted in <revert PR url>, with a fix for <failing job and step, log excerpt> <build suffix>`.
   Take that PR through Ready and Merge with the same gates as the first one (`prepare`, `ci-ran.mjs`, the Ready [proof](./stage-1-ready.md#proof) step, `merge-gate.mjs`); then run `pipeline.mjs` against the fix PR.
3. A second red result goes to the [revert lane](#revert-lane), as [Order](#order) says; there is no second fix round.

## Order

`.agents/aw/release.yml` → `pipeline.on_red` sets the order of the two lanes; only the cause class "the merged change broke it" reaches either.

| `on_red` | First red (the merged PR) | Second red |
| --- | --- | --- |
| `fix-first` (default) | fix lane | the fix PR is red: revert lane on the fix PR's and the merged PR's squash shas, newest first |
| `revert-first` | revert lane; once its PR is green, the fix lane re-applies the change with the fix. A revert the policy blocks (`never`, a declined or unattended `ask`) goes straight to the fix lane, as under `fix-first` | the re-apply PR is red: revert lane on the re-apply PR's squash sha alone. The revert PR is red: `failed` |

`revert-first` suits a repo where a red default branch blocks other people's merges or releases; `fix-first` keeps the change live when a small fix is likely.

## Repo checks after the merge

Run `config.mjs --run --at deliver.after-pipeline --pr <pr-url> --merge-sha <squash sha>` once `pipeline.mjs` printed `PIPELINE: green`, and `--at deliver.after-verify` once [Verify](#verify) ended `PASS` or was skipped, before Deliver records `proceed`; act on each `CHECKS:` line as [`rules/repo-checks.md`](./repo-checks.md#what-the-result-does) says: a `fail` from a `block` check runs the [revert lane](#revert-lane), the same as a red pipeline.

## Revert lane

Each merged PR is reverted at most once, and a revert PR is never reverted: the lane backs out the merged change through a PR with the same gates, never a push to the default branch.
Atelier never flips a flag: a flag or platform rollback stays with `deployment-verify`, and a code revert stays here: after a red pipeline, or after a [Verify](#verify) that ended ESCALATE `rollback needs a human`.

The rollback policy decides whether the lane acts; read it, never assume it:

```bash
node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" config --rollback --repo <owner/name>   # ROLLBACK: auto|ask|never — <source>
```

It is `.agents/aw/atelier.yml` → `stages.deliver.rollback` (default `auto`); `inherit`, or a repo with no `atelier.yml`, reads `~/.agents/aw/config.yml` → `policies.rollback`, overridden by `repos.<slug>.policies.rollback`, and is `auto` when neither is set (the setting `deployment-verify` reads; its `rules/config.md`, § Policy, spells out what `auto` means for a code revert).

| `ROLLBACK:` | Do |
| --- | --- |
| `ask` | Print the `PIPELINE:` or `VERIFY:` line, the cause, and the revert plan, ask once, and revert on yes; on no, `hold` (`--kind needs-decision`) with the revert command under `Needs you:`. Under `--unattended`, do not revert: `hold`, reason `revert needs a human (rollback: ask)` |
| `auto` (the default) | Revert without asking |
| `never` | Do not revert: `failed`, reason = the `PIPELINE:` or `VERIFY:` line, with the revert command under `Needs you:` |

On a `revert-first` first red, a row that does not revert (`never`, a declined or unattended `ask`) runs the fix lane instead of stopping ([Order](#order)); the `hold` or `failed` above applies only when there is no fix round left.

When the policy allows it:

1. Revert on a new branch from the updated default branch, never on the default branch itself:

   ```bash
   git fetch origin <base> && git switch -c revert/<newest reverted pr-number> origin/<base>
   git revert --no-edit <sha> …   # the squash shas the Order row names, newest first; -m 1 for a merge commit
   git push -u origin revert/<newest reverted pr-number>
   gh pr create --base <base> --title "Revert \"<pr title>\"" --body-file revert-body.md   # "Reverts #<pr-number>: <PIPELINE line>" + the merged PR's contract and ui-verify spec blocks + its atelier:no-flag marker line
   ```

   A conflict in `git revert` means later merges touched the same lines: abort (`git revert --abort`), `hold` (`--kind needs-decision`), and put the revert command under `Needs you:`.
2. Take the revert PR through Ready and Merge with the same gates as the first one (`prepare`, `ci-ran.mjs`, `merge-gate.mjs`); a revert of a user-visible change touches the same UI files, so `revert-body.md` copies the merged PR's `deployment-verify:v1` contract block, its `atelier:no-flag` marker line (a revert of a no-flag change has no flag contract, so without the marker the gate refuses it), and its `ui-verify` spec block when it has them (the proof half asks a UI diff for the spec block), and a gate refusal is a `hold` with the `MERGE_GATE:` line, never a body edit.
   The proof half needs the revert's one criterion proven: write `.agent/revert-<n>/plan.md` with `## Acceptance Criteria` and `- [ ] AC-1 — The revert commit shall undo exactly the change <squash sha> made.`, run `diff <(git diff <squash sha> <squash sha>^) <(git diff <revert sha>^ <revert sha>)` on the revert branch (exit 0; it compares the two changes, so a later merge to the same files does not break it), and publish it with aw-verify's `verify-comment.mjs --checks '{"AC-1":{"command":"diff <(git diff <squash> <squash>^) <(git diff <revert>^ <revert>)","before":"n/a","after":"pass","evidence":"inverse diff identical"}}' --from-plan .agent/revert-<n>/plan.md --pr <revert PR url> --head <revert sha>`.
   Then run `pipeline.mjs` against the revert PR: green records `proceed`, reason `reverted <revert PR url>`; red ends the run as `failed`: once every merged lane PR is reverted, a pipeline that is still red failed for a reason the change did not cause.

```text
✗ fix PR red again → git revert on main and git push origin main
✓ fix PR red again, policies.rollback: auto → revert/<n> branch → revert PR → Ready → Merge → pipeline green → Deliver: reverted <url>
```

## Never automatic

These change shared release state and stay with the user, each as an exact command under `Needs you:`:

- creating, moving, or deleting a tag or a GitHub release
- a force push, or a push to the default branch
- re-running a release job that publishes artifacts (`gh workflow run`, `gh run rerun` on a release job)
- editing a secret, a protected-branch rule, or a workflow's permissions

```text
✗ pipeline red: "tag v1.108.0 already exists" → git tag -d / git push origin :refs/tags/v1.108.0 / re-run
✓ hold, reason "version job: tag exists"; Needs you: git -C <repo> tag -a v1.108.0 <sha> -m "Release v1.108.0" && git push origin v1.108.0
```

## Reporting

Record the result on the state comment: `state.mjs --record --stage deliver --decision <proceed|hold|failed|skipped> --head <merge sha> --reason "<r>"`, then `--upsert`, so the PR shows whether it was delivered.
It is display-only: `--next` never reads it, and it writes no telemetry span.

```text
✗ main red, revert PR merged, comment still reads "Next: Deliver checks `main`'s pipeline"
✓ state.mjs --record --stage deliver --decision failed --head 4f1c2d9 --reason "main red after one fix; reverted by #202"
```

Write one `bus` event per decision ([`decision-log.md`](./decision-log.md)) and print the terminal contract's `- Deliver: [green <run url> | verified PASS <run url> | verifying: <reason> | verify failed: <reason> | red: <reason> | fix PR <url> | revert PR <url> | reverted <revert PR url> | skipped: <reason> | not reached]` line.
A `hold` or `failed` result also goes under `Needs you:`.
Re-running `/atelier <merged-pr-url>` runs Deliver on the merge commit, which is how a session that died mid-wait resumes.
Skip Deliver, printing `skipped: <reason>`, when the merge was refused or held, when the PR has no merge commit, or when the user passes `--no-deliver`.
Record that skip on the comment only after a merge recorded `proceed` (`--no-deliver`, or no merge commit): `record()` refuses Deliver before a merge, and an unrecorded Deliver after a merge leaves the comment on "Next: Deliver checks `main`'s pipeline".
After a refused or held merge, record nothing for Deliver; the comment already shows the merge's own result.

```text
✗ merge refused → state.mjs --record --stage deliver --decision skipped   # exit 2: deliver needs a merge recorded proceed first
✓ merged, --no-deliver → state.mjs --record --stage deliver --decision skipped --head <merge sha> --reason "--no-deliver"
```

## After the merge

Only once the PR state is `MERGED`, score the quality findings per autonomous-workflow's `rules/finding-outcomes.md` § When it runs, before any worktree is removed:
When `.agents/aw/improve.yml` has `atelier_hook: true`, Deliver also runs [Improve](#improve) once Verify has settled; with no file, or `atelier_hook` false or unset, nothing about it appears.

```bash
AW_SKILL_DIR="${AW_SKILL_DIR:-$HOME/.claude/skills/autonomous-workflow}"
F="<the PR branch's worktree>/.agent/<head-branch>/quality-findings.jsonl"
HEAD_SHA=$(gh pr view <pr-url> --json headRefOid -q .headRefOid)
OPENED_SHA=$(gh pr view <pr-url> --json createdAt,commits \
  -q '.createdAt as $c | [.commits[] | select(.committedDate <= $c)] | last | .oid')
git fetch -q origin "pull/<n>/head"
if [ -z "$OPENED_SHA" ] || [ "$OPENED_SHA" = null ]; then
  echo "Degraded: quality finding outcomes — not recorded (opening head not found: PR rebased)"
elif test -s "$F"; then
  node "$AW_SKILL_DIR/scripts/finding-outcomes.mjs" --record --findings "$F" \
    --since "$OPENED_SHA" --later "$HEAD_SHA" --repo <owner/repo> --pr <n> --model "<your model id>"
fi
```

1. No worktree for the branch, or no findings file → skip it and print nothing.
2. Exit 2, or no LoreKit → `Degraded: quality finding outcomes — not recorded (<stderr or lorekit unreachable>)`; the merge decision stands.
3. Never run it on a merge that did not happen: a refused or held merge scores nothing.

This skill still runs unless `--no-deliver`: the merge is not the end while the default-branch pipeline is red, or while opted-in deployment verification remains unsettled ([Verify](#verify)).
Under `--no-deliver`, still record Deliver `skipped` (reason `--no-deliver`) on a merged PR, so the comment does not stay on "Next: Deliver checks…".
Record Deliver's result on the state comment with `--record --stage deliver` (same command as [Stages](./stages.md) step 1, `--head` the merge commit): `proceed` for green (and verified, when Verify ran), `hold` while a fix PR is open or the verify is still running, `failed` for red, reverted, or a failed verify, `skipped` with its reason.
It is display-only: `--next` stops at the merge, so Deliver also reports through a `bus` event and the terminal contract's `Deliver:` line.

## Needs you after the merge


With verification disabled, flag activation stays with a person and deployed health remains unchecked.
With verification enabled, the controller may step an eligible flag-contained rollout; other flag rollouts stay with a person ([Verify](#verify)).
After a merge, put the next human step under `Needs you:`, from the first row that matches:

| The merged PR | `Needs you:` |
| --- | --- |
| Deliver's verify ended `hold` or `failed` | the `VERIFY:` line and what [Verify](#verify) puts under `Needs you:` for it |
| has a flag and deployment verification is disabled | `activate <flag> separately when ready; deployed health not checked (not opted in)` |
| the controller completed an eligible flag-contained rollout | `nothing — rollout verified <outcome>` |
| has a contract whose provider `release.yml` declares `rollout: pr` | `open a follow-up PR that only flips <flag> in <the provider's flip>, with a contract that has no flag, then run /deployment-verify <flip-pr> to measure it before/after` |
| has a contract whose flag provider `release.yml` declares | `run /deployment-verify <pr> to roll <flag> out; when release.yml sets hold_after, the rollout waits there for /deployment-verify approve <pr> (tick.mjs --approve) or override <pr> (--override)` |
| has a contract the gate passed with the no-provider warning | `flip <flag> on by hand — deployment-verify cannot step it here (no provider)` |
| has an `atelier:no-flag` marker (a user-visible diff the gate passed with no flag) | `nothing — no rollout (<class>); verified <outcome>` after Verify passed, or `nothing — no rollout (<class>); no deploy verify runs here` when the gate passed it with that warning |
| has no user-visible diff | `nothing — not user-visible`, or `nothing — verified <outcome>` after Verify passed |
