---
name: review-loop
description: >
  Bounded PR convergence loop: up to 5 iterations of pr-reviewer →
  implement-suggestion --resolve-all, with one polish simplify per run, until
  every thread is fixed or answered and CI is not red; refreshes the PR
  description only when a fix changed what it says. With no PR reference it
  runs local mode: branch-reviewer over a local findings file, zero GitHub
  calls, for an un-pushed branch. When the repo configures
  .agents/aw/merge-gate-bot.yml, also reads an external approver/review bot's
  approve/decline verdict as another bounded feedback source, with an
  immediate human hand-off on a decline code cannot fix. Run it at the top
  level of a session with a dispatch tool; flags --merge (squash on a PASS or
  WARN approval), --force (re-review a head already reviewed), --no-ci,
  --no-feedback; triggers on "/review-loop".
disable-model-invocation: false
argument-hint: '[<PR-URL|#n>] [--base <ref>] [--cap N] [--critical] [--no-ci] [--no-feedback] [--no-refresh] [--merge] [--force]'
license: MIT
metadata:
  author: mthines
  version: '3.0.0'
  workflow_type: command
  tags:
    - review
    - simplify
    - convergence
    - thread-resolution
    - pr
    - orchestrator
    - ci
    - merge
    - local
    - merge-gate-bot
---

# review-loop — Bounded Review-Apply-Resolve Convergence

Iterate `pr-reviewer` → `implement-suggestion --resolve-all` on a PR until **every review thread is resolved** and CI is not red, or the cap is reached; `polish simplify` runs once, in the first apply.
A thread is resolved by a **fix** or an honest **reply**; only genuine human-judgment flags stay open, and the loop never resolves a live finding to terminate.
This skill owns the loop, its stop reasons, and its dispatch rules; `implement-suggestion` owns how a comment is applied, committed, and resolved.
Why it is shaped this way: [`references/design-rationale.md`](./references/design-rationale.md).

With no PR reference, the same loop runs locally against [`.agent/{branch}/findings.jsonl`](./rules/findings-bus.md) with zero GitHub calls: follow [`rules/local-mode.md`](./rules/local-mode.md) instead of the procedure below.

Each iteration runs sub-step A (review), B + C (one apply worker: `implement-suggestion`, plus `polish simplify` the first time), D (CI), and, when configured, E (a merge-gate bot); after the loop come Step 2 (description refresh, when needed), Step 2.5 (`--merge`), and Step 3 (report).

### Dispatch mechanics — read before invoking

`pr-reviewer` is an **agent**, not a skill: dispatch it with the harness's sub-agent dispatch tool (`Task(subagent_type="pr-reviewer", prompt="<PR-URL> [--critical]")`); `Skill("pr-reviewer", …)` errors with `Unknown skill`.
Sub-steps B and C run in one fresh general-purpose worker per iteration, which calls `Skill(...)` itself: read [`rules/apply-worker.md`](./rules/apply-worker.md) before the first sub-step B.

#### Dash0 Agent0 sandboxes

**Read linked files from the install, never from the imported folder.**
Agent0 can import a skill as its `SKILL.md` alone, with no `rules/`, `scripts/`, or sibling skills next to it.
So whenever `/tmp/workspace/agent-skills/env.sh` exists, whether it existed at start or the Step 0 row 4 install just wrote it:

1. Source it (`. /tmp/workspace/agent-skills/env.sh`) at the start of every Bash call. It exports `AGENT_SKILLS_ROOT` and `AGENT_SKILLS_COMMIT`.
2. Read every `rules/…` or `scripts/…` file this skill links from `$AGENT_SKILLS_ROOT/skills/review-loop/`, every sibling skill from `$AGENT_SKILLS_ROOT/skills/<name>/`, and every `agents/<path>` link from `$AGENT_SKILLS_ROOT/<path>`. Never read them relative to the folder this `SKILL.md` was loaded from.
3. When `$AGENT_SKILLS_ROOT/skills/review-loop/SKILL.md` differs from the copy you are running, or you cannot compare the two, re-read the installed copy and follow it from Step 0. **The installed copy at `$AGENT_SKILLS_COMMIT` wins**, even when that commit is older than the import, because the rules it links come from that same commit.

