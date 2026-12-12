---
title: Agent0 runtime — running ui-verify inside a Dash0 Agent0 Automation
impact: HIGH
tags:
  - ui-verify
  - agent0
  - automation
  - playwright
---

# Agent0 runtime

On a Dash0 Agent0 Automation sandbox, `ui-verify` hits three obstacles at once: `aw-tester` is a custom agent type the host cannot dispatch (a measured host fact), and an automation has no Chrome extension and no user to answer a question (properties of any automation).
This rule makes the worker run there anyway; it changes no grading rule.

Detection, the generic substitutions, and the setup script are owned by [`agents/shared/rules/agent0-host.md`](../../../../agents/shared/rules/agent0-host.md) and are not restated here.
Agent0 mode is on iff `/tmp/workspace/agent-skills/env.sh` exists; source it at the start of every Bash call.
Rationale for the on-demand browser install below — the two-stage design, the time budget, the Chrome-for-Testing fallback, and the consent reasoning — lives in [`../references/agent0-browser-install.md`](../references/agent0-browser-install.md).

## Contents

- [Work from a checkout of the PR head](#work-from-a-checkout-of-the-pr-head)
- [Driver selection: Playwright, without the prompt](#driver-selection-playwright-without-the-prompt)
- [The browser precondition](#the-browser-precondition)
- [Dispatch `aw-tester` as a `general` sub-agent](#dispatch-aw-tester-as-a-general-sub-agent)
- [Preview auth comes from the automation's secrets](#preview-auth-comes-from-the-automations-secrets)

---

## Work from a checkout of the PR head

`run` reads the committed `.agents/aw/` config and writes `.agent/{branch}/…` scratch — all relative to a checkout.
When the working directory is not a checkout of the PR's repository at its head, make one before writing the criteria file:

```bash
. /tmp/workspace/agent-skills/env.sh
D=/tmp/workspace/ui-verify/<repo>
[ -d "$D/.git" ] || gh repo clone <owner>/<repo> "$D" -- --filter=blob:none -q
cd "$D" && gh pr checkout <n> -f
```

Everything below runs from that directory.
A clone that fails is `inconclusive: no checkout of <owner>/<repo> (<error>)` — never a run against the wrong tree.

## Driver selection: Playwright, without the prompt

| `--driver` | Agent0 outcome |
| --- | --- |
| `auto` (default) | **`playwright`.** Skip the MCP and Chrome checks: Playwright is the only driver on an Agent0 host — provided by the setup script or by [the on-demand install](../SKILL.md#on-demand-browser-install--run-and-verify) — so `auto` in [`aw-tester.agent.md` § Pick the driver](../agents/aw-tester.agent.md#pick-the-driver) resolves to it |
| `playwright` | `playwright` |
| `mcp` | `NOT RUN (mcp driver unavailable on this host — no Playwright MCP server)` |
| `chrome` | `NOT RUN (chrome driver unavailable on this host — no browser extension)`. A forced driver is never substituted |

Nothing asks a question on this host.

## The browser precondition

The setup script, or — when the sandbox skipped it or has none — [`SKILL.md`'s own on-demand browser install](../SKILL.md#on-demand-browser-install--run-and-verify), installs and smoke-tests Chromium and records the outcome in `UI_VERIFY_BROWSER`.
This precondition runs **after** that on-demand block, so any top-up it just performed is already reflected here.
Check it before dispatching:

```bash
. /tmp/workspace/agent-skills/env.sh
[ "$UI_VERIFY_BROWSER" = ok ] || echo "NOT RUN (playwright browser unavailable in this sandbox: $UI_VERIFY_BROWSER_REASON)"
```

Anything but `ok` stops the run with that line.
It is `NOT RUN`, never `red`: no driver executed, so there is no verdict to be red about, the same class as the other driver-unavailable returns.

Then link the installed modules into `aw-tester`'s run directory, so its [Playwright resolution](./probe.md#resolve-playwright) takes rung 2 (branch-local) and never downloads at run time:

```bash
. /tmp/workspace/agent-skills/env.sh
cd /tmp/workspace/ui-verify/<repo>   # or the checkout you started in; shell state does not persist
AW_DIR=".agent/$(git branch --show-current)/.aw-tester"
mkdir -p "$AW_DIR"
[ -x node_modules/.bin/playwright ] || ln -sfn "$UI_VERIFY_PLAYWRIGHT_NODE_MODULES" "$AW_DIR/node_modules"
```

The link carries both the `playwright` binary and the `@playwright/test` package the probe imports.
A project that has its own Playwright installed keeps rung 1, as it would anywhere else.
`PLAYWRIGHT_BROWSERS_PATH` from `env.sh` makes `aw-tester`'s idempotent `install chromium` a no-op.

## Dispatch `aw-tester` as a `general` sub-agent

The host cannot dispatch the custom type, so `aw-verify` sends the same input lines to a `general` sub-agent that reads the definition file:

```text
<dispatch>(
  subagent_type: "general",
  description: "Run the ui criteria in a browser",
  prompt: |
    Your procedure is /tmp/workspace/pr-reviewer/skills/ui-verify/agents/aw-tester.agent.md — read it and follow it.
    Run `. /tmp/workspace/agent-skills/env.sh` at the start of every Bash call.
    Work in <the checkout directory>.
    Criteria file: .agent/{branch}/verify/ui.md
    Target file: .agent/{branch}/verify/target.preview.yml
    Driver: playwright
    Recording: on
)
```

The sub-agent is one level deep and dispatches nothing.

A reply that opens with a refusal or a `BLOCKED` line is `inconclusive: aw-tester refused (<first line>)`, never a verdict.

## Preview auth comes from the automation's secrets

Every credential is read from an environment variable named in `.agents/aw/environments.yml` → `preview.auth` (`refresh.env`, `bypass_header.env`).
On this host those variables are the automation's `envVars` / secrets — set each one that file names.
One that is unset makes the authed criteria `skipped`, exactly as it does in CI, and the report says which variable was missing.

Setup is interactive: run `/aw-verify setup` locally and commit `.agents/aw/`; this host only reads it.
