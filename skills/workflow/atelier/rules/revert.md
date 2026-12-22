---
title: Revert and fix lanes — what Deliver does when the merge pipeline or the deploy verify fails
impact: HIGH
tags: [atelier, deliver, pipeline, revert, fix]
---

# Revert and fix lanes

Load this file when [Deliver](./deliver.md#decide) reads `PIPELINE: red`, `DEPLOY_STATUS: problem`, `REVERT: yes`, or a `block` check failure after the merge.
Every lane opens its own PR with the same gates; never push to the default branch.

## Cause class

Read the failing log (`gh run view <id> --log-failed`) and pick one row:

| Cause | Do |
| --- | --- |
| The merged change broke the build or a test only the default branch runs | the lanes in [Order](#order) |
| A flake, an expired secret, a runner outage, a rate limit | `hold --kind blocked-env`, reason = the cause, `Needs you:` the re-run (`gh run rerun <id> --failed`) or the secret to rotate |
| Pipeline state: a missing tag, a version already bumped, a protected-branch push, a release that needs credentials | `hold --kind needs-decision`, `Needs you:` the exact command; never run it |

## Order

`.agents/aw/release.yml` → `pipeline.on_red`:

| `on_red` | First red (the merged PR) | Second red |
| --- | --- | --- |
| `fix-first` (default) | [fix lane](#fix-lane) | the fix PR is red: revert lane on the fix PR's and the merged PR's squash shas, newest first |
| `revert-first` | revert lane; once its PR is green, the fix lane re-applies the change; a revert the policy blocks goes to the fix lane | the re-apply PR is red: revert lane on its squash sha alone; the revert PR is red: `failed` |

## Fix lane

One round, never more.

1. On a new branch from the updated default branch, start the [builder](./build.md#build-adapters) with `fix the default-branch pipeline failure of <pr-url>: <failing job and step, log excerpt> <build suffix>`.
   After a `revert-first` revert, ask instead to `re-apply the change <pr-url> reverted in <revert PR url>, with a fix for <failing job and step, log excerpt> <build suffix>`.
2. Take its PR through Ready and Merge with the same gates, then run `pipeline.mjs` on it.
3. A second red goes to the revert lane per [Order](#order).

## Revert lane

Revert each merged PR at most once; never revert a revert PR, and never flip a flag (flag rollback stays with deployment-verify).
Read the policy:

```bash
node "$A/atelier.mjs" config --rollback --repo <owner/name>   # ROLLBACK: auto|ask|never — <source>
```

It is `stages.deliver.rollback` (default `auto`); `inherit` or no `atelier.yml` reads `~/.agents/aw/config.yml` → `policies.rollback` (`repos.<slug>` wins).

| `ROLLBACK:` | Do |
| --- | --- |
| `auto` | revert without asking |
| `ask` | print the failing line, cause, and plan, ask once, revert on yes; on no `hold --kind needs-decision` with the revert command under `Needs you:`; under `--unattended`, `hold`, reason `revert needs a human (rollback: ask)` |
| `never` | `failed`, reason = the failing line, the revert command under `Needs you:` |

Under `revert-first`, a row that does not revert runs the fix lane while a fix round is left.

1. Revert on a new branch:

   ```bash
   git fetch origin <base> && git switch -c revert/<newest pr-number> origin/<base>
   git revert --no-edit <sha> …   # the Order row's squash shas, newest first; -m 1 for a merge commit
   git push -u origin revert/<newest pr-number>
   gh pr create --base <base> --title "Revert \"<pr title>\"" --body-file revert-body.md
   ```

   `revert-body.md` holds `Reverts #<n>: <failing line>` plus the merged PR's `deployment-verify:v1` contract block, its `atelier:no-flag` marker line, and its `ui-verify` spec block, when it has them.
   A conflict: `git revert --abort`, `hold --kind needs-decision`, the revert command under `Needs you:`.
2. Give the revert PR one criterion in its `intent:v1` region (`AC-1 — The revert undoes <squash sha> exactly`), then prove it with git, whatever the configured verifier:

   ```bash
   node "$A/atelier.mjs" prove --revert <squash sha> --pr <revert pr-url> --head <revert sha>
   ```

   `PROVE: AC-1 pass` → Ready's proof check passes; `AC-1 fail` → the revert is not exact: `hold --kind needs-decision`, the diff under `Needs you:`.
3. Take it through Ready and Merge with the same gates; a gate refusal is a `hold` with the `MERGE_GATE:` line, never a body edit.
4. Run `pipeline.mjs` on it: green records `proceed`, reason `reverted <revert PR url>`; red records `failed`.

```text
✗ fix PR red again → git revert on main && git push origin main
✓ fix PR red again, ROLLBACK: auto → revert/<n> branch → revert PR → Ready → Merge → green → Deliver: reverted <url>
```

## A merged migration

A `git revert` of a merged migration removes the file and leaves the applied change in the database, and `prove --revert` compares diffs, so it still prints `AC-1 pass`.
When the merged PR's body has a `rollback:v1` region ([`rollback.md`](./rollback.md)), read it with `node "$A/atelier.mjs" rollback --check --pr <merged pr-url>`, then:

1. Run the revert lane for the code as above, under `ROLLBACK:`.
2. Put the plan, its `Tested:` line, `order`, `window`, and the apply command under `Needs you:`; Atelier never runs the data plan, whatever `ROLLBACK:` says, because it writes to a production database.
   `order: data-first` names the plan before the revert PR; `code-first` names it after.
3. With `apply: forward-migration`, also write the plan as a new migration on the revert branch, so the plan enters git only when it is used and passes the same gates as any one-way PR.
4. Say that the revert PR does not undo the migration: the revert criterion's `pass` covers the code only.

```text
✗ revert PR merged, prove --revert passes → Deliver: reverted (the column is still dropped)
✓ revert PR merged → Needs you: apply the rollback:v1 plan (tested at <sha>, lossless, window …) with <command>
```

## Never automatic

Put each as an exact command under `Needs you:`: creating, moving, or deleting a tag or release; a force push or a push to the default branch; re-running a release job that publishes; editing a secret, branch rule, or workflow permission.

```text
✗ "tag v1.108.0 already exists" → git push origin :refs/tags/v1.108.0
✓ hold "version job: tag exists"; Needs you: git tag -a v1.108.0 <sha> -m "Release v1.108.0" && git push origin v1.108.0
```
