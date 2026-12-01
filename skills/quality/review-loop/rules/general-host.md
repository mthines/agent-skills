---
title: Generic-host dispatch — running review-loop with no named `pr-reviewer` agent type
impact: HIGH
tags:
  - review-loop
  - generic
  - cross-harness
  - dispatch
  - telemetry
---

# Generic-host dispatch

Both `review-loop` and `/pr-review` assume a harness that dispatches a named custom agent (`pr-reviewer`) and resolves `Skill()` from the filesystem.
[`agent0-runtime.md`](./agent0-runtime.md) (and `/pr-review`'s own Agent0 section) covers the one other harness this repo already has a bundle and an install script for.
A third shape exists and needs neither: a host whose dispatch tool has no concept of a named agent type at all.
Amp's `Task` is this shape — it takes a prompt, a description, and an id, never a `subagent_type` — so `pr-reviewer` can never be asked for by name, and the host is not Agent0 either (`/tmp/workspace` and the opencode signals never exist).

This file is `review-loop`'s **Step 0 row 5**, `REVIEWER_ROUTE == "generic"`, and `/pr-review`'s own "Before Step 0: on a generic host" section — both read it rather than restating it, substituting their own PR reference and run directory for `<PR-URL>` and `<dir>` below.
It does not need a compiled bundle, an install script, or a constraints file: `agents/pr-reviewer.md` and its support tree are already on disk, because `$AGENT_SUPPORT` resolving (this route's own precondition) means this session can already read them.
Dispatch a `general`-purpose sub-agent straight at the real file, with the one thing a generic dispatch needs that a named one gets for free — its own anchor.

## Contents

- [Resolve `$AGENT_SUPPORT` once per iteration](#resolve-agentsupport-once-per-iteration)
- [Sub-step A — one dispatch, the agent's own anchor exported first](#sub-step-a--one-dispatch-the-agents-own-anchor-exported-first)
- [What this route does not try](#what-this-route-does-not-try)

---

## Resolve `$AGENT_SUPPORT` once per iteration

Follow [`../pr-review/SKILL.md` § Locating the support tree](../../pr-review/SKILL.md#locating-the-support-tree) verbatim — the exact resolution the named route's `prepare-review.mjs` call already depends on, and the same test Step 0 row 5 runs to choose this route over row 6's skip.
Re-run it (or carry the printed value forward literally) in every later Bash call that needs it: shell state does not persist between tool calls, the same reason `agents/pr-reviewer.md` re-states its own resolve block at every site that needs it.

## Sub-step A — one dispatch, the agent's own anchor exported first

Unlike the named and Agent0 routes, **do not pre-run `prepare-review.mjs` or send a separate intent-worker dispatch here.**
The dispatched sub-agent runs the whole agent body itself, from its own Step 0 — exactly as the named route's no-dispatch fallback already does when `prepare-review.mjs` fails (`SKILL.md` § Sub-step A — the named dispatch: "dispatch `pr-reviewer` alone with no `--context`").
One dispatch per iteration:

```text
<dispatch>(
  subagent_type: "general",   # or whatever this host calls its general-purpose type
  description:   "pr-reviewer pass on PR #<n>",
  prompt: |
    export CLAUDE_AGENT_FILE=<AGENT_SUPPORT>/pr-reviewer.md
    Read that file and follow it exactly, from Step 0, as the pr-reviewer agent.
    Review <PR-URL> once, read-only. <--critical, if set>
    Re-run the export line above at the start of every later Bash call this review makes — shell
    state does not persist between tool calls, and the agent's own Step 0.1 depends on this variable
    to find its scripts, including review-telemetry.mjs. Skipping it is not a smaller review; it is
    one `finalize.mjs` cannot mark complete.
    End your final message with the verdict line (PASS | WARN | FAIL), the count of new actionable
    findings, and the sticky report URL.
)
```

Four properties of this shape are load-bearing:

- **The exported anchor, not the dispatch tool's `subagent_type`, is what lets the sub-agent resolve `$AGENT_SUPPORT`.** Without it the dispatched run's own Step 0.1 resolve chain has nothing to try beyond `$HOME/.claude/agents/pr-reviewer.md` and `agent-skills-root`, neither of which exists on a bare generic host; it then cannot find `review-telemetry.mjs`, cannot mark `finders`, `consolidate`, or `verify`, and `finalize.mjs` caps the verdict at `WARN` with `review incomplete: …` — whatever it found. This is the exact failure this route exists to close ([`agents/pr-reviewer/rules/run-telemetry.md` § This is not optional bookkeeping](../../../../agents/pr-reviewer/rules/run-telemetry.md#this-is-not-optional-bookkeeping)).
- **Name the resolved, literal path, never `$AGENT_SUPPORT` as a bare variable.** The dispatched sub-agent starts a fresh context and does not inherit this shell's variables; substitute the printed value into the prompt text itself.
- **Never pass `--context`.** This route never pre-runs `prepare-review.mjs`, so there is no context file to hand the sub-agent, and the dispatched run owns its own workspace and its own cleanup — never this skill's.
- **A reply that opens with a refusal or a `BLOCKED` line is not a review.** Set `STOP_REASON = "reviewer-refused"`, report the reply's first line verbatim, and stop — never read it as `NEW_FINDINGS == false`, which would converge an unreviewed PR. Identical to the Agent0 route's own rule (`rules/agent0-runtime.md` § Sub-step A).

```text
# RIGHT — the resolved path is literal text in the prompt, the anchor export is the prompt's first line
<dispatch>(subagent_type="general", prompt="export CLAUDE_AGENT_FILE=/home/user/agent-skills/agents/pr-reviewer.md\nRead that file and follow it exactly, from Step 0 …")

# WRONG — subagent_type="pr-reviewer" on a host with no such registry: the dispatched sub-agent gets
# only the literal prompt text and never learns to read agents/pr-reviewer.md at all
<dispatch>(subagent_type="pr-reviewer", prompt="<PR-URL>")

# WRONG — the path named, but no export: Step 0.1's resolve chain has nothing but $HOME/.claude and
# agent-skills-root to try, both absent here, so AGENT_SUPPORT stays unresolved and no step gets marked
<dispatch>(subagent_type="general", prompt="Read /home/user/agent-skills/agents/pr-reviewer.md and follow it …")
```

Step 2.5's [post-refresh re-review](./merge.md#post-refresh-re-review--before-the-gates) is a sub-step A dispatch and uses this same prompt shape.
A refusal there is `MERGE_REREVIEW = refused` and the PR is not merged; the loop has already converged, so `STOP_REASON` stays as it was.

## What this route does not try

- **No hybrid intent-worker dispatch and no second finder pass.** Both assume a second dispatch rung this route has not proven out on an unfamiliar host. The dispatched reviewer runs every finder in its own context — `topology: "in-context"`, which it derives itself from holding no further dispatch tool ([`dispatch-topology.md` § Reading a budget into dispatch](../../../../agents/pr-reviewer/rules/dispatch-topology.md#reading-a-budget-into-dispatch)) — and `finalize.mjs` names nothing extra in `RUN_ANOMALY` for this, because no pass-2 or hybrid run was ever planned.
- **No on-demand install, no compiled bundle, no `RUN-CONSTRAINTS.md`.** This route reads the real `agents/pr-reviewer.md` and its real support tree, unmodified, so nothing here can drift from the Claude Code or Agent0 paths' own behavior — a fix to the agent body or its rules reaches every host the next time this skill resolves `$AGENT_SUPPORT`, with no separate bundle to rebuild.
- **This changes no gate, no finding, no verdict.** The review is the review wherever it runs ([`agents/pr-reviewer/rules/agent0-runtime.md` § What this rule does not do](../../../../agents/pr-reviewer/rules/agent0-runtime.md#what-this-rule-does-not-do) says the same of the Agent0 route).
