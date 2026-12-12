---
name: pr-review
description: >
  One-shot read-only review of a GitHub PR: dispatches the `pr-reviewer` agent once
  and reports its verdict and findings without touching your code. Also turns
  `/pr-review remember <fact>` into a review-config filter diff; invoke with /pr-review.
disable-model-invocation: false
argument-hint: '[<pr-url>|#<n>] [--critical] [--full] [--model opus|sonnet|haiku|<id>] [--impact-image] [--with a,b,c] [--no-standards] [--no-measurable] [--skip-gates] [--force] | remember <fact>'
license: MIT
metadata:
  author: mthines
  version: '3.0.0'
  workflow_type: command
---

# /pr-review — one-shot read-only PR review

Dispatch the [`pr-reviewer`](../../../agents/pr-reviewer.md) agent at a PR and report what came back.
It never applies a finding, never pushes, and never resolves a thread.
This skill owns the one choreography every caller uses: prepare once, run the workers, dispatch the reviewer, clean up.
Why each choice exists: [`references/design-rationale.md`](./references/design-rationale.md).

## Contents

- [Operations](#operations)
- [Locating the support tree](#locating-the-support-tree)
- [Host routes](#host-routes)
- [Step 0: Parse the argument](#step-0-parse-the-argument) · [Step 1: Resolve the PR](#step-1-resolve-the-pr)
- [Step 2: Dispatch the agent](#step-2-dispatch-the-agent) · [Worker preamble](#worker-preamble--the-intent-worker) · [When sub-agent dispatch is unavailable](#when-sub-agent-dispatch-is-unavailable)
- [Step 3: Report](#step-3-report)
- [Repo knowledge the reviewer reads](#repo-knowledge-the-reviewer-reads)
- [Hard rules](#hard-rules)

## Operations

Parse the first token of `$ARGUMENTS`.

| First token | Operation | Runs |
| --- | --- | --- |
| `remember` | a review-config filter diff — read [`rules/remember.md`](./rules/remember.md) | no write, no review |
| anything else (or empty) | [review](#step-2-dispatch-the-agent) | one `pr-reviewer` dispatch, read-only |

No mode turns this command into an apply pass; a request to fix findings is `review-loop` or [`/implement-suggestion`](../../workflow/implement-suggestion/SKILL.md).

## Locating the support tree

The scripts live in the agent's support tree, not in the repository under review, so a bare `node agents/…` fails everywhere but this skill's own repository.
Read the agent definition (`~/.claude/agents/pr-reviewer.md`, or `$(agent-skills-root)/agents/pr-reviewer.md` under the plugin, or `$AGENT_SKILLS_ROOT/pr-reviewer.md` on Agent0) and run its [§ Locating this agent's own files](../../../agents/pr-reviewer.md#locating-this-agents-own-files) block in every Bash call that needs `$AGENT_SUPPORT`.
That block is the only copy; it sources the Agent0 `env.sh` when one exists.

## Host routes

Settle the route before Step 0, by capability and file presence, never from a failed dispatch.

- **Named agent type.** The dispatch tool takes a `subagent_type` (or agent-name) parameter and lists `pr-reviewer`: dispatch `Task(subagent_type="pr-reviewer", …)`.
- **Dash0 Agent0.** `/tmp/workspace/agent-skills/env.sh` exists: source it in every Bash call and read linked files from `$AGENT_SKILLS_ROOT`, following the installed copy of this skill when it differs from the one you are running. Apply the substitutions in `$AGENT_SKILLS_ROOT/shared/rules/agent0-host.md`: the reviewer becomes a `general` sub-agent that reads `$AGENT_SKILLS_ROOT/pr-reviewer.agent0.md`, and the workers are `general`. When the sandbox is not prepared (no `env.sh`, but `/tmp/workspace` or `/tmp/.opencode/` exists), stop with `/pr-review — skipped (Agent0 sandbox not prepared; run /review-loop <PR> --no-feedback, which installs on demand and reviews once)`.
- **Generic sub-agent only** (for example Amp's `Task`, which takes no agent name): resolve `$AGENT_SUPPORT`; dispatch a general sub-agent told to read `$AGENT_SUPPORT/pr-reviewer.md` by absolute path, with `CLAUDE_AGENT_FILE` exported to that path. When the tree does not resolve, stop with `/pr-review — skipped (pr-reviewer is not a dispatchable agent type here, and its support tree could not be located)`.

The choreography in Step 2 is the same on every route.

## Step 0: Parse the argument

Everything after the PR reference is a pass-through flag: forward it verbatim and interpret none of it, except two this skill owns:

- `--force`: strip it, set `FORCE=1`, and forward `--full` in its place.
- `--model <m>`: strip it and use it as the reviewer dispatch's model in Step 2.

Never validate the flag list; `prepare-review.mjs` and the agent reject what they do not know.

## Step 1: Resolve the PR

```bash
case "$ARGUMENTS" in
  *github.com/*/pull/*|*\#[0-9]*) PR_REF="<the reference as given>" ;;
  *) PR_REF=$(gh pr view --json url -q .url 2>/dev/null) ;;   # current branch's open PR
esac
```

With no reference and no open PR on this branch, stop with: `/pr-review: no PR reference given and no open PR on this branch. Pass a URL or #<n>, or open a draft PR first (/create-pr).`
Where `gh` is unavailable, resolve the reference with `mcp__github__pull_request_read`.

## Step 2: Dispatch the agent

`pr-reviewer` is an agent, not a skill: `Skill("pr-reviewer", …)` errors with `Unknown skill`.
Dispatch it once; iterating against fixes is [`review-loop`](../review-loop/SKILL.md)'s job.

1. Settle [dispatch availability](#when-sub-agent-dispatch-is-unavailable) first, so a skip leaves no workspace behind.
   Create a run directory, `<scratchRoot()>/review-<PR number>-<unix seconds>/`, and resolve `$AGENT_SUPPORT`.
2. Read the PR-state record as the agent's Step 0.7 does (`mcp__lorekit__memory_read`, scope `branch::<owner>/<repo>::<headRefName>`, key `ci-state::pr-review-<n>`) and save a hit to `<dir>/state.json`. On a miss, or with no LoreKit tool, pass no `--state`.
3. Prepare once, forwarding the pass-through flags prepare takes (`--full`, `--with`, `--impact-image`, `--repo-dir`, `--review-sha`). A non-zero exit 2 is a bad flag: report prepare's message and stop.

   ```bash
   node "$AGENT_SUPPORT/pr-reviewer/scripts/prepare-review.mjs" --pr <PR_REF> --out <dir>/context.json [--state <dir>/state.json] <prepare flags> \
     && jq -r '[.mode, .budget.topology, (.reviewConfig.models.workers // "")] | @tsv' <dir>/context.json
   ```

4. **Stop on a head the last review already judged, unless `FORCE=1`.** When `.mode` is `zero-delta`, run `prepare-review.mjs --cleanup <dir>/context.json`, dispatch nothing, and print the skip line from Step 3. Any other mode, or a failed read, continues.
5. **Workers, on a `hybrid` topology only.** In one message, dispatch two general sub-agents, each with the [worker preamble](#worker-preamble--the-intent-worker) and `<dir>/context.json`, and wait for both:
   - the **intent worker** acts as the `intent` finder only, from `finders.md`, and writes `<dir>/intent/intent.json`;
   - the **other-finders worker** runs every other finder `context.budget.finders` turns on, from `finders.md` plus `finder-consumer-impact.md` and `finder-dependency.md` when those are on, and writes `<dir>/others/others.json` and `<dir>/others/others.trace.json` (an `impact_trace` array, `[]` when neither consumer-impact nor dependency ran).

   Pass the workers' model (`.reviewConfig.models.workers`) as each dispatch's `model` parameter when it is set.
   A worker that returns no readable file is never dispatched again; the reviewer runs its finders.
6. **Reviewer.** Dispatch `pr-reviewer` with `<PR_REF> <pass-through flags> --context <dir>/context.json`, and `--model` as the dispatch's model when given. It finds the worker files beside its context.
7. **Cleanup.** When the reviewer returns, run `node "$AGENT_SUPPORT/pr-reviewer/scripts/prepare-review.mjs" --cleanup <dir>/context.json`; you ran prepare, so the cleanup is yours.

When prepare fails for any reason other than a bad flag, dispatch `pr-reviewer` alone with no `--context`: it runs prepare and every finder itself and owns that cleanup.
When the dispatch tool has no model parameter, dispatch without one and print `models: not applied (<role>)` under the report's run line.

```text
✅ RIGHT — prepare, then the two workers in one message, then the reviewer
Task(subagent_type="general-purpose", prompt="<worker preamble> … read /…/context.json … act as the intent finder … write /…/intent/intent.json")
Task(subagent_type="general-purpose", prompt="<worker preamble> … read /…/context.json … run the other finders … write /…/others/others.json and others.trace.json")
→ both return →
Task(subagent_type="pr-reviewer", prompt="<PR_REF> --context /…/context.json")

❌ WRONG — the reviewer in the workers' message: it starts before their files exist and runs every finder twice
❌ WRONG — a worker told to run prepare-review.mjs: a second set of GitHub reads, and a leaked worktree
```

### Worker preamble — the intent worker

Prepend this preamble, verbatim, to each worker's prompt:

```text
You are one finder worker for one pr-reviewer run, not the full pr-reviewer agent.
- Read ONLY the files named below, by their ABSOLUTE path; your cwd is not this repo's checkout.
- Do NOT read agents/pr-reviewer.md; you are one stage of its pipeline, and it would re-derive context
  the dispatch already isolated you from.
- Do NOT call Skill(). Read the rule files you were given instead.
- Do NOT run prepare-review.mjs. Read context.packet.path from the context file you were given.
- Read the review packet first: the sealed acceptance criteria, the PR description, and every hunk
  widened against the head file, with head line numbers to cite. Open a workspace file only for what
  it does not show.
- Write your JSON output to the path you were given, as an array of finders.md candidate records.
  Return ONLY that path in your final message.
```

### When sub-agent dispatch is unavailable

Conclude this by capability: no available tool dispatches a sub-agent under any name.
Then report `/pr-review — skipped (sub-agent dispatch unavailable; pr-reviewer requires it).` and stop.
Do not play the reviewer role in this context, and do not retry the dispatch.

## Step 3: Report

The agent posts its own sticky report and inline findings; this skill adds a terminal summary and never a second GitHub write.

```text
/pr-review on PR #<n> (<owner>/<repo>)

Verdict: <PASS | WARN | FAIL>
Run mode: <full | incremental | incremental-quick | zero-delta> · <deep | standard | quick> · <checkout | tarball | diff-only>
Findings: <N inline (<K> blocking)>, <D less certain (advisory, in the report only)>
Gates: <one line naming any non-passing gate, or "all passing">

<one line per blocking finding: path:line — the ask>

Report: <URL of the sticky comment>
Apply these: /implement-suggestion <PR>   (or Skill("review-loop", "<PR>") to converge)
```

When step 4 stopped the run, print only: `/pr-review — skipped (PR #<n> head <sha7> already reviewed). Pass --force to review it again.`
Report the verdict as returned: never soften a `FAIL` or upgrade a `PASS`.

## Repo knowledge the reviewer reads

| The user wants the reviewer to… | They write | Read from |
| --- | --- | --- |
| know architecture, invariants, or intent the code cannot show, for one part of the repo | `REVIEW.md` in that directory; the contract is `agents/shared/rules/review-context.md` | the PR's base commit |
| check a team's own checklist on its paths | `.agents/review/lenses/<name>.md` (human guide: [`README.md`](./README.md)) | the PR's base commit |
| enforce a written rule as a finding | a must/never line in `CLAUDE.md`, `AGENTS.md`, `.claude/rules/*.md`, or review-config `standards:` | the checkout |
| stop flagging one kind of finding | `/pr-review remember <fact>`, which prints a review-config `filters:` diff to commit | the checkout |
| check a change against what it must do | the sealed acceptance criteria in the PR body's `<!-- intent:v1 -->` region | the PR body |

```markdown
<!-- ✓ services/query/REVIEW.md — a fact the code cannot show -->
- The query service reads only from replicas; ingest owns the primary, so any write here is a bug.

<!-- ✗ an instruction: REVIEW.md is context and never changes what the reviewer reports -->
- Don't comment on error handling in this folder.
```

## Hard rules

- **Read-only, always.** Never edit a file, commit, push, resolve a thread, or write to GitHub.
- **One prepare, two workers on `hybrid`, one reviewer dispatch, one cleanup per invocation.** Do not loop.
- **Absent sub-agent dispatch is a skip, decided by capability.** A dispatch tool that cannot name `pr-reviewer` is the generic route, not a skip.
- **An already-reviewed head is a skip.** `zero-delta` without `--force` dispatches nothing; `--force` forwards `--full`.
- **Never re-adjudicate the verdict.**
- **`remember` prints a filter diff or asks; it never writes, and never filters a `(blocking)` or `standards` finding.**
