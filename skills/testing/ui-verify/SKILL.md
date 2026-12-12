---
name: ui-verify
description: >
  Browser witness for a UI PR: turns the sealed `ui` criteria into specs, runs
  them on the preview (or a local stack with `--env local`) with evidence, tries
  to break them, runs the layout check and telemetry-verify, and posts the proof
  with screenshots and recordings to the PR's verify report. Web only; triggers
  on "verify this PR's preview", "try to break this PR's preview", "/ui-verify".
disable-model-invocation: false
argument-hint: '[run] [pr-url|pr-number|specs-path] [--env preview|local] [--as <role>] [--url <url>] [--driver auto|chrome|playwright] [--no-screenshots] [--no-recording] [--no-telemetry] [--no-motion] [--post-findings] [--no-comment] [--wait-preview <min>] [--unattended]'
license: MIT
allowed-tools: Bash(gh *) Bash(git *) Bash(jq *) Bash(node *) Read Edit Write Grep Glob Skill Task Agent AskUserQuestion mcp__github__pull_request_read mcp__github__update_pull_request mcp__github__pull_request_review_write mcp__github__add_comment_to_pending_review mcp__github__issue_read mcp__github__add_issue_comment mcp__github__update_issue_comment mcp__Dash0__getWebEvents mcp__Dash0__getAttributeKeys mcp__Dash0__generateDash0Url
metadata:
  author: mthines
  version: '2.3.0'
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

Run a pull request's sealed `ui` criteria against the live preview deployment.
The runner may take a different route than the written steps — it records each deviation — but it passes a spec only when every expected outcome was observed, with evidence, on the component the PR changed.

## Contents

