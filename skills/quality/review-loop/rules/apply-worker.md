---
title: Apply worker — sub-steps B and C in a fresh context
impact: HIGH
tags:
  - dispatch
  - tokens
  - subagent
---

# Apply worker — sub-steps B and C in a fresh context

Every iteration dispatches **one** generic sub-agent that runs sub-step B, runs sub-step C the first time only, pushes, and returns a fixed report.
Sub-step E's single-comment `implement-suggestion` call ([`merge-gate-bot.md`](./merge-gate-bot.md#a-fixable-decline)) is outside this rule.
**Why:** every loop turn re-reads the loop's whole context, so an apply run here pays that read on every one of its turns and leaves its residue for every later iteration ([`../references/design-rationale.md` § Apply in a worker](../references/design-rationale.md#apply-in-a-worker)).

```text
# RIGHT — one dispatch per iteration; the loop keeps only the report
HEAD_BEFORE = head sha; unresolved_before = unresolved_thread_count()
report = <dispatch>(subagent_type="<general-purpose type>", prompt=<worker prompt below>)
cross-check report against HEAD_AFTER and unresolved_thread_count()

# WRONG — the apply's every turn re-reads the loop's context, and its residue rides into iterations 2–5
Skill("implement-suggestion", "<PR-URL> --resolve-all")
```

## Dispatch

1. Use the general-purpose type the dispatch tool publishes (`general-purpose` or `general`).
2. Send one dispatch per iteration and wait for it; never run two workers on one branch at once.
3. Fill the [worker prompt](#worker-prompt) and send it verbatim; the worker gets nothing else from this context.
   `<worktree path>` is this session's checkout when it is clean and on the PR's head branch; otherwise run `gw checkout <PR-URL>` once before the first worker and reuse that path every iteration.
4. On Agent0 (`/tmp/workspace/agent-skills/env.sh` exists), keep the prompt's Agent0 line: `AGENTS.md` may not load into a sub-agent.
5. When no dispatch tool is left after sub-step A (a host that allowed exactly one dispatch), run the same steps in this context and report `apply: in-context (no second dispatch)`.

## Worker prompt

PR mode; include step 2 only while `SIMPLIFY_DONE == 0`, and renumber nothing:

```text
You are review-loop's apply worker for <PR-URL>, iteration <N>. Work in <worktree path>, which is checked out at the PR head.
1. Run Skill("implement-suggestion", "<PR-URL> --resolve-all --worktree <worktree path>"). Single-shot: never --watch.
   It owns the apply contract: one judgment per comment, one commit per applied comment, the full check, the intent re-proof, one push, then reply to and resolve each addressed thread.
   If that Skill call is refused, read its SKILL.md and follow it yourself.
2. Only when step 1 pushed or had nothing to push: run Skill("polish", "simplify"), then git push. After a STOP in step 1 (red check, failed re-proof), skip this step and push nothing.
Never post a review, never edit the PR body, never undraft, never fix CI.
Reply with exactly the report block below and nothing else.
[Agent0 only] Source /tmp/workspace/agent-skills/env.sh in every Bash call. Read $AGENT_SKILLS_ROOT/skills/implement-suggestion/SKILL.md and $AGENT_SKILLS_ROOT/skills/polish/SKILL.md and follow them instead of calling Skill(). Your standing constraints are in /tmp/workspace/agent-skills/CONSTRAINTS.md.
```

Local mode:

```text
You are review-loop's local apply worker on branch <branch>, iteration <N>. Work in <worktree path>.
1. Apply every open finding in <BUS path> per <absolute path to rules/local-mode.md> § "Sub-step B — apply".
2. Run Skill("polish", "simplify").
Never push. Reply with exactly the report block below and nothing else.
```

In external Ready mode, append the supplied review findings (review ID, URL, location, and text) to the PR prompt and pass them to `implement-suggestion` alongside `--resolve-all`.

## Report block

The worker's final message is this block, at most 15 lines:

```text
APPLY-WORKER v1
applied: <n>            # commits that address a finding or comment
answered: <n>           # threads replied to and resolved without a code change (local: declined)
flagged: <n>            # left open for a human (surface / flagged)
simplify_recipes: <n | not run>
narrative: <changed | unchanged>   # changed when an applied fix altered behaviour the PR description names
reproof: <the RUN: line | none affected | no region | not run (<reason>) | blocked: <ids>>
head: <sha after push>  # local: HEAD after the last commit
open:
  - <one line per comment or finding left open, with its reason>
```

A reply without the `APPLY-WORKER v1` line, or one that opens with a refusal or `BLOCKED`, is not a report: set `STOP_REASON = "apply-refused"`, report its first line verbatim, and stop.

## Cross-check — the loop trusts what it observes

| Report says | Observed | The loop uses |
| --- | --- | --- |
| `applied >= 1` | `HEAD_AFTER == HEAD_BEFORE` | `applied = 0`, and adds `apply report mismatch (no new commit)` to the iteration's summary |
| `answered >= 1` | `unresolved_thread_count()` did not drop (local: `open_findings(BUS)` did not drop) | `answered = 0`, with the same note |
| `applied == 0`, `answered == 0` | open threads dropped (local: `open_findings(BUS)` dropped) | the drop counts as progress; a head move alone never does, because sub-step C commits on its own |

Read `HEAD_AFTER` from the remote in PR mode (`gh pr view <n> --json headRefOid -q .headRefOid`) and from `git rev-parse HEAD` in local mode.
`APPLIED_TOTAL` adds the cross-checked `applied + answered`, never the raw report.