In an Agent0 sandbox `pr-reviewer` cannot be dispatched by name and `Skill()` cannot see a repo-owned skill.
**Read [`rules/agent0-runtime.md`](./rules/agent0-runtime.md) before Step 0**: sub-step A dispatches a `general` sub-agent pointed at the compiled `pr-reviewer` bundle, and every `Skill("<name>")` becomes a read of the installed `SKILL.md`.
The sandbox is prepared by [`scripts/agent0-setup.sh`](../../../scripts/agent0-setup.sh); a session that ran no setup script reaches the [on-demand install block](#on-demand-install--step-0-row-4), which lives in this file so a `SKILL.md`-only import still reaches it.

#### The dispatch tool is a capability, not a fixed name

Every capability check in this skill, local mode included, asks whether *any* tool dispatches a sub-agent (`Task`, `Agent`, `task`, or another spelling), never whether one specific name is present.
Spell the general-purpose type as the tool lists it: `general-purpose` on Claude Code, `general` on OpenCode and Agent0; a missing `general-purpose` is a spelling difference, never a missing capability.

```text
# WRONG — a name check; on a harness that spells it `Agent` this skips a reviewable PR
if "Task" not in available_tools: skip
# RIGHT
if no available tool dispatches a sub-agent (Task, Agent, or another spelling): degrade
```

#### Caller contract — run this loop at the top level, never inside a sub-agent

The loop's first sub-step is a delegation, and a dispatched sub-agent usually holds no dispatch tool, so a loop dispatched into a sub-agent can only skip at iteration 0.

```text
# WRONG — the loop arrives with no dispatch tool and can only skip at iteration 0
Task(subagent_type="general", prompt="Run /review-loop <PR-URL>")
# RIGHT — the caller runs the loop itself
Skill("review-loop", "<PR-URL>")
```

Never review in the loop's own context: a `general` sub-agent that reads the `pr-reviewer` definition is a reviewer route because it runs in a fresh context; the loop is not.
When Step 0 finds no reviewer route, or the row-4 install fails, read [`rules/dispatch-skips.md`](./rules/dispatch-skips.md): the skip is the loop's terminal result, never retried, never followed by sub-steps B and C.

## Modes

Parse the **first positional argument** as the PR reference; everything else is a flag.
No PR reference → **local mode** ([`rules/local-mode.md`](./rules/local-mode.md)), whose own flags apply there only.

| Flag | Effect |
| --- | --- |
| `--cap N` | Override the default iteration cap of 5. |
| `--critical` | Pass `--critical` to each `pr-reviewer` call. |
| `--no-feedback` | Report-only: `CAP=1`, skips sub-steps B, C, D, and Step 2; findings are reported unapplied. Never takes the apply-first skip. |
| `--no-refresh` | Skip Step 2. |
| `--no-ci` | Skip sub-step D. `create-pr` passes it (it owns CI). |
| `--force` | Review a head the last review already judged: skips the [iteration-1 check](#iteration-1) and sends `--full` to the iteration-1 reviewer. |
| `--merge` | Squash-merge on a clean convergence, a `PASS` or `WARN` verdict, and green CI ([`rules/merge.md`](./rules/merge.md)). |

Step 0 refuses `--merge` + `--no-feedback`.
`--ui` and `--no-preview-run` are accepted and ignored: runtime proof is `aw-verify`'s, and its blocking findings reach this loop as ordinary review threads.
With `--external-ready` on a PR, enter [the external Ready route](./rules/external-ready.md) in place of the ordinary reviewer dispatch and its iteration-1 check, before any reviewer precondition, and return its stop reason to Ready.

## Procedure

### Step 0: Resolve the PR and preconditions

```bash
if [[ "$ARG" =~ ^https://github\.com/([^/]+/[^/]+)/pull/([0-9]+) ]]; then
  PR_REPO="${BASH_REMATCH[1]}"
  PR_NUMBER="${BASH_REMATCH[2]}"
elif [[ "$ARG" =~ ^#?([0-9]+)$ ]]; then
  PR_REPO=""
  PR_NUMBER="${BASH_REMATCH[1]}"
fi

RESOLVED_REPO=${PR_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}
OWNER="${RESOLVED_REPO%/*}"
REPO="${RESOLVED_REPO#*/}"
```

**Precondition — a reviewer route.** Resolve `REVIEWER_ROUTE` from capabilities; take the **first** row that matches:

| Row | Condition | `REVIEWER_ROUTE` | Sub-step A dispatches |
| --- | --- | --- | --- |
| 1 | No available tool dispatches a sub-agent | `none` | Nothing — the dispatch-unavailable or nested-dispatch skip line |
| 2 | `/tmp/workspace/agent-skills/env.sh` exists | `agent0` | A `general` sub-agent reading the `pr-reviewer` bundle — [`rules/agent0-runtime.md`](./rules/agent0-runtime.md) |
| 3 | The dispatch tool's own list of agent types includes `pr-reviewer` | `named` | `pr-reviewer` |
| 4 | That list omits `pr-reviewer`, and the host is Agent0: `/tmp/workspace` or `/tmp/.opencode/skills` exists, or `/tmp/.opencode/agents/general.md` does | `agent0`, after the [on-demand install](#on-demand-install--step-0-row-4) | As row 2 |
| 5 | That list omits `pr-reviewer`, no Agent0 signal exists, and `$AGENT_SUPPORT` resolves ([Locating the support tree](../pr-review/SKILL.md#locating-the-support-tree)) | `generic` | A general-purpose sub-agent given `agents/pr-reviewer.md`'s resolved absolute path — [`rules/general-host.md`](./rules/general-host.md) |
| 6 | Row 5's condition, but `$AGENT_SUPPORT` does not resolve | `none` | Nothing — `skipped (pr-reviewer is not a dispatchable agent type here, and its support tree could not be located)` |

1. **Row 1.** A tool that takes a `subagent_type` (or equivalent) parameter is a dispatch tool whatever it is called; substitute its name wherever this file writes `Task(...)` or `<dispatch>`.
2. **Row 2.** A prepared sandbox keeps the bundle route even if its setup also registered `pr-reviewer`. Source `env.sh` and apply the [installed-copy rule](#dash0-agent0-sandboxes).
3. **Rows 3–6.** Read the agent types the dispatch tool publishes; never test-dispatch to find out. When no list is visible, dispatch `pr-reviewer` once: a rejection naming the agent type continues at rows 4–6. A dispatch tool with no `subagent_type`-like parameter (Amp's) means no named-agent path exists, so rows 4–6 decide.
4. **Row 4.** Run the block below once. `/tmp/workspace/agent-skills/env.sh` existing afterwards is the only success test; otherwise emit the install-failed skip line and return.
5. **Row 5.** Read [`rules/general-host.md`](./rules/general-host.md) before sub-step A; it owns that route.

#### On-demand install — Step 0 row 4

This block is owned here, not in a linked file, because a `SKILL.md`-only import must still reach it.
Why each line is there: [`rules/agent0-runtime.md` § Install on demand](./rules/agent0-runtime.md#install-on-demand-when-the-marker-is-absent).

```bash
# review-loop Step 0 row 4: the marker is absent, the host is Agent0, and the
# dispatch tool's agent types omit pr-reviewer. Run once; never retry.
M=/tmp/workspace/agent-skills/env.sh
B=/tmp/workspace/.agent-skills-install
# Agent0 host: the workspace dir, or the opencode import tree of an unprepared
# sandbox. Neither present means a local machine: never install into /tmp there.
if [ -d /tmp/workspace ] || [ -d /tmp/.opencode/skills ] || [ -f /tmp/.opencode/agents/general.md ]; then A0=1; else A0=0; fi
if [ ! -f "$M" ] && [ "$A0" = 1 ]; then
  mkdir -p /tmp/workspace "$B" && rm -f "$B/AGENTS.md.before"
  # Leave the workspace AGENTS.md exactly as found.
  [ -e /tmp/workspace/AGENTS.md ] && cp -p /tmp/workspace/AGENTS.md "$B/AGENTS.md.before"
  rc=1
  if curl -fsSL --max-time 30 -o "$B/agent0-setup.sh" \
       https://raw.githubusercontent.com/mthines/agent-skills/main/scripts/agent0-setup.sh; then
    WITH_PLAYWRIGHT=0 timeout 300 bash "$B/agent0-setup.sh" > "$B/setup.log" 2>&1
    rc=$?
  else
    echo "could not download scripts/agent0-setup.sh" > "$B/setup.log"
  fi
  if [ -e "$B/AGENTS.md.before" ]; then
    cp -p "$B/AGENTS.md.before" /tmp/workspace/AGENTS.md
  else
    rm -f /tmp/workspace/AGENTS.md
  fi
  # A half-verified install must not leave the marker behind for the next run.
  [ "$rc" = 0 ] || rm -f "$M"
fi
if [ -f "$M" ]; then echo "INSTALL: ok"; else echo "INSTALL: failed — $(tail -n 1 "$B/setup.log" 2>/dev/null)"; fi
```

| Last line | Do |
| --- | --- |
| `INSTALL: ok` | Set `REVIEWER_ROUTE = agent0`, apply the [installed-copy rule](#dash0-agent0-sandboxes), read `/tmp/workspace/agent-skills/CONSTRAINTS.md`, and continue. Report the review source as `installed on demand` |
| `INSTALL: failed — <reason>` | Emit `skipped (Agent0 install failed: <reason>)` and return. Never retry, and never review in this context instead |

Parse the flags and set the iteration cap:

```bash
CRITICAL=0; NO_FEEDBACK=0; NO_REFRESH=0; NO_CI=0; MERGE=0; FORCE=0; ITERATION=0
[[ " $ARGUMENTS " =~ [[:space:]]--cap[[:space:]=]+([0-9]+) ]] && CAP="${BASH_REMATCH[1]}" || CAP=5   # "--cap 5" or "--cap=5"
for f in critical no-refresh no-ci merge force no-feedback; do
  [[ " $ARGUMENTS " == *" --$f "* ]] && declare "$(echo "$f" | tr a-z- A-Z_)=1"
done
[ "$NO_FEEDBACK" -eq 1 ] && { CAP=1; NO_REFRESH=1; }   # a single read-only review pass
[ "$MERGE" -eq 1 ] && [ "$NO_FEEDBACK" -eq 1 ] && { echo "--merge needs the apply loop; drop --no-feedback."; exit 1; }
```

Check once for a merge-gate bot: `test -f .agents/aw/merge-gate-bot.yml && echo GATE_BOT_CONFIGURED`.
Present → read [`rules/merge-gate-bot.md`](./rules/merge-gate-bot.md) and load its config before iteration 1; absent → `GATE_BOT_CONFIG = none` and sub-step E never runs.

The exit-check helper — the count of **unresolved** review threads:

```bash
unresolved_thread_count() {
  gh api graphql -f query='
    query($owner:String!,$repo:String!,$pr:Int!){
      repository(owner:$owner,name:$repo){
        pullRequest(number:$pr){
          reviewThreads(first:100){ nodes{ isResolved } }
        }
      }
    }' -F owner="$OWNER" -F repo="$REPO" -F pr="$PR_NUMBER" \
    --jq '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved==false)] | length'
}
```

### Step 1: Loop — review → apply+resolve → simplify

The loop exits when every review thread is resolved **and** CI is settled (green, pending, or absent — never red), when an iteration makes no progress, or at the cap.

```text
APPLIED_TOTAL = 0
CI_HANDOFFS   = 0
CI_STATE      = "unread"     # no check state observed yet this run
FINAL_VERDICT = "n/a"        # last pr-reviewer verdict; stays n/a until a review pass runs
FIX_REVIEW    = "not needed (no fixes)"   # set to reviewed (incremental) when a review follows an apply
APPLY_FIRST   = 0            # 1 when iteration 1 skipped sub-step A
SIMPLIFY_DONE = 0            # polish simplify runs once per run, in the first apply worker
DESCRIBE      = 0            # 1 → Step 2 refreshes the description
DESCRIPTION_REFRESHED = 0    # Step 2 sets 1 when it changed the PR body; Step 2.5 reads it
STOP_REASON   = "cap-reached"  # correct only when the while condition ends the loop;
                               # every break below overwrites it
while ITERATION < CAP:
    ITERATION += 1

    # Iteration 1 only: rules/apply-first.md may stop the run as already-reviewed,
    # or set APPLY_FIRST = 1 (skip sub-step A this iteration).

    # Sub-step A: review.
    if ITERATION == 1 and APPLY_FIRST == 1:
        NEW_FINDINGS = true   # the standing review's threads are the work; also keeps
                              # iteration 1 off the convergence exit. FINAL_VERDICT stays "n/a".
    else:
        review = <dispatch> on REVIEWER_ROUTE   # named | agent0 | generic; never Skill("pr-reviewer")
        # A refusal or BLOCKED reply is not a review: STOP_REASON = "reviewer-refused"; break.
        NEW_FINDINGS  = (the review reported new actionable findings)
        FINAL_VERDICT = review.verdict          # PASS | WARN | FAIL
        if ITERATION > 1: FIX_REVIEW = "reviewed (incremental)"
        if the review raised a `Description vs. code` gate warning or failure: DESCRIBE = 1

    if NO_FEEDBACK == 1:
        STOP_REASON = "report-only"
        break   # never apply, resolve, simplify, or push

    # CLEAN CONVERGENCE EXIT — the only exit that means "done".
    if NEW_FINDINGS == false AND unresolved_thread_count() == 0 AND ci_is_settled():
        STOP_REASON = "all-threads-resolved"
        break

    unresolved_before = unresolved_thread_count()
    HEAD_BEFORE       = remote head sha

    # Sub-steps B + C in ONE fresh worker (rules/apply-worker.md). Its prompt carries the
    # polish step only while SIMPLIFY_DONE == 0.
    report = <dispatch>(subagent_type="<general-purpose type>", prompt=<apply-worker prompt>)
    # No APPLY-WORKER v1 line, a refusal, or BLOCKED: STOP_REASON = "apply-refused"; break.
    if report.simplify_recipes != "not run": SIMPLIFY_DONE = 1
    if report.narrative == "changed": DESCRIBE = 1
    APPLIED_TOTAL += cross-checked (applied + answered)   # apply-worker.md § Cross-check

    # Sub-step D: CI at the current remote head; skipped under --no-ci (rules/ci.md).
    if NO_CI == 0:
        CI_STATE = read check state (stateless query, no watch)   # green|pending|red|error
        if CI_STATE == "error":
            STOP_REASON = "ci-error"; break   # tooling failure: report verbatim, never ci-auto-fix
        if CI_STATE == "red" and CI_HANDOFFS < 2:
            dispatch ci-auto-fix as a subagent; CI_HANDOFFS += 1
            CI_STATE = "unread"               # the handoff pushed; the recorded red is no longer head
        elif CI_STATE == "red":
            STOP_REASON = "ci-red"; break

    # Sub-step E (rules/merge-gate-bot.md), only when configured. A fixable decline that
    # pushed sets NEW_FINDINGS = true, like a ci-auto-fix push.
    gate_bot_applied = 0
    if GATE_BOT_CONFIG != none:
        gate_bot_applied = run merge-gate-bot sub-step per rules/merge-gate-bot.md

    # Sub-step F: small fixes to a non-blocking review converge without another review.
    # The next review is incremental anyway (pr-reviewer reviews only HEAD_BEFORE..HEAD, at quick depth
    # when the push answers its threads); this skips it when even that would only reread the findings' own lines.
    if FINAL_VERDICT in ("PASS", "WARN") and the review raised no blocking finding
       and unresolved_thread_count() == 0 and ci_is_settled() and report.re_proof has no failing:
       and small_fix(HEAD_BEFORE, HEAD):
        FIX_REVIEW  = "skipped (<lines> lines in the findings' files)"
        STOP_REASON = "all-threads-resolved"
        break

    # No-progress guard, on the cross-checked counts, never the worker's raw report.
    if this iteration applied 0, answered 0, dispatched no ci-auto-fix,
       gate_bot_applied == 0, and unresolved_thread_count() >= unresolved_before:
        STOP_REASON = "no-progress"
        break

# Post-loop. Gate on STOP_REASON, never on ITERATION == CAP.
if STOP_REASON in ("cap-reached", "no-progress"):
    # Neither exit ended on a review pass: read the state after the last push.
    if CI_STATE == "unread" and NO_CI == 0:
        CI_STATE = read check state
    if unresolved_thread_count() > 0 or CI_STATE == "red":
        report: <STOP_REASON>; surface remaining blockers/flags AND any red check
```

Never describe a `no-progress` or `cap-reached` exit as validated by a final review: the last thing that ran was a push.

#### When a fix push skips the next review

A `FAIL` verdict always gets its next review, incremental from `HEAD_BEFORE`.
After a `PASS` or `WARN` with no blocking finding, every thread resolved, CI not red, and the re-proof line free of `failing:`, `small_fix(a, b)` is true only when every condition holds on `git diff a..b`, the fix commits plus the simplify pass:

| Condition | Why |
| --- | --- |
| at most 30 added plus deleted lines | a larger push is new work, so the incremental review runs |
| every changed file is a file a finding named | a fix outside the findings' files was never asked for |
| no added file and no added function, class, or exported symbol | new code has never been reviewed, however small |

```text
✓ WARN, 2 nitpicks fixed in docs/memory.md (6 lines), threads resolved, CI green → all-threads-resolved, Fix review: skipped
✗ WARN, finding fixed by adding a pkgRootOf() helper (18 lines) → small_fix false: the next iteration's incremental review runs
✗ FAIL verdict, 3 lines fixed → small_fix never consulted: a FAIL always gets its re-review
```

### Sub-step A — the named dispatch

On `REVIEWER_ROUTE == "named"`, dispatch `pr-reviewer` exactly as the `pr-review` skill's Step 2 does: prepare once, the finder workers on a `hybrid` topology, then the reviewer with `--context`, then cleanup. Load that skill **once per run**, at the first iteration that dispatches a review, and follow the copy already in context afterwards.
Add `--repo-dir` when a local clone exists; the [iteration-1 check](#iteration-1) reads the same `context.json` first, and this loop runs the `--cleanup`.

```text
# RIGHT — workers first, then the reviewer, as /pr-review Step 2 sends them
prepare-review.mjs --pr <PR-URL> --repo-dir <clone> --out <dir>/context.json → budget.topology == "hybrid"
<dispatch>(intent worker) + <dispatch>(other-finders worker)   # one message
<dispatch>(subagent_type="pr-reviewer", prompt="<PR-URL> --context <dir>/context.json --repo-dir <clone>")
prepare-review.mjs --cleanup <dir>/context.json

# WRONG — a bare call: no shared context, and the loop cannot run its iteration-1 check
<dispatch>(subagent_type="pr-reviewer", prompt="<PR-URL>")
```

On `REVIEWER_ROUTE == "generic"`, follow [`rules/general-host.md`](./rules/general-host.md) instead: one general-purpose sub-agent per iteration, given `agents/pr-reviewer.md`'s resolved absolute path and the anchor export, with no hybrid split.
On `REVIEWER_ROUTE == "agent0"`, follow [`rules/agent0-runtime.md`](./rules/agent0-runtime.md).

### Iteration 1

At iteration 1, with a PR reference and `FORCE == 0`, read [`rules/apply-first.md`](./rules/apply-first.md) and run its one-Bash-call check before sub-step A.
It either stops the run as `already-reviewed` (head unchanged since the last review, no thread open, no `--merge`), sets `APPLY_FIRST = 1` (head unchanged, open threads nobody replied to), or leaves `APPLY_FIRST = 0`; any failed read leaves `APPLY_FIRST = 0` and the run reviews first.
Under `FORCE == 1`, skip the check and add `--full` to iteration 1's `pr-reviewer` call.

### Sub-step D — CI

When `NO_CI == 0`, read [`rules/ci.md`](./rules/ci.md) before the first sub-step D: it classifies the stateless `ci-ran.mjs` read (the repo's scoped checks apply), delegates a red check to `ci-auto-fix` (cap 2 handoffs), and defines `ci_is_settled()`.

### Sub-step E — merge-gate bot

Only when `GATE_BOT_CONFIG != none`: read [`rules/merge-gate-bot.md`](./rules/merge-gate-bot.md) before the first sub-step E.
It reads the bot's verdict on the current head, routes a fixable decline through `implement-suggestion` scoped to the bot's comment, re-requests the review on a push, and hands off to a human at once on a decline code cannot fix or at its round cap.

### Step 2: Refresh the PR description (when it drifted)

Run only when `DESCRIBE == 1`: a review raised `Description vs. code`, or an apply worker reported that a fix changed behaviour the PR narrative names.
Skip under `NO_REFRESH == 1` or `NO_FEEDBACK == 1`.

1. Regenerate the title and body following the shared [`description-contract.md`](../../delivery/create-pr/rules/description-contract.md). Diff against the PR base and read the current body first; make a minimal edit, not a rewrite. Rewrite the narrative above the first `<!-- name -->` marker only; carry every marked region forward verbatim, markers included: `<!-- intent:v1 -->` … `<!-- /intent -->`, `<!-- verify:report -->` … `<!-- /verify:report -->`, `<!-- attach-media:v1 -->` … `<!-- /attach-media:v1 -->`, and a legacy `ui-verify` block; a script owns each one, and dropping one deletes the criteria, the proof, or the media.
2. Apply it:

   ```bash
   gh pr edit "$PR_NUMBER" --repo "$RESOLVED_REPO" --body "$(cat <<'EOF'
   <refreshed narrative body>
   EOF
   )"
   ```

3. Set `DESCRIPTION_REFRESHED = 1` when the edit succeeded and the body changed; otherwise leave it `0`.

### Step 2.5: Merge (under `--merge`)

Only when `MERGE == 1`: read [`rules/merge.md`](./rules/merge.md) and run it — a post-refresh re-review only when Step 2 changed the body after a non-`PASS` verdict, then the merge gates, then undraft and squash-merge.

### Step 3: Report

```text
review-loop on PR #<n> (<RESOLVED_REPO>)

Iterations: <N> of <CAP>
Stop reason: <all-threads-resolved | no-progress (flags remain) | cap-reached | ci-red (cap on ci-auto-fix handoffs) | ci-error (check query failed) | reviewer-refused (Agent0 | generic) | apply-refused (apply worker returned no report) | already-reviewed (head unchanged; --force overrides) | report-only (--no-feedback) | skipped (sub-agent dispatch unavailable) | skipped (nested dispatch — must run at top level) | skipped (pr-reviewer is not a dispatchable agent type here, and its support tree could not be located) | skipped (Agent0 install failed: <reason>)>
# The STOP_REASON the loop set — never re-derived from the iteration count.
Review source: <pr-reviewer | pr-reviewer bundle via general sub-agent (Agent0<, installed on demand>) | pr-reviewer via general sub-agent (generic route)>
Apply: <worker | in-context (no second dispatch)>

Per-iteration summary:
  Iteration 1: <verdict | review skipped (prior review at <PRIOR_SHA> still stands)>, <N findings>, <M applied>, <A answered/resolved>, <K simplify recipes | simplify done>, <re-proof line>, <U threads still open>
  Iteration 2: ...

Open threads at exit: <count>
  - <one line per still-open human-judgment flag / unresolved blocker>

CI at exit: <green | pending | red (<failing check names>) | error (<verbatim query failure>) | not run (--no-ci) | none on this repo>
  ci-auto-fix handoffs: <CI_HANDOFFS> of 2

Merge-gate bot: <the rules/merge-gate-bot.md § Report line value | not configured>

PR description: <refreshed | not needed (narrative still matches) | unchanged (edit produced no change) | skipped (--no-refresh)>

Merge re-review: <PASS | WARN | FAIL | refused | not needed (final verdict PASS) | not needed (description unchanged) | not run (<STOP_REASON>) | not requested (no --merge)>
Merge: <merged (squash) | not merged (verdict FAIL — not an approval) | not merged (post-refresh re-review refused) | not merged (post-refresh re-review found <N> new findings) | not merged (converged, awaiting CI) | not merged (<STOP_REASON>) | merge failed (<verbatim gh error>) | not requested (no --merge)>

Final pr-reviewer verdict: <PASS | WARN | FAIL | n/a (no review this run — prior review at <PRIOR_SHA>)>
Fix review: <reviewed (incremental) | skipped (<lines> lines in the findings' files) | not needed (no fixes)>
Head commit: <sha>
```

Surface remaining open threads and any red check prominently when the cap or the no-progress guard stopped the loop.
Never describe a run that stopped with CI red, or that skipped, as converged; a skip is never reported as report-only.

## Hard rules

- **Never review in this context.** Sub-step A is always a dispatch on the route Step 0 chose; a refusing reply is `reviewer-refused`, never a clean pass.
- **Never apply in this context.** Sub-steps B and C run in the [apply worker](./rules/apply-worker.md), one per iteration, single-shot (never `--watch`), except on a host that allows no second dispatch, which the report names.
- **The only `polish` call is `Skill("polish", "simplify")`, once per run.** Every other mode runs a reviewer pass and creates a dispatch cycle.
- **Never write to GitHub directly**, except the Step 2 description refresh and sub-step E's re-request; `pr-reviewer` posts reviews and `implement-suggestion` resolves threads.
- **Never undraft the PR, except under `--merge`**, and merge only through every gate in [`rules/merge.md`](./rules/merge.md); squash only, never `--admin` or `--force`.
- **The cap, the no-progress guard, and the cross-check are hard.** Count only the head and thread changes the loop observed, stop at the cap, and report the `STOP_REASON` the loop set, never one re-derived from the iteration count.
- **Convergence and `--merge` always follow a review pass**: the iteration-1 skip sets `NEW_FINDINGS = true`.
- **Never fix CI in this context, and never carry CI watch state** ([`rules/ci.md`](./rules/ci.md)).
