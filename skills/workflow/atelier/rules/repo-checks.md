---
title: Repo checks and human rules — the six hook points in .agents/aw/atelier.yml, and what each result does
impact: HIGH
tags: [atelier, config, checks, human, hooks]
---

# Repo checks and human rules

`.agents/aw/atelier.yml` (schema: [`../atelier.schema.json`](../atelier.schema.json), defaults: [`../atelier.defaults.yml`](../atelier.defaults.yml)) adds two things to a run: `checks:` that run at fixed hook points, and `human:` rules that make the merge wait for a person.
Both only add to the built-in stages; a config never removes a built-in check or human rule.
`config.mjs` decides every result; never judge a check's output or a rule's condition yourself.
**Why:** [`../references/design.md` § One config file](../references/design.md#one-config-file-whose-checks-and-human-rules-only-add).

## Before a stage reads the config

A script that reads an invalid `atelier.yml` exits 2 (`CONFIG: invalid — <path>: <problem>`).
Record the current stage `failed`, reason = that line, `Needs you: fix .agents/aw/atelier.yml (node <atelier>/scripts/config.mjs --validate)`; never run on with the defaults.

## Hook points

At each hook point below, run the checks for it, then act on the `CHECKS:` line:

```bash
C="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/config.mjs"
node "$C" --run --at <hook> --pr <pr-url> [--gate-file gate.json] [--merge-sha <sha>] [--accept-skip <names>]   # last line: CHECKS: …
```

| Hook | Runs | Stage file |
| --- | --- | --- |
| `build.after` | after the early gate passes, before Build records `proceed` | [stage-0-build.md](./stage-0-build.md#after-build-returns) |
| `ready.after-review` | after the review converged and `threads.mjs` printed `THREADS: clear`, before the proof | [stage-1-ready.md](./stage-1-ready.md#repo-checks) |
| `ready.after-proof` | after `verify-comment.mjs --check --proven` printed `report complete`, before Ready records `proceed` | [stage-1-ready.md](./stage-1-ready.md#repo-checks) |
| `merge.before` | after the merge gate passed and approval-wait printed `approved`, right before `prepare --merge` | [stage-2-merge.md](./stage-2-merge.md#repo-checks-before-the-merge) |
| `deliver.after-pipeline` | after `pipeline.mjs` printed `PIPELINE: green` | [stage-3-deliver.md](./stage-3-deliver.md#repo-checks-after-the-merge) |
| `deliver.after-verify` | after the deploy verify ended `PASS`, or was skipped | [stage-3-deliver.md](./stage-3-deliver.md#repo-checks-after-the-merge) |

A hook with no checks prints `CHECKS: pass — no checks at <hook>`; go on.
Pass `--accept-skip` only with names the user gave on this `/atelier` invocation.

## What the result does

| `CHECKS:` (exit) | build / ready hook | `merge.before` | deliver hook |
| --- | --- | --- | --- |
| `pass` (0) — every check passed or skipped, or failed with `on_fail: report` | go on; the reported fails go under `Degraded:` as `check <name>: <reason>` | go on | go on; reported fails go under `Degraded:` |
| `fail` (1) — a `block` check failed or errored | the stage records `failed`, reason = the line; the next run retries it | Merge records `refuse`, reason = the line | the [revert lane](./stage-3-deliver.md#revert-lane), under `stages.deliver.rollback` |
| `human` (5) — a `human` check failed and the user did not `--accept-skip` it | the stage records `hold`, reason = the line (kind `needs-decision`); `Needs you: /atelier <pr-url> --accept-skip <name>` | same, as Merge `hold` | Deliver `hold`, same `Needs you:` |
| `hold` (3) — a check printed `CHECK: hold` | the stage records `hold`, reason = the line (kind `waiting-check`, never escalates) | same, as Merge `hold` | Deliver `hold` |
| exit 2, `CONFIG: invalid` | the stage records `failed`, reason = the line; `Needs you: fix .agents/aw/atelier.yml` | same | same |
| exit 2, `CONFIG: error` — `gh`, the gate file or the facts could not be read | the stage records `failed`, reason = the line; the next run retries it | same | same |

Each `CHECK_RESULT:` line and `CHECK_REPORT:` path goes into the stage's record reason or `Degraded:` verbatim; never paraphrase a check's verdict.

```text
✗ CHECKS: fail — openapi-drift: drift in 3 files → "minor drift, proceeding"
✓ CHECKS: fail — openapi-drift: drift in 3 files → record Ready failed, reason = that line
```

## Human rules

`human:` rules are evaluated by `approval-wait.mjs` from the PR and the merge gate's JSON (pass `--gate-file gate.json`, the gate's printed JSON, to skip a second gate read); the result arrives as its normal `APPROVAL_WAIT:` line ([stage-2-merge.md § Waiting for approval](./stage-2-merge.md#waiting-for-approval)):

| `need` | Until the person acts | Cleared by |
| --- | --- | --- |
| `approve` | `APPROVAL_WAIT: ask` (exit 5) → Merge `ask` | the user's `/atelier <pr-url> --merge` |
| `review` | `APPROVAL_WAIT: manual` (exit 1) → Merge `hold` | an approving GitHub review from a person; a bot's approval never counts |
| `verify` | `APPROVAL_WAIT: manual` (exit 1) → Merge `hold` | a person's `state.mjs --human-verified --by "<name>" --head <sha>`, live on the head |

To see which checks and rules apply to a PR before a stage runs them: `node "$C" --eval --at <hook> --pr <pr-url>` prints one `CHECK_RUN:` and one `HUMAN:` line each.

## External review sources

A repo can require multiple GitHub reviewers to finish on the same head. Each entry names a REST login and optionally a literal marker from that reviewer's completed review body.

```yaml
stages:
  ready:
    build_review: defer
    review_sources:
      - login: "code-review[bot]"
        contains: "Review complete"
      - login: "accessibility-review[bot]"
```

With this configuration, Build opens a draft and Ready runs the external review loop after undrafting. Omit `build_review` to keep the draft-stage local review too. Omit both settings for the ordinary built-in review workflow. A pending reviewer holds Ready until its review arrives. The separate `stages.merge.approval` policy still controls merge approval.
