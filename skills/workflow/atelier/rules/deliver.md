---
title: Deliver — read the merge pipeline, verify deployed health when opted in
impact: HIGH
tags: [atelier, deliver, pipeline, post-merge, deployment-verify]
---

# Deliver

Load this file once Merge records `proceed`, unless `--no-deliver`: read the merge commit's default-branch pipeline, then the opted-in deploy verify.
**Why:** [design.md](../references/design.md#delivery).

## Pipeline

```bash
node "$A/pipeline.mjs" --pr <pr-url> [--wait <minutes>]   # PIPELINE: green|pending|cancelled|red|none — <reason>
```

- Config: `.agents/aw/release.yml` → `pipeline:`; the wait is `pipeline.timeout_minutes` (default 20).
- A required job that is `skipped` counts as red; name a job in `required_jobs` only when it runs on every merge.
- With `deploy_status:` declared in `release.yml`, `cancelled` and `none` are followed by `DEPLOY_STATUS: delivered|problem|waiting — <reason>`, and that line decides; it is never read on `green`, `red`, or `pending`.

## Decide

| Line | Record | Next |
| --- | --- | --- |
| `PIPELINE: green` (exit 0) | — | `deliver.after-pipeline` [checks](#repo-checks-after-the-merge), then [Verify](#verify) |
| `DEPLOY_STATUS: delivered` | `proceed`, reason = the line | [Needs you](#needs-you-after-the-merge) |
| `DEPLOY_STATUS: problem` | `failed`, reason = the line | [revert.md](./revert.md) |
| `DEPLOY_STATUS: waiting` | `hold`, reason = the line | stop |
| `PIPELINE: cancelled` (exit 3) | `hold`, reason = the line | `Needs you:` the later run to read, never a fix |
| `PIPELINE: pending` (exit 3) | `hold`, reason = the line | `Needs you:` the run to watch |
| `PIPELINE: none` (exit 1) | `hold`, reason `no pipeline run for <sha>` | the user confirms none runs on merge |
| `PIPELINE: red — <workflow › job › step>` (exit 1) | `hold`, reason `fix PR <url>` or `revert PR <url>` | [revert.md](./revert.md) |
| exit 2 | `failed`, reason = stderr | never fix on a read that errored |
| `VERIFY: skipped` | `proceed`, reason `pipeline green <run url>; verify skipped: <reason>` | — |
| `VERIFY: proceed` (PASS) | `proceed`, reason `verified PASS; pipeline green <run url>` | — |
| `VERIFY: hold` | `hold`, reason = the line | `Needs you:` the deployment-verify report comment |
| `VERIFY: failed` | `failed`, reason = the line | `Needs you:` the report's `next:` line |
| `REVERT: yes`, then `VERIFY: failed` | — | the [revert lane](./revert.md#revert-lane) on the squash sha |
| a `block` check `CHECKS: fail` | — | the [revert lane](./revert.md#revert-lane) |

Run the `deliver.after-verify` checks and [Improve](#improve) after `VERIFY: proceed` or `skipped`, before recording `proceed`.

## Verify

1. Only `stages.deliver.verify: true` in `.agents/aw/atelier.yml` enables it; `release.yml` or a contract alone does not.
2. Disabled: `VERIFY: skipped` without reading the PR; report `not opted in; deployed health not checked`, and never activate a flag.
3. Enabled: deployment-verify's controller decides; only an eligible flag-contained contract lets it step the flag.
   Never imply a per-route or smoke-backed check the report does not name.

```bash
node "$A/verify-deploy.mjs" --pr <pr-url>                # session: run in the background, record when it exits
node "$A/verify-deploy.mjs" --pr <pr-url> --unattended   # one tick; the repo's scheduled tick finishes; record hold "verifying …"
# REVERT: yes — <reason>          (only when the revert lane takes over)
# VERIFY: proceed|hold|failed|skipped — <reason>
```

Never run a foreground tick loop; a re-run on a merged PR reads a finished rollout from its report comment.

## Improve

Only when `.agents/aw/improve.yml` has `atelier_hook: true`, and never after `VERIFY: hold` or `failed`: call `Skill("improve", "verify --sha <merge sha> --unattended")`.
Its `Improve:` line goes under `Degraded:` when it starts so, under `Needs you:` when a hypothesis escalated, else nowhere; it never changes the decision.

## Repo checks after the merge

Run `node "$A/atelier.mjs" config --run --at deliver.after-pipeline --pr <pr-url> --merge-sha <squash sha>` after `PIPELINE: green`, and `--at deliver.after-verify` after Verify `PASS` or skipped.
Act on each `CHECKS:` line per [repo-checks.md](./repo-checks.md#what-the-result-does).

## Reporting

1. Record: `node "$A/atelier.mjs" state --record --stage deliver --decision <proceed|hold|failed|skipped> --head <merge sha> --reason "<r>"`, then `--upsert`; it is display-only.
2. Write one `bus` event per decision ([decision-log.md](./decision-log.md)) and print `- Deliver: [green <run url> | verified PASS <run url> | verifying: <reason> | verify failed: <reason> | red: <reason> | fix PR <url> | revert PR <url> | reverted <url> | skipped: <reason> | not reached]`; a `hold` or `failed` also goes under `Needs you:`.
3. `--no-deliver` or no merge commit after a recorded merge: record `skipped` with that reason.
   After a refused or held merge, record nothing (`record()` exits 2) and print `skipped: <reason>`.

## After the merge

Once the PR is `MERGED`, before removing any worktree, score the builder's quality findings:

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

No worktree or no file: skip silently.
Exit 2 or no LoreKit: `Degraded: quality finding outcomes — not recorded (<reason>)`; the merge stands.
Then run [Pipeline](#pipeline); a re-run of `/atelier <merged-pr-url>` resumes here.

## Needs you after the merge

Use the first matching row:

| The merged PR | `Needs you:` |
| --- | --- |
| Verify ended `hold` or `failed` | the `VERIFY:` line and its [Decide](#decide) row's text |
| has a flag, verification disabled | `activate <flag> separately when ready; deployed health not checked (not opted in)` |
| the controller completed a flag-contained rollout | `nothing — rollout verified <outcome>` |
| contract provider declares `rollout: pr` | `open a follow-up PR that only flips <flag>, with a no-flag contract, then run /deployment-verify <flip-pr>` |
| contract with a declared flag provider | `run /deployment-verify <pr> to roll <flag> out` (with `hold_after`: then `/deployment-verify approve <pr>` or `override <pr>`) |
| contract passed with the no-provider warning | `flip <flag> on by hand — deployment-verify cannot step it here (no provider)` |
| an `atelier:no-flag` marker | `nothing — no rollout (<class>); verified <outcome>`, or `…; no deploy verify runs here` |
| no user-visible diff | `nothing — not user-visible`, or `nothing — verified <outcome>` |
