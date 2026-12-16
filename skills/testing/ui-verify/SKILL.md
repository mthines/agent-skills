---
name: ui-verify
description: >
  Browser worker for sealed `ui` acceptance criteria: the aw-tester agent explores a live app to
  each outcome the criterion names and grades it with evidence, a cropped screenshot, a layout
  sample at three widths, and one feature walkthrough per run. aw-verify dispatches it; `/ui-verify <pr>` runs
  `aw-verify run preview` on a PR's ui criteria. Web only; triggers on "verify this PR's preview",
  "/ui-verify".
disable-model-invocation: false
argument-hint: '<pr-url|pr-number> [--env preview|local] [--url <url>] [--driver auto|mcp|playwright|chrome] [--no-recording]'
license: MIT
allowed-tools: Bash(gh *) Bash(git *) Bash(jq *) Bash(node *) Read Edit Write Grep Glob Skill Task Agent AskUserQuestion mcp__github__pull_request_read mcp__github__update_pull_request mcp__github__pull_request_review_write mcp__github__add_comment_to_pending_review mcp__github__issue_read mcp__github__add_issue_comment mcp__github__update_issue_comment mcp__Dash0__getWebEvents mcp__Dash0__getAttributeKeys mcp__Dash0__generateDash0Url
metadata:
  author: mthines
  version: '3.0.0'
  workflow_type: slash-command
  tags:
    - playwright
    - ui-verification
    - preview-deployment
    - pull-request
    - aw-tester
    - github-deployments
    - telemetry
    - screen-recording
---

# UI Verify

The browser half of `aw-verify`: one worker, [`aw-tester`](./agents/aw-tester.agent.md), that runs sealed `ui` criteria against a live app.
The criteria are the only list of checks: no spec file, no PR-body block.
`aw-verify` owns everything around the run: the environment, the login, the preview URL, the layout grade, the report ([`browser-verification.md`](../aw-verify/rules/browser-verification.md)).

## Run it

```text
/ui-verify https://github.com/dash0hq/dash0/pull/23560
```

That is `Skill("aw-verify", "run preview <pr> --only ui")`: it proves the PR's sealed `ui` criteria on its preview, report-only on someone else's PR.
Pass `--env local --url <url>` for a running local stack, `--driver` to force a driver, and `--no-recording` to skip video.
A PR with no sealed region gets criteria written from the PR and its diff by `aw-verify`, published as `derived — author please confirm`.

## Files

| Concern | File |
| --- | --- |
| The worker: inputs, driver choice, run loop, verdict | [`agents/aw-tester.agent.md`](./agents/aw-tester.agent.md) |
| What a run proves: parsing a row, exploring, evidence, unreachable causes, grading, the verdict block | [`rules/criterion-run.md`](./rules/criterion-run.md) |
| How the Playwright script driver explores | [`rules/probe.md`](./rules/probe.md) |
| Login: bypass header, storage state, env credentials | [`rules/aw-tester-auth.md`](./rules/aw-tester-auth.md) |
| Screenshots, layout sample, recordings | [`rules/captures.md`](./rules/captures.md) |
| Layout grade: overlap, clipped text, overflow; caps the verdict | [`rules/layout-check.md`](./rules/layout-check.md), [`scripts/grade-layout.mjs`](./scripts/grade-layout.mjs) |
| Motion profile, when the diff adds motion | [`rules/motion-profile.md`](./rules/motion-profile.md) |
| Preview URL lookup | [`rules/preview-url-resolution.md`](./rules/preview-url-resolution.md) |
| Which changed files count as UI | [`rules/surface.md`](./rules/surface.md), [`scripts/is-ui-diff.mjs`](./scripts/is-ui-diff.mjs) |
| Review threads for someone else's PR | [`rules/post-findings.md`](./rules/post-findings.md) |
| Why `SKILL.md` is shaped this way | [`references/skill-design.md`](./references/skill-design.md) |

## On a Dash0 Agent0 host

