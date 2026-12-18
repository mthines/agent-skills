# atelier-guard

Keeps an `/atelier` session from moving past unresolved review threads or a merge gate that has
not itself passed, and flags a session that drifts: opens a PR by hand and never records a stage
with `state.mjs`.
The hard gate lives in atelier's scripts (`state.mjs` refuses Ready `proceed` without clear thread
evidence or a real `aw` hand-back for Build `proceed`, `merge-gate.mjs` refuses open threads, no
proof, or no contract); this plugin steers the session, catches a merge or merge-queue command run
with no passing gate call in the session at all — the exact gap `gh pr merge` fell through on
dash0hq/dash0#31309 — catches threads that open after Ready, and catches a session that stops
without ever writing the PR's atelier state. These are the failure modes a hard gate inside the
scripts cannot see, because the scripts only fire when they are called at all; this plugin is the
mechanical backstop for the case where they were not.

Ships for two hosts from one shared decision layer, [`bin/core.mjs`](./bin/core.mjs):

- **Claude Code** — hooks (`hooks/hooks.json` → [`bin/guard.mjs`](./bin/guard.mjs)).
- **Amp** — a plugin ([`index.ts`](./index.ts)), see [§ Amp install](#amp-install) and
  [§ Event mapping](#event-mapping) below.

Both hosts call the same `core.mjs` functions for every decision (what a command does, whether to
deny it, what to inject, when to block a stop), so a change to the rule only needs one file, and
the two hosts cannot drift apart on what counts as a violation.

## Human-approved reseals

An agent requests approval by running a standalone `node <literal intent.mjs path> --seal --reseal --after-build --body-file <absolute path> --was <absolute path of the contract being replaced> --behavior '<what the product does differently>' --reason '<why that is needed>'` command.
The confirmation opens with the behavior change and why it is needed, in plain words, then lists the exact contract edits as detail: criteria added, changed (the differing text, was and now), or removed, and a count of the unchanged ones.
A reseal without `--behavior`, `--reason`, or `--was`, with a criterion id in either text, or whose `--was` file does not hash to the `Sealed:` line the proposal still carries, is blocked.
The confirmation also names the script that will run.
Amp uses a human-only confirmation that can be answered in the thread on a phone; Claude Code returns `permissionDecision: "ask"` for its native command approval.
Approval covers that invocation only, never another reseal, a bypassed hook, or a merge.
Amp reads both files again after confirmation and rejects execution if what the person saw changed while waiting.
Compound commands, shell-expanded paths, missing files, and an unavailable or declined confirmation remain blocked.
The executor must stay connected for a phone approval to run the command.

## Claude Code install

```bash
claude plugin marketplace add mthines/agent-skills
claude plugin install atelier-guard@agent-skills-plugins
```

It needs the `prepare` skill installed (`PREPARE_DIR`, `~/.claude/skills/prepare`, or
`~/.agents/skills/prepare`) with `scripts/threads.mjs`, and an authenticated `gh`.
Without either, every hook stays silent (fails open).

### Claude hooks

Every hook acts only in a session that started `/atelier`: a prompt that starts with `/atelier`
(not `/atelier setup`), or the Skill tool running `atelier`, writes a marker at
`${ATELIER_GUARD_DIR:-~/.claude/state/atelier-guard}/<session_id>.json`.
Markers older than 7 days are pruned.

When the user or Atelier selects session adoption through `--from-session`, the Claude hooks permit PR creation after observing `Skill("create-pr", …)` without requiring `aw`.
The skill judges completion and ownership from the conversation and checkout; the hook observes the declared route, not that semantic decision.
The flag alone never permits a bare `gh pr create`, a later user invocation resets the adoption route, and the merge checks remain unchanged.

```text
✓ user: /atelier --from-session → Skill("create-pr", "--no-post-review") → gh pr create
✓ completed session work → user: /atelier → Skill("atelier", "--from-session") → Skill("create-pr") → gh pr create
✗ user: /atelier Add SSO → Skill("create-pr") → gh pr create   # still requires aw
```

| Event | Does |
| --- | --- |
| `UserPromptSubmit` | `/atelier [<pr-url>]` → writes the marker and adds the PR's `THREADS:`/`CI:` lines, the rule "never record Ready proceed with open threads", and the rule "nothing merges until merge-gate.mjs itself prints MERGE_GATE: pass" to context |
| `PreToolUse` on `Skill` | `atelier` → writes the marker; `aw` (in a session that already has one) → sets `awDelegated: true`, the signal the `gh pr create` check below reads |
| `PreToolUse` on `Bash` | `gh pr create` with `awDelegated` not yet set → denied, naming the rule that Build delegates to `aw` (never a bare `gh pr create` on the agent's own authority) — closes the loophole where a session hand-builds a change and opens its own PR instead of running `aw`, the root cause behind the "existing PR" skip and the drift failures below; `gh pr merge` or the REST merge route with no real (non-`--early`, non-`--contract-only`) `merge-gate.mjs --pr <pr>` call having printed `MERGE_GATE: pass` **for the exact PR this command targets** yet in this session → denied, naming the gate and the PR; a merge while threads are open (gate already passed for this PR) → denied with the threads named; `state.mjs --record --stage ready --decision proceed` while threads are open → denied the same way. A pass recorded for a different PR (the session moved on with a later `/atelier <other-pr>`) never covers this one, whichever form named the PR — a full URL or the bare number SKILL.md's own `<pr-url|#n>` documents (`gh pr merge 41`, `--pr 41`, `#41`) compare equal to each other **only when both sides' repos match**; two full URLs for the same number in different repos are never the same PR. A bare number carries no repo of its own, so it is resolved against the repo this process's cwd is actually checked out from (`resolveCwdRepo`, `git remote get-url origin` — the same source `prepare`'s own `ci-ran.mjs`/`threads.mjs` use for a bare number) before it is compared or stored, closing the gap where a gate pass for one repo's PR #41 would otherwise cover a bare `gh pr merge 41` in a different repo sharing the same session; when that resolution fails (no git, no origin), a bare number falls back to matching by number alone, the same fails-open posture every other lookup here already has. Allowed commands are remembered. A Merge `proceed` record is never denied: it is written after the merge |
| `PostToolUse` on `Bash` | `gh pr create` → reads the new PR's URL from the command's output, so a session that opens a PR by hand (not through `state.mjs`) is still tracked for the drift check below. A real `merge-gate.mjs --pr <pr>` call → reads its own `MERGE_GATE: pass`/`refuse` line, scoped to the PR the command itself named (a URL or a bare number alike): a pass sets the merge guard's unlock to that exact PR, a refusal clears it outright (whichever PR it was for), and a pass with no PR the command named at all unlocks nothing; `--early` and `--contract-only` calls are never read as unlocking it. An `approval-wait.mjs` call — reads its final `APPROVAL_WAIT:` line: `ask` (the repo's `autonomy: ask`, or `--stop-before merge`) marks that PR as waiting for a person's go, so `gh pr merge` is denied even though the gate passed; a later `approved` or `merged` line for the same PR (the user's `/atelier <pr> --merge` run) lifts it, and every other result changes nothing |
| `Stop` | the session allowed a Ready `proceed` or a merge and threads are open now → blocks once; or the session has a known PR and never recorded any stage after real work → blocks once, naming the PR and `/atelier <pr>` as the way to resume; or the PR's sticky comment names an unrun stage (Deliver too, after a merge) with no `hold`, `failed`, `refuse`, or `ask` on the live head → blocks up to 3 times per stage and head, then passes with a `systemMessage` and records an `abandoned` hold ([§ The stage runner](#the-stage-runner-both-hosts)) |

A lookup that fails (GitHub down, a timeout, no `prepare` skill) allows the action and prints
nothing.

## Amp install

Amp plugins are files or directories, not a package registry entry, so there is no marketplace
install command. Put the whole `plugins/atelier-guard` directory where Amp looks for plugins:

```bash
# Project plugin — applies when you run Amp in this project:
git clone https://github.com/mthines/agent-skills /tmp/agent-skills
mkdir -p .amp/plugins
cp -r /tmp/agent-skills/plugins/atelier-guard .amp/plugins/atelier-guard

# Or a system plugin — applies to every project on this machine:
cp -r /tmp/agent-skills/plugins/atelier-guard ~/.config/amp/plugins/atelier-guard
```

Then reload it (command palette → `plugins: reload`, or ask Amp to reload plugins). The plugin's
entry point is `index.ts`; it imports `./bin/core.mjs` with a relative path, so keep the directory
intact — do not copy `index.ts` alone.

It needs the same two things the Claude hooks need: the `prepare` skill's `scripts/threads.mjs`
(and `ci-ran.mjs`) reachable through `PREPARE_DIR`, `~/.claude/skills/prepare`, or
`~/.agents/skills/prepare`, and an authenticated `gh`. Without either, the plugin allows every
action and injects no context (fails open), the same as the Claude hooks.

Its marker directory defaults to this plugin's own cache directory
(`amp.system.cacheDirectory`); override with `ATELIER_GUARD_DIR` for the same effect as on the
Claude side.

### Event mapping

| Claude hook | Amp event | Notes |
| --- | --- | --- |
| `UserPromptSubmit` | `agent.start` | Same `/atelier [<pr-url>]` match on the message text. Returns `message: { content, display: false }` — the rule and THREADS/CI lines reach the model but are not shown to the user, matching Claude's `additionalContext`. |
| `PreToolUse` on `Skill` running `atelier` | **none — see below** | Amp never fires `tool.call`/`tool.result` for the `skill` tool (it runs on Amp's servers, like `Task` and `code_exec`), so this plugin sees an atelier run start only through the message text at `agent.start` or the state-writing script route described below. |
| `PreToolUse` on `Bash` | `tool.call` | Uses `amp.helpers.shellCommandFromToolCall(event)` instead of checking a tool name, so it works whether the host's shell tool is called `Bash` or `shell_command`. Denial returns `{ action: 'reject-and-continue', message }`. |
| *(new)* | `tool.result` | Mirrors the Claude `PostToolUse` hook: reads a `gh pr create` result's output for the PR URL (`noteBashResult`), and a real `merge-gate.mjs --pr <pr>` call's own `MERGE_GATE: pass`/`refuse` line to unlock or re-lock the merge guard (`noteGateResult`), a `state.mjs --next` result for the escalated drift exemption (`noteNextResult`), and an `approval-wait.mjs` call's `APPROVAL_WAIT: ask` / `approved` line to hold or release a merge that waits for a person's go (`noteApprovalResult`), same `core.mjs` functions. |
| `Stop` | `agent.end` | A block is `{ action: 'continue', userMessage }` — Amp's way to keep the agent working instead of ending the turn, the same effect as Claude's `decision: "block"`. The threads-reopened, drift, and stage-runner checks all use this. |

**Gap: no equivalent for `PreToolUse` on the `Skill` tool.** The Claude plugin treats the Skill
tool running `atelier` as a second way a session can start (in case a prompt reads differently
from a literal `/atelier …`, or the skill loads mid-conversation). Amp's `tool.call` and
`tool.result` events are explicitly documented to never fire for `skill`, `Task`, `code_exec`,
`tool_search`, `read_thread`, `create_thread`, and other tools that run on Amp's servers — so there
is no event this plugin can hook to detect that the `atelier` skill loaded. In Amp, this guard
engages when a message starts with `/atelier` (any letter case), or when a Bash call writes the run's state through `atelier.mjs` (`state --init|--record|--upsert|--checkpoint|--next`, or `handback`).
The second route covers a session that atelier entered through the skill tool, such as `Skill("atelier", "--from-session")`, because the run's own scripts are the one signal both hosts see.
Read-only calls (`gate`, `prove`, `state --fetch`), which `/atelier review` makes, and `init`, `config`, `flow`, and `help` start nothing.
The Claude hooks use the same script route. The `atelier` skill's own `disable-model-invocation: true` means it
never self-triggers from a vaguer description either, so a session that never types the literal
`/atelier …` text runs with no guard on either host — write the message that way to get the
protection.

**The same gap also means Amp has no `gh pr create` guard.** The Claude hooks deny `gh pr create`
in a session that has not yet observed `aw`'s own `Skill` call (`awDelegated` on the marker, set by
`noteSkillCall` in `PreToolUse` on `Skill`) — closing the loophole where a session hand-builds a
change and opens its own PR instead of delegating Build to `aw`. Amp has no event to set
`awDelegated` from, and a guard that always read it as `false` would deny every `gh pr create`
`create-pr` itself makes as part of a legitimate `aw` delegation, which would break normal
operation rather than catch a real shortcut. So `index.ts` never calls `prCreateDecision` at all;
on Amp, the existing-PR-skip refusal (`state.mjs`, scripts/journal.mjs) and the drift guard below
are what catch a hand-built PR, after the fact instead of before the `gh pr create` call.

## The drift guard (new, both hosts)

The background for this guard: an Amp thread ran `/atelier` on a PR, opened it with `gh pr create`
by hand instead of through `aw`'s normal path, never called `state.mjs --record` for any stage,
skipped Ready and Merge, and stopped on its own judgment with no gate refusal anywhere. The PR's
atelier comment never existed, so nothing — not a human reviewer, not a resumed `/atelier <pr>`
run — could tell the run had happened.

Both hosts now track, per session/thread:

- whether a PR is known (named in the `/atelier <pr-url>` prompt, or read back from a `gh pr
  create` result);
- how many Bash/shell commands ran (`DRIFT_MIN_TOOL_CALLS` in `core.mjs`, currently 4 — enough
  that a session that is still only reading code is never flagged);
- which stages (`build`, `ready`, `merge`, `deliver`) the session actually recorded with
  `state.mjs --record`;
- whether its last `state.mjs --next` printed `escalated`: that run ends with no stage run and
  nothing recorded, by atelier's own rule, so its stop is not drift. The exemption lasts for fewer
  than `DRIFT_MIN_TOOL_CALLS` further commands: more than that with no record is drift again.

At `Stop` (Claude) / `agent.end` (Amp), when the session has a PR, did enough work to plausibly
have reached a decision, and recorded zero stages, the hook blocks once: `decision: "block"` /
`{ action: "continue" }`, naming the PR and telling the agent to resume with `/atelier <pr-url>` to
record state and continue, or to record the stopping stage's outcome with a reason if the run
should actually stop there. This does not replace `state.mjs`'s own refusals (open threads, red
CI, missing evidence) — it catches the one failure those checks cannot see: a run that never
called them at all.

## The stage runner (both hosts)

The background: dash0hq/dash0#33945 adopted finished work through `/atelier --from-session`, ran only the test rows, and stopped.
Every `ui` criterion was still open, and the PR carried no browser run, screenshots, or recording.
The skills gave the right order of stages, and atelier's scripts refuse a stage recorded out of order, but nothing stopped a session from ending before the next stage ran at all.

At `Stop` / `agent.end`, in a session with a known PR, the hook reads the PR's sticky atelier comment and asks atelier's own stage machine which stage is open: `state.mjs`'s `next()` on the live head.
It keeps no stage order of its own, and reads the state comment, never the commands the session ran, so a `state --record` that `state.mjs` refused excuses nothing.

| The comment says | Hook does |
| --- | --- |
| `next()` names Build, Ready, or Merge, and that stage has a `hold`, `failed`, `refuse`, or `ask` on the live head | allows the stop: it is a recorded, honest one |
| `next()` names Build, Ready, or Merge with no such record | blocks, names the PR, the stage, and how to run it (for Ready: `prove --run`, then `aw-verify run`), or to record its hold with `Needs you:` |
| Merge recorded `proceed` and no Deliver record yet | blocks for Deliver, unless the invocation carried `--no-deliver` |
| `escalated`, `stop`, or no atelier comment yet (the drift guard owns that case) | allows the stop |

The hook blocks `STAGE_STOP_BOUND` (3) times per stage and head, and keeps judging while Claude continues from a block (`stop_hook_active`).
The fourth stop for that stage on that head passes, and the hook records a `hold` of kind `abandoned` for the open stage on the sticky comment (`state --fetch`, `--record`, `--upsert`), so the skip shows on the PR instead of passing silently.
On Claude that stop returns a `systemMessage` naming the stage, the head, and whether the hold was written; on Amp the plugin logs it.
The guard's own `abandoned` hold never counts as an honest stop, so a resumed run still has to run the stage.
A second `abandoned` hold on one head escalates, like any hold that needs a person ([atelier `rules/state.md` § Hold kinds](../../skills/workflow/atelier/rules/state.md#hold-kinds)).
A new push is a new head and is judged again; a new `/atelier` message resets the count, and the agent's own `Skill("atelier")` re-entry does not.
The comment is read once per command the session runs, so a turn that only talks adds no delay.
An `/atelier review` session records no stage and is never judged.
Any lookup that fails (no atelier skill on the machine, `gh` down, a timeout) allows the stop; `merge-gate.mjs` stays the hard stop at merge.

The `UserPromptSubmit` match for `/atelier` is case-insensitive, and the state-record reader accepts the documented `atelier.mjs state --record` spelling as well as `state.mjs --record`.
Before that fix the drift guard never saw a stage recorded through the driver.

Env: `ATELIER_DIR` points at the atelier skill when it is not under `~/.claude/skills` or `~/.agents/skills`; `ATELIER_GUARD_STAGE_FIXTURE=<json>|error` stubs the comment lookup and `ATELIER_GUARD_ABANDON_LOG=<file>` captures the abandoned holds in tests.

## Test

```bash
# The shared decision layer (both hosts read this):
node plugins/atelier-guard/bin/core.test.mjs

# Claude Code hooks:
node plugins/atelier-guard/bin/guard.mjs --self-test
ATELIER_GUARD_THREADS_FIXTURE=open node plugins/atelier-guard/bin/guard.mjs --event UserPromptSubmit <<< '{"session_id":"s","prompt":"/atelier https://github.com/o/r/pull/1"}'

# Amp plugin (against a fake PluginAPI):
node --experimental-strip-types plugins/atelier-guard/index.test.mjs
```
