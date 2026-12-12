---
title: Agent0 runtime — running pr-reviewer inside a Dash0 Agent0 Automation
impact: HIGH
tags:
  - pr-reviewer
  - agent0
  - automation
---

# Agent0 runtime

A Dash0 Agent0 Automation sandbox runs the same review as every other host.
This rule says only how the pipeline is installed there and what a run must not assume.
The dispatch substitutions are in [`agent0-host.md`](../../shared/rules/agent0-host.md); the choreography (prepare, workers, reviewer, cleanup) is [`pr-review` § Step 2](../../../skills/quality/pr-review/SKILL.md#step-2-dispatch-the-agent), on this host as on every other.

## Contents

- [The four host facts](#the-four-host-facts)
- [The install](#the-install)
- [Phase D: two workers in one message; never expect a second rung](#phase-d-two-workers-in-one-message-never-expect-a-second-rung)
- [Dispatched as a sub-agent: your caller ran the workers](#dispatched-as-a-sub-agent-your-caller-ran-the-workers)
- [The dispatch prompt is short on purpose](#the-dispatch-prompt-is-short-on-purpose)
- [What this rule does not do](#what-this-rule-does-not-do)

## The four host facts

| # | Fact | What it breaks if assumed away |
|---|---|---|
| 1 | The native file reader is scoped to the workspace; `$HOME/.claude/**` is outside it. | Reads of an installed file fall back to truncated Bash slices. The install therefore lives in `/tmp/workspace/pr-reviewer/`. |
| 2 | The skill tool resolves a fixed list of built-ins, never the filesystem. | Composed lenses error or silently resolve to an unrelated built-in. [`lens-invocation.md`](../../shared/rules/lens-invocation.md) reads them as files from `$PR_REVIEWER_ROOT/skills/<name>/SKILL.md` instead. |
| 3 | Custom agent types are not dispatchable; `general` sub-agents are, one level deep. | The reviewer cannot dispatch workers itself, so its caller runs them first. |
| 4 | The GitHub credential is repo-scoped per request; `gh api /user` and `/rate_limit` return 401. | Identity comes from GraphQL `viewer { login }` or `PR_REVIEWER_LOGIN`; a failure is identity unknown, never a retry. |

## The install

[`scripts/agent0-setup.sh`](../scripts/agent0-setup.sh) is the automation's `sandbox.setupScript`; [`scripts/agent0-setup.sh`](../../../scripts/agent0-setup.sh) at the repo root wraps it for the other skills and delegates the reviewer install to it.
It runs once before the agent starts, fails closed on a half install, and writes `/tmp/workspace/pr-reviewer/env.sh`, which exports `PR_REVIEWER_ROOT`, `PR_REVIEWER_BUNDLE`, `PR_REVIEWER_CONSTRAINTS`, `PR_REVIEWER_PREPARE`, `AGENT_SUPPORT`, `PR_REVIEWER_PIN`, and `PR_REVIEWER_LOGIN`, and puts the `gh` pagination shim first on `PATH`.

The repo-scoped credential 401s on the Link-header pages `gh api --paginate` follows; the shim pages by `?page=N`.
Start every Bash call that pages with `gh api --paginate` by sourcing the env file:

```bash
# RIGHT — the sticky scan pages through every comment
. /tmp/workspace/pr-reviewer/env.sh; gh api "repos/$RESOLVED_REPO/issues/$PR_NUMBER/comments" --paginate --jq '.[].id'
# WRONG — page 2 returns 401, the scan reads as failed, and no report is posted
gh api "repos/$RESOLVED_REPO/issues/$PR_NUMBER/comments" --paginate --jq '.[].id'
```

Run every script in the foreground with the Bash timeout at 600000 ms; a backgrounded process is killed before it writes its output.

## Phase D: two workers in one message; never expect a second rung

A sub-agent here runs while its caller waits, so the only concurrency is several dispatches in one message.
On a `hybrid` budget the caller sends the intent worker and the other-finders worker together, exactly as [`pr-review` § Step 2](../../../skills/quality/pr-review/SKILL.md#step-2-dispatch-the-agent) describes, and dispatches the reviewer after both return.
Never dispatch anything else: verification runs in the reviewer's own turn, one candidate batch at a time.
When a worker returns no readable file, never dispatch it again (a retry runs in series against the timeout); the reviewer runs that worker's finders itself.

## Dispatched as a sub-agent: your caller ran the workers

When the files sit beside `--context`, fold them in instead of running those finders:

| Directory beside `--context` | Worker | Files |
| --- | --- | --- |
| `<dir>/intent/` | intent | `intent.json` |
| `<dir>/others/` | other finders | `others.json`, `others.trace.json` |

1. Read both files and pool their candidates for Step 2.5. Fold `others.trace.json` into `judgments.impact_trace`; a missing trace folds as `[]`.
2. A missing or unparseable file: run that worker's finders here and add `<worker> worker returned no readable candidates — ran its finders in-context` to `context.render.RUN_ANOMALY`.
3. No `<dir>/intent/` on a `hybrid` budget: run every finder here and pass `--no-dispatch` to `finish-review.mjs`.
4. Verify every pooled candidate here; a candidate is never trusted because a worker raised it.

End the final message with the verdict line, the new-finding count, and the sticky URL.

## The dispatch prompt is short on purpose

Four of 34 measured runs refused a dense, constraint-laden dispatch prompt as a suspected prompt injection, and the platform still reported them as `success`.
The standing constraints therefore live in `RUN-CONSTRAINTS.md`, and the dispatch prompt points at the file instead of restating it.
Never re-inline the constraints, and report a final response that opens with a refusal or `BLOCKED` as that outcome, never as a completed review.

## What this rule does not do

- It changes no phase, finding, score, gate, or verdict.
- It does not replace [`lens-invocation.md`](../../shared/rules/lens-invocation.md), which owns lens resolution on every host.
- It does not make the prepared context authoritative: a field the context lacks is a step the run still owes.
