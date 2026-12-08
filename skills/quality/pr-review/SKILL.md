---
name: pr-review
description: >
  One-shot read-only review of a GitHub PR: dispatches the `pr-reviewer` agent once
  and reports its verdict and findings without touching your code. Also writes
  maintainer relevance rules via `/pr-review remember <fact>`; invoke with /pr-review.
disable-model-invocation: false
argument-hint: '[<pr-url>|#<n>] [--critical] [--full] [--depth quick|standard|deep|max] [--model opus|sonnet|haiku|<id>] [--effort high] [--thoroughness 0..1] [--finder-passes 1|2] [--impact-image] [--with a,b,c] [--no-holistic] [--no-escalate] [--no-standards] [--skip-gates] [--fix-links] [--force] | remember <fact>'
license: MIT
metadata:
  author: mthines
  version: '2.0.3'
  workflow_type: command
---

# /pr-review — one-shot read-only PR review

Dispatch the [`pr-reviewer`](../../../agents/pr-reviewer.md) agent at a PR and report what came back.
It **never applies a finding, never pushes, and never resolves a thread**.
Why each choice below exists: [`references/design-rationale.md`](./references/design-rationale.md).

## Contents

- [Operations](#operations)
- [Before Step 0: on a Dash0 Agent0 host](#before-step-0-on-a-dash0-agent0-host)
- [Before Step 0: on a generic host](#before-step-0-on-a-generic-host-no-named-pr-reviewer-agent-type)
- [Step 0: Parse the argument](#step-0-parse-the-argument) · [Step 1: Resolve the PR](#step-1-resolve-the-pr)
- [Step 2: Dispatch the agent](#step-2-dispatch-the-agent) · [Worker preamble](#worker-preamble--the-intent-worker) · [When sub-agent dispatch is unavailable](#when-sub-agent-dispatch-is-unavailable)
- [Step 3: Report](#step-3-report)
- [Repo knowledge the reviewer reads](#repo-knowledge-the-reviewer-reads)
- [Locating the support tree](#locating-the-support-tree)
- [Hard rules](#hard-rules)

## Operations

Parse the **first token** of `$ARGUMENTS`.

| First token | Operation | Runs |
| --- | --- | --- |
| `remember` | memory write — read [`rules/remember.md`](./rules/remember.md) | one `mcp__lorekit__memory_write`, no review |
| anything else (or empty) | [review](#step-2-dispatch-the-agent) | one `pr-reviewer` dispatch, read-only |

No mode turns this command into an apply pass; a request to fix findings is `review-loop` or [`/implement-suggestion`](../../workflow/implement-suggestion/SKILL.md) ([which command](./references/design-rationale.md#which-review-command)). Inside `review-loop`, `--no-feedback` is this command's report-only counterpart.

## Before Step 0: on a Dash0 Agent0 host

Agent0 cannot dispatch the custom `pr-reviewer` type, and its import can hold this `SKILL.md` alone.
Settle this before Step 0 and before any dispatch, by file presence and never from a failed dispatch.
It governs the review operation; `remember` dispatches nothing and resolves its tree on its own.

- **Prepared** — `/tmp/workspace/agent-skills/env.sh` exists. Source it (`. /tmp/workspace/agent-skills/env.sh`) in every Bash call; it exports `AGENT_SUPPORT`, `AGENT_SKILLS_ROOT`, and `AGENT_SKILLS_COMMIT`.
  **Read linked files from the install, never from the imported folder:** this skill's `rules/` and `references/` from `$AGENT_SKILLS_ROOT/skills/pr-review/`, a sibling skill from `$AGENT_SKILLS_ROOT/skills/<name>/`, and every `agents/<path>` link from `$AGENT_SKILLS_ROOT/<path>`.
  When `$AGENT_SKILLS_ROOT/skills/pr-review/SKILL.md` differs from the copy you are running, or you cannot compare them, follow the installed copy: **the installed copy at `$AGENT_SKILLS_COMMIT` wins**, because the files it links come from that commit.
  Then make the dispatch substitutions in `$AGENT_SKILLS_ROOT/shared/rules/agent0-host.md`: `pr-reviewer` becomes a `general` sub-agent that reads `$AGENT_SKILLS_ROOT/pr-reviewer.agent0.md`, and the intent worker's type is `general`.
  **Step 2 runs workers first on this host.** A sub-agent here cannot dispatch, so the reviewer cannot isolate any finder itself. On `hybrid`, step 4 sends two `general` workers in one message instead of the worker and the reviewer: the intent worker and the other-finders worker, each with the prompt `$AGENT_SKILLS_ROOT/pr-reviewer/rules/agent0-runtime.md` § Phase D lists, writing `<dir>/intent/intent.json` and `<dir>/others/others.json` (plus `<dir>/others/others.trace.json`).
  Stamp it beside the intent stamp with `mkdir -p <dir>/others && date +%s > <dir>/others/dispatched_at`. When both return, dispatch the reviewer alone with `<PR_REF> <pass-through flags> --context <dir>/context.json`, with no `--intent-from` and no `INTENT_WAIT:` line: it finds both files beside its context. Step 5b's pass-2 workers join the worker message. On `in-context`, step 5 is unchanged.
- **Unprepared** — no `env.sh`, but `/tmp/workspace`, `/tmp/.opencode/skills/`, or `/tmp/.opencode/agents/general.md` exists. This skill does not install. Stop with `/pr-review — skipped (Agent0 sandbox not prepared; run /review-loop <PR> --no-feedback, which installs on demand and reviews once)`. After that install, `/pr-review` takes the prepared branch.
- **Neither** — not Agent0. Continue with [Before Step 0: on a generic host](#before-step-0-on-a-generic-host-no-named-pr-reviewer-agent-type).

## Before Step 0: on a generic host (no named `pr-reviewer` agent type)

Not every harness with a sub-agent dispatch tool lets you ask for an agent by name — Amp's `Task` takes a prompt, a description, and an id, never a `subagent_type`, so `pr-reviewer` can never be dispatched as a named type there.
That is not Agent0 either, so the section above does not apply, and the bundle, the install script, and the compiled `pr-reviewer.agent0.md` do not exist on this host.

Settle this the same way Step 2 settles dispatch availability: by capability, never by a failed call.

- **This dispatch tool takes a `subagent_type` (or equivalent agent-name) parameter, and its published agent types include `pr-reviewer`.** Continue with Step 0 and Step 2's `Task(subagent_type="pr-reviewer", …)` form unchanged.
- **It does not — no such parameter exists, or its list omits `pr-reviewer`.** Resolve `$AGENT_SUPPORT` per [Locating the support tree](#locating-the-support-tree) below.
  - **It resolves.** Continue with Step 0; at Step 2, follow [`review-loop`'s `rules/general-host.md`](../review-loop/rules/general-host.md) instead of the `Task(subagent_type="pr-reviewer", …)` form — read it once, here, substituting `<PR_REF> <pass-through flags>` for its `<PR-URL>` and this skill's own run directory for its `<dir>`. The rest of Step 2 (models, worker preamble, dispatch-unavailable skip) is unchanged, except that this route sends no intent worker and passes no `--context`: the dispatched sub-agent runs `prepare-review.mjs` itself.
  - **It does not resolve either.** Stop with `/pr-review — skipped (pr-reviewer is not a dispatchable agent type here, and its support tree could not be located)`. Never review in this context instead.

This changes nothing about `remember`, which resolves its own tree and dispatches nothing.

## Step 0: Parse the argument

Everything after the PR reference is a **pass-through flag**: forward it verbatim and interpret none of it — except `--force`, which this skill owns ([Step 2, item 3b](#step-2-dispatch-the-agent)): strip it, set `FORCE=1`, and forward `--full` in its place.

```bash
# Known agent flags, listed for the argument-hint only — NOT a validation allowlist.
#   --critical --full --depth deep --model sonnet --with a,b,c --no-holistic --no-escalate
#   --no-standards --skip-gates --fix-links
```

**Never validate the flag list.** Let the agent reject what it does not know.

## Step 1: Resolve the PR

```bash
case "$ARGUMENTS" in
  *github.com/*/pull/*|*\#[0-9]*) PR_REF="<the reference as given>" ;;
  *) PR_REF=$(gh pr view --json url -q .url 2>/dev/null) ;;   # current branch's open PR
esac
```

If no reference was given **and** the current branch has no open PR, stop with one line:

```text
/pr-review: no PR reference given and no open PR on this branch. Pass a URL or #<n>, or open a draft PR first (/create-pr).
```

`pr-reviewer` has no PR-less mode.
Where `gh` is unavailable, resolve the reference with `mcp__github__pull_request_read` instead; a missing `gh` is never a reason to skip the review.

## Step 2: Dispatch the agent

`pr-reviewer` is an **agent, not a skill**.

```text
✅ RIGHT — through the harness's sub-agent dispatch tool
Task(subagent_type="pr-reviewer", prompt="<PR_REF> <pass-through flags>")

❌ WRONG — there is no skill by that name; this errors with `Unknown skill: pr-reviewer`
Skill("pr-reviewer", …)
```

The dispatch tool is named `Task` in the Claude Code CLI and `Agent` in the Claude Agent SDK harness behind Claude Code on the web; use whichever this session exposes — any tool taking a `subagent_type` parameter is it.
Dispatch **once**; iterating against fixes is [`review-loop`](../review-loop/SKILL.md)'s job.

**Prepare once, then send the intent worker in the same message when the budget says `hybrid`.**

1. Settle [dispatch availability](#when-sub-agent-dispatch-is-unavailable) first: a skip must not
   leave a prepared workspace behind.
   Pick a run directory, `<scratchRoot()>/review-<PR number>-<unix seconds>/`, and create it.
   Resolve `$AGENT_SUPPORT` per [Locating the support tree](#locating-the-support-tree).
2. Read the PR-state record exactly as the agent's Step 0.7 does — `mcp__lorekit__memory_read`,
   scope `branch::<owner>/<repo>::<headRefName>`, key `ci-state::pr-review-<n>` — and save a hit to
   `<dir>/state.json`. Skip it under `--isolated`; on a miss, or with no LoreKit tool, pass no `--state`.
3. Run prepare once, forwarding only the pass-through flags it takes (`--full`, `--effort`,
   `--depth`, `--thoroughness`, `--finder-passes`, `--impact-image`, `--with`, `--isolated`, `--pin-head`, `--repo-dir`; add `--review-sha <sha> --isolated`
   when the pass-through flags carry `--review-sha`), and read the topology on the same command.
   Never forward `--model`: it is a dispatch setting this skill applies in step 4, and prepare exits 2 on an argument it does not know.
   A bad flag or flag combination exits 2 here, before any model turn: report prepare's message and stop.

3b. **Stop on a head the last review already judged, unless `FORCE=1`.**
   Read `jq -r '[.mode, .priorRun.priorSha] | @tsv' <dir>/context.json`.
   When `.mode` is `zero-delta` and `FORCE=0`, run `prepare-review.mjs --cleanup <dir>/context.json`, dispatch nothing, and print the skip line from Step 3.
   Any other mode, a missing `.mode`, or a failed read continues: never stop on a state you could not read.
   `FORCE=1` skips this check, and the `--full` it forwards makes the reviewer review the whole head rather than return the zero-delta gate check.

   ```bash
   node "$AGENT_SUPPORT/pr-reviewer/scripts/prepare-review.mjs" --pr <PR_REF> --out <dir>/context.json [--state <dir>/state.json] <prepare flags> \
     && jq -r '.budget.topology' <dir>/context.json && node "$AGENT_SUPPORT/pr-reviewer/scripts/review-telemetry.mjs" dispatch --run-dir <dir> \
     && mkdir -p <dir>/intent && date +%s > <dir>/intent/dispatched_at
   ```

   Write whole seconds (`%s`); BSD `date` has no `%N`.
   When the repo asked for a second finder pass, stamp it too:

   ```bash
   if [ "$(jq -r '.budget.finderPasses // 1' <dir>/context.json)" = 2 ]; then mkdir -p <dir>/pass2 && date +%s > <dir>/pass2/dispatched_at; fi
   ```

4. Pick the models once (`$AGENT_SUPPORT/pr-reviewer/rules/arguments.md`, § The model axis):
   - the reviewer's model is `--model` when given, else none (the agent's own `model: opus`);
   - the workers' model is `jq -r '.reviewConfig.models.workers // empty' <dir>/context.json`, else none.

   Pass a chosen model as the dispatch tool's `model` parameter on that dispatch only.
   When the dispatch tool has no model parameter, dispatch without one and print `models: not applied (<role>)` under the report's run line; never invent another mechanism.

   On `hybrid`, in **one message**, dispatch both (on a Dash0 Agent0 host, the workers-first shape in [Before Step 0](#before-step-0-on-a-dash0-agent0-host) replaces this step):
   - `pr-reviewer` with `<PR_REF> <pass-through flags> --context <dir>/context.json --intent-from <dir>/intent/intent.json`,
     then a new line `INTENT_WAIT: ` followed by the wait command below with `<dir>` and `$AGENT_SUPPORT` already resolved to absolute paths.
     The worker runs beside the reviewer, so the file does not exist when the reviewer starts; the reviewer runs this line at its Step 2.6b, after verifying its own candidates, replaces `<N>` with its own running tool-call count (the only part the caller cannot know), and never replaces the line with `ls` or `cat`:

     ```bash
     node "$AGENT_SUPPORT/pr-reviewer/scripts/review-telemetry.mjs" step intent-wait --attr tool_calls_so_far=<N> --run-dir <dir>; node "$AGENT_SUPPORT/pr-reviewer/scripts/review-telemetry.mjs" worker intent import --from <dir>/intent --done <dir>/intent/intent.json --wait 540 --run-dir <dir>; cat <dir>/intent/intent.json
     ```

   - a general-purpose worker (the harness's general sub-agent type) with the [worker preamble](#worker-preamble--the-intent-worker),
     told to read `<dir>/context.json`, `finders.md`, and the review packet the context names, act as
     the `intent` finder only, and write its candidates to `<dir>/intent/intent.json` as a JSON array.
     It never runs `prepare-review.mjs`.
5. On `in-context` (the budget's topology, e.g. a lean quick routing or a small incremental re-review) — dispatch
   `pr-reviewer` alone with `--context <dir>/context.json`, and no worker.
5b. When `budget.finderPasses` is `2`, add two more general workers to the message from step 4 or 5,
   whichever topology: both get the [worker preamble](#worker-preamble--the-intent-worker) and
   `<dir>/context.json`, and neither runs `prepare-review.mjs`.
   - `intent-2` acts as the `intent` finder only and writes `<dir>/pass2/intent.json`;
   - `other-finders-2` runs every other finder `budget.finders` turns on, from `finders.md` (plus
     `finder-consumer-impact.md` and `finder-dependency.md` when those are on), and writes
     `<dir>/pass2/others.json`.

   Pass the reviewer nothing extra: it finds `<dir>/pass2/` beside its `--context` file and unions both
   passes; `finalize.mjs` names any pass-2 unit that never delivered
   (`agents/pr-reviewer/rules/dispatch-topology.md` § Two finder passes).
6. When every dispatch has returned, release the workspace: you ran prepare, so the cleanup is yours,
   never the reviewer's.

   ```bash
   node "$AGENT_SUPPORT/pr-reviewer/scripts/prepare-review.mjs" --cleanup <dir>/context.json
   ```

If prepare exits non-zero, dispatch `pr-reviewer` alone with no `--context`: it runs prepare itself, owns that workspace's cleanup, and runs intent in-context.
The agent reads the intent file only after verifying its own candidates, and runs intent itself if the worker failed ([`dispatch-topology.md` § The two topologies](../../../agents/pr-reviewer/rules/dispatch-topology.md#the-two-topologies)).

```text
✅ RIGHT — prepare once, then one message, two dispatches
Task(subagent_type="general-purpose", prompt="<worker preamble> … read /…/context.json … act as the intent finder … write /…/intent/intent.json")

Task(subagent_type="pr-reviewer", prompt="<PR_REF> --context /…/context.json --intent-from /…/intent/intent.json\nINTENT_WAIT: node /…/review-telemetry.mjs step intent-wait --attr tool_calls_so_far=<N> --run-dir /…; node /…/review-telemetry.mjs worker intent import --from /…/intent --done /…/intent/intent.json --wait 540 --run-dir /…; cat /…/intent/intent.json")

❌ WRONG — no INTENT_WAIT line: a reviewer that runs `ls /…/intent` once sees an empty directory, reads it as "the worker failed", and finishes without the intent candidates
❌ WRONG — the worker in a second message: the reviewer's wait becomes the worker's full runtime
❌ WRONG — a worker told to run prepare-review.mjs: a second set of GitHub reads, and a leaked worktree
```

### Worker preamble — the intent worker

The intent worker Step 2 dispatches gets this preamble prepended to its prompt, verbatim:

```text
You are the intent worker for one pr-reviewer run, not the full pr-reviewer agent.
- Read ONLY the file(s) named below, by their ABSOLUTE path — never a bare relative path; your
  cwd is not guaranteed to be this repo's checkout.
- Do NOT read agents/pr-reviewer.md. It is the full agent's own document; you are one finder of
  its pipeline, dispatched with exactly the context that finder needs, and reading it would
  re-derive context the dispatch already isolated you from (and burn the tokens doing it).
- Do NOT call Skill(). Read the rule file(s) you were given instead.
- Do NOT run prepare-review.mjs. The context file you were given is already prepared; read
  context.packet.path from it.
- Read the review packet first (context.packet.path): the PR description and every hunk widened
  against the head file, with head line numbers you cite directly. Open a workspace file only for
  what it does not show — a caller, a definition, or a file its index marks "listed".
- Write your JSON output to the path you were given. Return ONLY that path in your final message
  — never the payload inline. The reviewer reads the file from disk; a payload returned as text
  spends context neither side needs to spend.
```

### When sub-agent dispatch is unavailable

Conclude this by capability — **no** available tool dispatches a sub-agent under **any** name — never from the absence of the name `Task`.
Then report the skip and stop:

```markdown
/pr-review — skipped (sub-agent dispatch unavailable; pr-reviewer requires it).
```

**Do not play the reviewer role in this context, and do not retry the dispatch.**
Where another process reviews the PR instead (a review bot, a CI-triggered agent), the supported path is `/implement-suggestion <PR> --watch`.

## Step 3: Report

The agent posts its own sticky report comment and inline findings.
This skill adds a terminal summary and nothing else — never a second GitHub write.

```text
/pr-review on PR #<n> (<owner>/<repo>)

Verdict: <PASS | WARN | FAIL>
Run mode: <full | incremental | incremental-quick | zero-delta> · <deep | standard | quick> · <checkout | tarball | diff-only>
Findings: <N inline (<K> blocking)>, <D less certain (unconfirmed, advisory — in the report only)>
Gates: <one line naming any non-passing gate, or "all passing">

<one line per blocking finding: path:line — the ask>

Report: <URL of the sticky comment>
Apply these: /implement-suggestion <PR>   (or Skill("review-loop", "<PR>") to converge)
```

When step 3b stopped the run, print only this line — there is no verdict, no findings, and no GitHub write:

```text
/pr-review — skipped (PR #<n> head <sha7> already reviewed). Pass --force to review it again.
```

Surface blocking findings and non-passing gates prominently — this summary is the only place the result reaches the user.
Report the verdict **as returned**: never soften a `FAIL` or upgrade a `PASS`.

## Repo knowledge the reviewer reads

When a user asks how to give the reviewer knowledge of their repo, answer with this table; every row is read automatically, with no flag.

| The user wants the reviewer to… | They write | Read from |
| --- | --- | --- |
| know architecture, invariants, or intent the code cannot show, for one part of the repo | `REVIEW.md` in that directory (the root one covers everything); the contract is `agents/shared/rules/review-context.md` | the PR's base commit |
| check a team's own checklist on its paths, from the next PR on | `.agents/review/lenses/<name>.md` (no registration; human guide: [`README.md`](./README.md)) | the PR's base commit |
| enforce a written rule as a finding | a must/never line in `CLAUDE.md`, `AGENTS.md`, `.claude/rules/*.md`, or review-config `standards:` | the checkout; review config from the base |
| stop or start flagging one kind of finding | `/pr-review remember <fact>` or review-config `filters:` | relevance memory; the base |

```markdown
<!-- ✓ services/query/REVIEW.md — a fact the code cannot show -->
- The query service reads only from replicas; ingest owns the primary, so any write here is a bug.

<!-- ✗ an instruction: REVIEW.md is context and never changes what the reviewer reports -->
- Don't comment on error handling in this folder.
```

## Locating the support tree

The scripts live in the `pr-reviewer` agent's support tree, not in the repository you are standing in, so a bare `node agents/…` exits `MODULE_NOT_FOUND` everywhere but this skill's own repository.
Resolve it in the same Bash call that uses it — Agent0 exports it from `env.sh`; elsewhere resolve it the way the agent does (its § Locating this agent's own files):

```bash
[ -f /tmp/workspace/agent-skills/env.sh ] && . /tmp/workspace/agent-skills/env.sh   # Agent0: exports AGENT_SUPPORT
if [ -z "$AGENT_SUPPORT" ]; then
  resolve() {  # portable readlink -f
    [ -e "$1" ] || return 1
    ( cd "$(dirname "$1")" && t=$(basename "$1")
      while [ -L "$t" ]; do d=$(readlink "$t"); cd "$(dirname "$d")" || return 1; t=$(basename "$d"); done
      printf '%s/%s\n' "$(pwd -P)" "$t" )
  }
  AGENT_MD=$(resolve "${CLAUDE_AGENT_FILE:-$HOME/.claude/agents/pr-reviewer.md}" \
    || resolve "$(agent-skills-root 2>/dev/null)/agents/pr-reviewer.md" || echo "")   # plugin: bin/agent-skills-root
  AGENT_SUPPORT="${AGENT_MD%/pr-reviewer.md}"
fi
```

## Hard rules

- **Read-only, always.** Never edit a file, commit, push, resolve a thread, or write to GitHub — the agent posts its own sticky report and inline findings.
- **One prepare, one review dispatch per invocation, plus the intent worker in the same message when the budget is `hybrid`, and the two pass-2 workers when `budget.finderPasses` is `2`. Do not loop.** The caller that ran prepare runs `--cleanup`.
- **Absent sub-agent dispatch is a skip, not a fallback — and it is a capability test, not a name test.** Never review in this context and label it a `pr-reviewer` review, and never retry the dispatch. A dispatch tool that cannot be asked for `pr-reviewer` by name is not absent dispatch: it is the generic-host route above, not a skip.
- **An already-reviewed head is a skip, not a review.** `.mode == "zero-delta"` without `--force` dispatches nothing; `--force` forwards `--full`, never `--force`.
- **Never re-adjudicate the verdict.** Report `PASS` / `WARN` / `FAIL` as returned, with the blocking findings named.
- **`remember` writes an `fp`-keyed rule with `explicit: true`, or asks** — never an invented key — and never suppresses a `standards` or `(blocking)` finding ([`rules/remember.md`](./rules/remember.md)).