- [Files](#files)
- [Operations](#operations)
- [On a Dash0 Agent0 host](#on-a-dash0-agent0-host)
- [Step 0: Resolve your GitHub access path](#step-0-resolve-your-github-access-path)
- [Operation `run`](#operation-run)
- [Hard rules](#hard-rules)

## Files

This skill's own rules are linked where they apply below. It reuses these and never forks them:

| Concern | Owner |
| --- | --- |
| Spec formats: intent (`Format: intent`) and grammar (`WHEN/THEN/AND`, locators, `url:`, `network:`, `semantic:` via [`jev-assert`](../../quality/jev-assert/SKILL.md)) | [`intent-spec.md.template`](./templates/intent-spec.md.template) and [`specs.md.template`](./templates/specs.md.template); why intent specs: [`references/intent-specs-rationale.md`](./references/intent-specs-rationale.md) |
| Spec-run contract (locators, auth, verdict, intent grading — § 6, `--record-video`) | [`spec-run-contract.md`](./rules/spec-run-contract.md); `aw-tester`'s own rules: [`aw-tester-auth.md`](./rules/aw-tester-auth.md), [`aw-tester-captures.md`](./rules/aw-tester-captures.md), and [`aw-tester-intent-probe.md`](./rules/aw-tester-intent-probe.md) |
| Config: environments, login, fixtures, UI surface, layout settings | `.agents/aw/environments.yml` and `.agents/aw/ui.yml` — the `aw-verify` skill's `rules/config.md`; written by `/aw-verify setup` |
| The PR comment: one per PR, this skill owns its `ui` region | the `aw-verify` skill's `rules/pr-comment.md` and `scripts/verify-comment.mjs` |
| Telemetry of the run | `telemetry-verify`, dispatched per window with `--no-comment` ([`rules/runner.md § Step 4c`](./rules/runner.md#step-4c-telemetry--telemetry-verify-on-each-window)) |
| Layout check: overlap, clipped text, overflow at several viewport widths — the one pass that caps the verdict | [`rules/layout-check.md`](./rules/layout-check.md), [`runner.md § Step 4f`](./rules/runner.md#step-4f-layout-check--overlap-clipped-text-overflow) |

Why `SKILL.md` is shaped this way: [`references/skill-design.md`](./references/skill-design.md).

## Operations

There is one operation, `run`; `verify`, or no operation token, means `run`.
Setup is `/aw-verify setup`; this skill has none.
This skill never writes specs into the PR body: the sealed `intent:v1` region is the only published list of checks.

```text
/ui-verify https://github.com/dash0hq/dash0/pull/23560       # run the sealed ui criteria on the preview
/ui-verify run .agent/my-branch/specs.md --url http://localhost:3000 --env local
```

`run` takes screenshots by default (`--no-screenshots` opts out) and picks a driver with `--driver`:

| `--driver` | Runner |
| --- | --- |
| `auto` (default) | Chrome if the extension is connected; otherwise Playwright, announced with a one-line notice — never a question |
| `chrome` | [`aw-tester-chrome`](../aw-tester-chrome/SKILL.md) in-session; never falls back to Playwright |
| `playwright` | [`aw-tester`](./agents/aw-tester.agent.md) sub-agent — CI, remote envs, no browser extension |

`--unattended` (for loops, CI, and Agent0): read [`rules/unattended.md`](./rules/unattended.md) when the flag is passed or the host is Agent0.

## On a Dash0 Agent0 host

**In a Dash0 Agent0 Automation sandbox** (`/tmp/workspace/agent-skills/env.sh` exists), read [`rules/agent0-runtime.md`](./rules/agent0-runtime.md) before Step 0.
It works from a checkout of the PR head, resolves `auto` straight to Playwright (no user is present, and Playwright is the only driver on an Agent0 host — installed by the automation's setup script or by the [on-demand install below](#on-demand-browser-install--run-and-verify)), checks the browser the setup installed, and dispatches `aw-tester` as a `general` sub-agent that reads its definition file — the host cannot dispatch the custom type.
Agent0 mode implies [`--unattended`](./rules/unattended.md) whether or not the caller passed it.

**Read linked files from the install, never from the imported folder.**
An Agent0 import can hold this `SKILL.md` alone, with no `rules/` or `scripts/` beside it.
Whenever `/tmp/workspace/agent-skills/env.sh` exists, source it (`. /tmp/workspace/agent-skills/env.sh`) in every Bash call, and read every `rules/…` or `scripts/…` file this skill links from `$AGENT_SKILLS_ROOT/skills/ui-verify/`, every sibling skill from `$AGENT_SKILLS_ROOT/skills/<name>/`, and every `agents/<path>` link from `$AGENT_SKILLS_ROOT/<path>`.
When `$AGENT_SKILLS_ROOT/skills/ui-verify/SKILL.md` differs from the copy you are running, or you cannot compare them, follow the installed copy: **the installed copy at `$AGENT_SKILLS_COMMIT` wins**, because the rules it links come from that commit, and an import is a snapshot that goes stale.

**An unprepared Agent0 host** has no `env.sh` but has `/tmp/workspace`, `/tmp/.opencode/skills/`, or `/tmp/.opencode/agents/general.md`.
`run` installs the Playwright browser themselves on this host — see [On-demand browser install — run and verify](#on-demand-browser-install--run-and-verify) below — and report `NOT RUN (Agent0 sandbox not prepared: …)` only when that install itself fails, never a question and never a `red`.
Check for this host first, before Step 0 and before running any script this skill links.

#### On-demand browser install — run and verify

This block is owned here, not in a linked file, because a `SKILL.md`-only import must still reach it.
It runs only for `run`, never under `--driver chrome`, which needs no Playwright browser.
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

## Step 0: Resolve your GitHub access path

Resolve which path you have — `gh` CLI, `mcp__github__*` tools, or neither — per [`agents/shared/rules/github-access.md`](../../../agents/shared/rules/github-access.md).
Resolve once, state the path, and use it for the whole run.
The commands in this skill are the `gh`-path form; on the `mcp` path use these equivalents:

| `gh`-path command | `mcp`-path equivalent |
| --- | --- |
| `gh pr view <pr> --json body` | `mcp__github__pull_request_read` with `method: "get"` |
| `gh pr edit <pr> --body <body>` | `mcp__github__update_pull_request` with `body` |
| `gh api repos/<owner>/<repo>/pulls/<n>/comments … -f subject_type=file` (`--post-findings` threads) | `mcp__github__pull_request_review_write` (`create`, then `submit_pending`) around `mcp__github__add_comment_to_pending_review` with `subjectType: "FILE"` |
| `node …/verify-comment.mjs --pr <pr> --section ui …` (the verify report's `ui` region) | Own PR, or a trusted author's PR whose description already holds the report: `mcp__github__pull_request_read` (`get`), the script with `--dry-run --to body --existing <PR body>`, then `mcp__github__update_pull_request`. Any other PR: `mcp__github__issue_read` (`get_comments`), the script with `--dry-run --existing <comment body>`, then `mcp__github__update_issue_comment`, or `mcp__github__add_issue_comment` when none exists |
| `gh api repos/<owner>/<repo>/deployments?sha=…` | **none — see below** |

**`run`'s URL resolution has no `mcp` path.**
No `mcp__github__*` tool exposes deployments, so on the `mcp` path `run` must take an explicit `--url <preview-url>`.
Without one, report `inconclusive: no access path for deployment lookup (pass --url)` and stop — never report `inconclusive: preview not deployed`, which claims a fact about the deployment that was never checked.
[`rules/preview-url-resolution.md § The access-path precondition`](./rules/preview-url-resolution.md#the-access-path-precondition-check-this-before-step-1) enforces this branch, and [`rules/runner.md § Step 2`](./rules/runner.md) treats it as terminal.

## Operation `run`

Follow [`rules/runner.md`](./rules/runner.md). In outline:

1. **Get the specs** per [`rules/spec-sources.md`](./rules/spec-sources.md): one spec per sealed `ui` criterion, else a local `specs.md`, else a legacy block on an older PR. `run <specs-path>` reads that file instead. None → report `no spec` and stop.
2. **Resolve the preview URL** per [`rules/preview-url-resolution.md`](./rules/preview-url-resolution.md); `--url` overrides it and is required with a local `specs-path` or on the `mcp` path. Any `inconclusive: …` from that file is terminal.
3. **Materialize** `.agent/{branch}/.ui-verify/specs.md` and `aw-tester`'s target (`.agent/{branch}/aw-target.<env>.yml`, or `aw-target.<env>.<role>.yml` under `--as`) from `.agents/aw/environments.yml` and `ui.yml` ([`runner.md § Step 3`](./rules/runner.md#step-3-materialize-the-ephemeral-files)).
4. **Run** with the selected driver, mode `--all` ([`runner.md § Step 4`](./rules/runner.md#step-4-select-the-driver-and-run)). Then the layout check against every passing spec at several viewport widths ([`rules/layout-check.md`](./rules/layout-check.md); no flag skips it — [opt-out is config-only](./rules/layout-check.md#opt-out)) and `telemetry-verify` on the spec window ([`runner.md § Step 4c`](./rules/runner.md#step-4c-telemetry--telemetry-verify-on-each-window); `--no-telemetry` skips). When `is-motion-diff.mjs` finds motion in the diff, a motion profile follows ([`rules/motion-profile.md`](./rules/motion-profile.md); `--no-motion` skips). The telemetry and motion passes never change the verdict; **the layout check does** — an overlap, a clipped label, or horizontal overflow is folded into `findings.jsonl` at `severity: high` ([`rules/layout-check.md § The check caps the verdict`](./rules/layout-check.md#the-check-caps-the-verdict)), so it caps the report at `❌ not verified` until it is fixed. Every spec is recorded as an `.mp4` through `screencast` ([`rules/recording.md`](./rules/recording.md); `--no-recording` skips).
5. **Report** per [`runner.md § Step 5`](./rules/runner.md#step-5-report-the-verdict): per-spec verdict, intent-spec routes, evidence and deviations, screenshots, recordings, then the layout, telemetry, and motion lines and findings. Then **post** the `ui` region of the PR's verify comment, with every screenshot and recording uploaded ([`runner.md § Step 5a`](./rules/runner.md#step-5a-post-the-ui-region)); `--no-comment` skips it, and a parent that posts its own report always passes it. `--post-findings` also writes blocking results as review threads ([`rules/post-findings.md`](./rules/post-findings.md)). `--attach-media`, from older callers, is accepted and changes nothing.

## Hard rules

- **Never fork either spec format.** Both are `aw-tester`'s: the grammar in `specs.md.template`, the intent format in `intent-spec.md.template`. If a behavior cannot be expressed in them, say so — never invent syntax or fields.
- **A route may change; an outcome may not.** An intent spec passes only when every `**Expected:**` item was observed with an evidence line, every `[must-follow]` step was performed as written, and the `**Changed:**` target was exercised — the contract's grading table decides. Deviations on plain steps are reported, never failed.
- **Never weaken a spec to make it pass, and never fix code.** A red verdict is a finding; the runner reports.
- **Never store a secret in the spec, or the target file.** Credentials live in the environment, named by `.agents/aw/environments.yml`; the spec is public.
- **On Agent0, `aw-tester` is still a dispatched sub-agent** — a `general` sub-agent pointed at its definition file ([`rules/agent0-runtime.md`](./rules/agent0-runtime.md)). A missing sandbox browser is `NOT RUN (…)`, never `red`.
- **`--unattended` never asks** ([`rules/unattended.md`](./rules/unattended.md)): no `AskUserQuestion` on any path, and a run with no driver is `inconclusive`, never a hang or `red`.
- **Telemetry never changes the verdict, and this skill never queries it** — `telemetry-verify` reads each window ([`rules/runner.md § Step 4c`](./rules/runner.md#step-4c-telemetry--telemetry-verify-on-each-window)).
- **Only `--post-findings` writes review threads, and only blocking results**: a failing spec, a layout finding, or a `critical`/`high` telemetry finding, deduped by fingerprint ([`rules/post-findings.md`](./rules/post-findings.md)).
- **Overlapping content is broken, and the layout check is the one pass that says so to the verdict.** Text on a tag or icon, a clipped label with no fallback, horizontal overflow, or a layout that breaks at a configured width is `severity: high` and caps the report at `❌ not verified` until fixed — never waved through as a low-severity note or an "open item" ([`rules/layout-check.md`](./rules/layout-check.md)). The only way off is a documented `.agents/aw/ui.yml` opt-out with a `reason`; there is no per-run flag.
