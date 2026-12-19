---
title: Repo checks and human rules — the seven hook points in .agents/aw/atelier.yml, and what each result does
impact: HIGH
tags: [atelier, config, checks, human, hooks]
---

# Repo checks and human rules

Load this file at a hook point, or when a stage reads `.agents/aw/atelier.yml`.
The file adds `checks:` that run at fixed hook points and `human:` rules that make the merge wait for a person; both only add to the built-in stages ([schema](../atelier.schema.json), [defaults](../atelier.defaults.yml)).
`config.mjs` decides every result; never judge a check's output or a rule's condition yourself.
**Why:** [`../references/design.md` § One config file](../references/design.md#one-config-file-whose-checks-and-human-rules-only-add).

## Before a stage reads the config

A script that reads an invalid `atelier.yml` exits 2 with `CONFIG: invalid — <path>: <problem>`.
Record the current stage `failed`, reason = that line, `Needs you: fix .agents/aw/atelier.yml (node "$A/config.mjs" --validate)`; never run on with the defaults.

## Hook points

At each hook, run its checks and act on the last line, `CHECKS: …`:

```bash
node "$A/config.mjs" --run --at <hook> --pr <pr-url> [--gate-file gate.json] [--merge-sha <sha>] [--accept-skip <names>]
```

| Hook | Runs | Stage file |
| --- | --- | --- |
| `build.before` | before the builder starts; no PR exists, so the check takes no `when` and no `{pr}`, `{head}`, `{merge_sha}`, `{repo}` | [step0.md](./step0.md#before-build) |
| `build.after` | after the early gate passes, before Build records `proceed` | [build.md](./build.md#after-build-returns) |
| `ready.after-review` | after `threads.mjs` printed `THREADS: clear`, before the proof | [ready.md](./ready.md#repo-checks) |
| `ready.after-proof` | after the proof passed, before Ready records `proceed` | [ready.md](./ready.md#repo-checks) |
| `merge.before` | after the gate passed and approval-wait printed `approved`, right before `prepare --merge` | [merge.md](./merge.md#repo-checks-before-the-merge) |
| `deliver.after-pipeline` | after `pipeline.mjs` printed `PIPELINE: green` | [deliver.md](./deliver.md#repo-checks-after-the-merge) |
| `deliver.after-verify` | after the deploy verify ended `PASS` or was skipped | [deliver.md](./deliver.md#repo-checks-after-the-merge) |

Pass `--accept-skip` only with names the user gave on this `/atelier` invocation.
To list which checks and rules apply before a stage runs them: `node "$A/config.mjs" --eval --at <hook> --pr <pr-url>` prints one `CHECK_RUN:` or `HUMAN:` line each.

## What the result does

| `CHECKS:` (exit) | build or ready hook | `merge.before` | deliver hook |
| --- | --- | --- | --- |
| `pass` (0): every check passed, skipped, or failed with `on_fail: report` | go on; each reported fail goes under `Degraded:` as `check <name>: <reason>` | go on | go on; reported fails under `Degraded:` |
| `fail` (1): a `block` check failed or errored | record the stage `failed`, reason = the line; the next run retries it | Merge `refuse`, reason = the line | the [revert lane](./revert.md#revert-lane), under `stages.deliver.rollback` |
| `human` (5): a `human` check failed and was not `--accept-skip`ped | record `hold`, reason = the line (kind `needs-decision`); `Needs you: /atelier <pr-url> --accept-skip <name>` | Merge `hold`, same | Deliver `hold`, same |
| `hold` (3): a check printed `CHECK: hold` | record `hold`, reason = the line (kind `waiting-check`, never escalates) | Merge `hold` | Deliver `hold` |
| exit 2, `CONFIG: invalid` | record `failed`, reason = the line; `Needs you: fix .agents/aw/atelier.yml` | same | same |
| exit 2, `CONFIG: error` (`gh`, the gate file, or the facts unreadable) | record `failed`, reason = the line; the next run retries it | same | same |

Copy each `CHECK_RESULT:` line and `CHECK_REPORT:` path verbatim into the record reason or `Degraded:`.

```text
✗ CHECKS: fail — openapi-drift: drift in 3 files → "minor drift, proceeding"
✓ CHECKS: fail — openapi-drift: drift in 3 files → record Ready failed, reason = that line
```

## Human rules

`approval-wait.mjs` evaluates `human:` rules from the PR and the gate's JSON (pass `--gate-file gate.json` to skip a second gate read) and reports through its normal `APPROVAL_WAIT:` line ([merge.md § Waiting for approval](./merge.md#waiting-for-approval)):

| `need` | Until the person acts | Cleared by |
| --- | --- | --- |
| `approve` | `APPROVAL_WAIT: ask` (exit 5) → Merge `ask` | the user's `/atelier <pr-url> --merge` |
| `review` | `APPROVAL_WAIT: manual` (exit 1) → Merge `hold` | an approving review from a person; a bot's approval never counts |
| `verify` | `APPROVAL_WAIT: manual` (exit 1) → Merge `hold` | a person's `state.mjs --human-verified --by "<name>" --head <sha>`, live on the head |

## External review sources

A repo can require several GitHub reviewers to finish on the same head: each entry names a REST login and, optionally, a literal marker from that reviewer's completed review body.

```yaml
stages:
  ready:
    review_sources:
      - login: "code-review[bot]"
        contains: "Review complete"
      - login: "accessibility-review[bot]"
```

1. Omit `review_sources` for the built-in review only; Build never reviews the draft, so on a draft Ready's [draft review](./ready.md#draft-review) is the first one, and it runs ahead of the external reviewers, which wait for the undraft.
2. A pending reviewer holds Ready until its review arrives, unless a person has approved: when GitHub's review decision is `APPROVED` and a person's (not a bot's) latest review is `APPROVED`, even on an older commit, the pending reviewers are waived and `ready-reviews.mjs` reports `waivedBy`. A person's `CHANGES_REQUESTED` or a dismissed approval cancels the waiver. The repo's "dismiss stale approvals" setting decides whether a later push cancels it.
3. `stages.merge.approval` still decides merge approval.