**In a Dash0 Agent0 Automation sandbox** (`/tmp/workspace/agent-skills/env.sh` exists), read [`rules/agent0-runtime.md`](./rules/agent0-runtime.md) before dispatching the worker.
It works from a checkout of the PR head, resolves `auto` straight to Playwright (no user is present, and Playwright is the only driver on an Agent0 host — installed by the automation's setup script or by the [on-demand install below](#on-demand-browser-install--run-and-verify)), checks the browser the setup installed, and dispatches `aw-tester` as a `general` sub-agent that reads its definition file — the host cannot dispatch the custom type.

**Read linked files from the install, never from the imported folder.**
An Agent0 import can hold this `SKILL.md` alone, with no `rules/` or `scripts/` beside it.
Whenever `/tmp/workspace/agent-skills/env.sh` exists, source it (`. /tmp/workspace/agent-skills/env.sh`) in every Bash call, and read every `rules/…` or `scripts/…` file this skill links from `$AGENT_SKILLS_ROOT/skills/ui-verify/`, every sibling skill from `$AGENT_SKILLS_ROOT/skills/<name>/`, and every `agents/<path>` link from `$AGENT_SKILLS_ROOT/<path>`.
When `$AGENT_SKILLS_ROOT/skills/ui-verify/SKILL.md` differs from the copy you are running, or you cannot compare them, follow the installed copy: **the installed copy at `$AGENT_SKILLS_COMMIT` wins**, because the rules it links come from that commit, and an import is a snapshot that goes stale.

**An unprepared Agent0 host** has no `env.sh` but has `/tmp/workspace`, `/tmp/.opencode/skills/`, or `/tmp/.opencode/agents/general.md`.
The [on-demand install](#on-demand-browser-install--run-and-verify) installs the Playwright browser on this host and the run reports `NOT RUN (Agent0 sandbox not prepared: …)` only when that install itself fails, never a question and never a `red`.
Check for this host first, before running any script this skill links.

#### On-demand browser install — run and verify

This block is owned here, not in a linked file, because a `SKILL.md`-only import must still reach it.
It runs before `aw-verify` dispatches the worker on the `playwright` driver, never for `mcp` or `chrome`.
Why each line here is shaped the way it is: [`references/agent0-browser-install.md`](./references/agent0-browser-install.md).
Run it with the Bash tool's `timeout: 600000` — the worst case sits close to it.

```bash
# ui-verify run/verify: the host is Agent0 and the recorded browser isn't ok
# (or there is no marker at all). Two stages: a fast base install when the
# marker is entirely absent, then a bounded top-up that installs the browser
# itself — at most once per sandbox (the sentinel below).
M=/tmp/workspace/agent-skills/env.sh
B=/tmp/workspace/.agent-skills-install
SENT=/tmp/workspace/.agent-skills-install/playwright.attempted
if [ -d /tmp/workspace ] || [ -d /tmp/.opencode/skills ] || [ -f /tmp/.opencode/agents/general.md ]; then A0=1; else A0=0; fi
if [ "$A0" = 1 ]; then
  if [ ! -f "$M" ]; then
    mkdir -p /tmp/workspace "$B" && rm -f "$B/AGENTS.md.before"
    [ -e /tmp/workspace/AGENTS.md ] && cp -p /tmp/workspace/AGENTS.md "$B/AGENTS.md.before"
    rc=1
    if curl -fsSL --max-time 30 -o "$B/agent0-setup.sh" \
         https://raw.githubusercontent.com/mthines/agent-skills/main/scripts/agent0-setup.sh; then
      WITH_PLAYWRIGHT=0 timeout 200 bash "$B/agent0-setup.sh" > "$B/setup.log" 2>&1
      rc=$?
    else
      echo "could not download scripts/agent0-setup.sh" > "$B/setup.log"
    fi
    if [ -e "$B/AGENTS.md.before" ]; then
      cp -p "$B/AGENTS.md.before" /tmp/workspace/AGENTS.md
    else
      rm -f /tmp/workspace/AGENTS.md
    fi
    [ "$rc" = 0 ] || rm -f "$M"
  fi
  if [ ! -f "$M" ]; then
    echo "BROWSER: not prepared — $(tail -n 1 "$B/setup.log" 2>/dev/null)"
  else
    . "$M"
    if [ "$UI_VERIFY_BROWSER" = ok ]; then
      echo "BROWSER: ok (prepared)"
    elif [ -f "$SENT" ]; then
      echo "BROWSER: unavailable — $(cat "$SENT")"
    else
      mkdir -p "$B"
      start=$SECONDS
      # Prefer the $HOST copy agent0-setup.sh already placed and verified
      # (D-B) — a prepared-then-degraded sandbox needs no second download.
      # Fall back to curling from main only when that copy is absent (an
      # install from an older commit).
      SCRIPT=/tmp/workspace/agent-skills/agent0-playwright.sh
      if [ ! -f "$SCRIPT" ]; then
        SCRIPT="$B/agent0-playwright.sh"
        if ! curl -fsSL --max-time 30 -o "$SCRIPT" \
             https://raw.githubusercontent.com/mthines/agent-skills/main/scripts/agent0-playwright.sh; then
          echo "could not download scripts/agent0-playwright.sh" > "$B/playwright.log"
          SCRIPT=""
        fi
      fi
      if [ -n "$SCRIPT" ]; then
        BUDGET=280 timeout 300 bash "$SCRIPT" > "$B/playwright.log" 2>&1
        rc=$?
        . "$M"
      else
        rc=1
      fi
      if [ "$rc" = 0 ] && [ "$UI_VERIFY_BROWSER" = ok ]; then
        echo "BROWSER: ok (installed on demand, $((SECONDS - start))s)"
      else
        # rc != 0 means agent0-playwright.sh never ran (no script) or the
        # outer `timeout 300` killed it before it rewrote $M — either way
        # $M's reason (if any) is stale, so never trust it here: read the
        # run log directly instead of falling back to a leftover env value.
        if [ "$rc" = 0 ]; then
          reason="${UI_VERIFY_BROWSER_REASON:-$(tail -n 1 "$B/playwright.log" 2>/dev/null)}"
        else
          reason="$(tail -n 1 "$B/playwright.log" 2>/dev/null)"
        fi
        echo "$reason" > "$SENT"
        echo "BROWSER: unavailable — $reason"
      fi
    fi
  fi
else
  echo "BROWSER: not run (not an Agent0 host)"
fi
```

Read the outcome from the last line:

| Last line | Do |
| --- | --- |
| `BROWSER: ok (prepared)` | Continue exactly as the prepared-host path already does. |
| `BROWSER: ok (installed on demand, <N>s)` | Continue the same way, and report the browser source as `installed on demand (<N>s)`. |
| `BROWSER: unavailable — <reason>` | Stop with `NOT RUN (playwright browser unavailable in this sandbox: <reason>)`. The sentinel means a second `run`/`verify` in the same sandbox reports this immediately — never a second multi-minute attempt. |
| `BROWSER: not prepared — <reason>` | Stop with `NOT RUN (Agent0 sandbox not prepared: on-demand install failed: <reason>)`. |
| `BROWSER: not run (not an Agent0 host)` | Not Agent0 — continue the local, non-sandbox path unchanged. |

## Hard rules

- **The sealed criteria are the checks.** Never write a spec file or a PR-body block beside them; a criterion too vague to grade is a `criterion-quality` finding, never a rewrite.
- **A route may change; an outcome may not.** A criterion passes only when every outcome was observed with evidence on the target the change touched ([`criterion-run.md` § 5](./rules/criterion-run.md#5-grading)).
- **Never fix code here, and never weaken a criterion to pass it.**
- **Never store a secret** in the criteria file or the target file; credentials live in the environment, named by `.agents/aw/environments.yml`.
- **Never ask a question.** No usable driver is `inconclusive`, never a hang or `red`; a missing sandbox browser is `NOT RUN (…)`.
- **Overlapping content is broken.** A layout finding is `severity: high` and fails the criterion it was measured for ([`layout-check.md`](./rules/layout-check.md#the-check-caps-the-verdict)).
