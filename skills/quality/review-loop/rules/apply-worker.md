---
title: Apply worker — sub-steps B and C in a fresh context
impact: HIGH
tags:
  - dispatch
  - tokens
  - subagent
---

# Apply worker — sub-steps B and C in a fresh context

Every iteration dispatches **one** generic sub-agent that runs sub-step B and sub-step C, pushes, and returns a fixed report.
The loop never runs sub-step B or C in its own context.
Sub-step E's single-comment `implement-suggestion` call ([`merge-gate-bot.md`](./merge-gate-bot.md#a-fixable-decline)) is outside this rule.
**Why:** every loop turn re-reads the loop's whole context (240–365k tokens in measured runs), so an apply that runs here re-reads that context on every one of its turns and leaves its comment reads, gates, and diffs behind for every later iteration; rationale: [`../references/design-rationale.md` § Apply in a worker](../references/design-rationale.md#apply-in-a-worker).

```text
# RIGHT — one dispatch per iteration; the loop keeps only the report
HEAD_BEFORE = head sha; unresolved_before = unresolved_thread_count()
report = <dispatch>(subagent_type="<general-purpose type>", prompt=<worker prompt below>)
cross-check report against HEAD_AFTER and unresolved_thread_count()

# WRONG — the apply's every turn re-reads the loop's context, and its residue rides into iterations 2–5
Skill("implement-suggestion", "<PR-URL> --resolve-all")
Skill("polish", "simplify")
```

## Dispatch

1. Use the general-purpose type the dispatch tool publishes: `general-purpose` on Claude Code, `general` on OpenCode and Agent0.
2. Send one dispatch per iteration and wait for it; never run two workers on one branch at once.
3. Fill the [worker prompt](#worker-prompt) and send it verbatim; the worker gets nothing else from this context.
4. On Agent0 (`/tmp/workspace/agent-skills/env.sh` exists), use the prompt's Agent0 lines: the worker reads the installed `SKILL.md` files instead of calling `Skill()`, and reads `/tmp/workspace/agent-skills/CONSTRAINTS.md` because `AGENTS.md` may not load into a sub-agent.
5. When no dispatch tool is left after sub-step A (a host that allowed exactly one dispatch), run B and C in this context as before and report `apply: in-context (no second dispatch)`.

## Worker prompt

PR mode:

```text
You are review-loop's apply worker for <PR-URL>, iteration <N>. Work in <worktree path>.
1. Run Skill("implement-suggestion", "<PR-URL> --resolve-all"). Single-shot: never --watch.
   If that Skill call is refused, apply its contract yourself: one commit per comment, then reply to and resolve each addressed thread.
2. Run Skill("polish", "simplify"). Never any other polish mode.
3. Push every local commit: git push.
Never post a review, never edit the PR body, never undraft, never fix CI.
Reply with exactly the report block below and nothing else.
[Agent0 only] Source /tmp/workspace/agent-skills/env.sh in every Bash call. Read $AGENT_SKILLS_ROOT/skills/implement-suggestion/SKILL.md and $AGENT_SKILLS_ROOT/skills/polish/SKILL.md and follow them instead of calling Skill(). Your standing constraints are in /tmp/workspace/agent-skills/CONSTRAINTS.md.
```

Local mode replaces steps 1 and 3 with the local apply:

```text
You are review-loop's local apply worker on branch <branch>, iteration <N>. Work in <worktree path>.
1. Apply every open finding in <BUS path> per <absolute path to rules/local-mode.md> § "Sub-step B — apply":
   highest severity first, one commit per finding, append applied / declined / flagged to the bus.
2. Run Skill("polish", "simplify"). Never any other polish mode.
Never push. Reply with exactly the report block below and nothing else.
```

Under `--no-simplify`, delete step 2 from the prompt before sending it; the worker never sees the flag.

## Report block

The worker's final message is this block, at most 15 lines:

```text
APPLY-WORKER v1
applied: <n>            # commits that address a finding or comment
answered: <n>           # threads replied to and resolved without a code change (local: declined)
flagged: <n>            # left open for a human (surface / flagged)
simplify_recipes: <n>
head: <sha after push>  # local: HEAD after the last commit
open:
  - <one line per comment or finding left open, with its reason>
```

A reply without the `APPLY-WORKER v1` line, or one that opens with a refusal or `BLOCKED`, is not a report: set `STOP_REASON = "apply-refused"`, report its first line verbatim, and stop.

## Cross-check — the loop trusts what it observes

The no-progress guard reads observed state, never the report alone:

| Report says | Observed | The loop uses |
| --- | --- | --- |
| `applied >= 1` | `HEAD_AFTER == HEAD_BEFORE` | `applied = 0`, and adds `apply report mismatch (no new commit)` to the iteration's summary |
| `answered >= 1` | `unresolved_thread_count()` did not drop (local: `open_findings(BUS)` did not drop) | `answered = 0`, with the same mismatch note |
| `applied == 0`, `answered == 0` | open threads dropped (local: `open_findings(BUS)` dropped) | the observed drop counts as progress; a head move alone never does, because sub-step C commits on its own |

Read `HEAD_AFTER` from the remote in PR mode (`gh pr view <n> --json headRefOid -q .headRefOid`) and from `git rev-parse HEAD` in local mode.
`APPLIED_TOTAL` adds the cross-checked `applied + answered`, never the raw report.

In external Ready mode, append the supplied review findings (review ID, URL, location and text) to the worker prompt and pass them into implement-suggestion alongside `--resolve-all`. Reconcile them with fetched threads before validation.
