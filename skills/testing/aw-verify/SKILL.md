---
name: aw-verify
description: >
  Proves the intent criteria a running app decides (ui, api, telemetry, or a repo's own custom witness), locally or on the
  PR preview: reads the sealed intent region, routes each runtime criterion to one witness
  (the aw-tester browser worker, a request probe, or telemetry-verify), fixes what it finds on a local stack one
  commit per finding, and reports with real screenshots. `setup` writes the committed `.agents/aw/` config every
  suite skill reads. Triggers on "/aw-verify".
disable-model-invocation: false
argument-hint: '[run [local|preview]|media|intent|setup|report] [<pr-url>|<pr-number>|<ticket-id>] [--no-fix] [--no-push] [--no-comment] [--loops <n>] [--as <role>] [--keep-stack] [--foreign-stack teardown|ask|abort] [--only ui] [--driver auto|mcp|playwright|chrome] [--no-recording] [--built-with atelier]'
license: MIT
metadata:
  author: mthines
  version: '5.1.0'
  workflow_type: orchestrator
  tags: [verify, e2e-verification, ui-verify, telemetry-verify, custom-verify, intent, stack-drivers, fix-loop, setup]
---

# aw-verify

Prove the sealed runtime criteria on a real environment, read what the services recorded while you did, and render the results through [`rules/report.md`](./rules/report.md), including its non-passing checklist.
Keep each capture's original SHA and criterion hash when carrying evidence forward. Recapture stale evidence instead of stamping old media with the new head.
Edge cases are proven only as sealed criteria (the profiles' repeat, interrupt, retry, invalid-input, idempotency, and layout items); this skill never invents its own.
Repo values come from `.agents/aw/` ([`rules/config.md`](./rules/config.md)); repo facts from `.agents/aw/notes.md`.
Who owns what and the anti-patterns: [`rules/delegation.md`](./rules/delegation.md); why it is shaped this way: [`references/design.md`](./references/design.md).

## Modes and flags

`run [local|preview] [<pr>|<ticket>]` is the default (no reference → the branch's PR).
It proves only the criteria whose method is `ui`, `api`, `telemetry`, or `custom <name>` (a witness the repo defines in `.agents/aw/verify/`, [`rules/custom-verify.md`](./rules/custom-verify.md)): a `test` criterion carries a sealed command that `intent.mjs --run --write` already proved, and its `intent-report:v1` row is its evidence in this report.
When `intent.mjs --check` names no criterion that needs a runtime, there is nothing to run: print `aw-verify: not needed — every criterion is a sealed test` and stop.
Which environment a caller runs comes from `verify/ui/verify.yml` → `verify:` when the repo has one: `scripts/verify-env.mjs --runtime yes|no` prints the run to take, `VERIFY_RUN: <none|local|preview|blocked> <before-pr|after-pr>` ([`rules/config.md § verify`](./rules/config.md#verify--path-scoped-environments)).
`media [<pr>]` captures the screenshots a rendering diff owes a reviewer when its criteria need no runtime, merges them into `.agent/{branch}/results.json`, and publishes through step 6 and the step 7 gate: [`rules/media-evidence.md`](./rules/media-evidence.md), [`rules/storybook-witness.md`](./rules/storybook-witness.md). It stops at once when `--check --media` already passes, starts no stack, and proves no criterion; `run` captures its own media through the browser worker, and the step 7 `--media` gate covers both.
`intent [<pr>]` publishes the acceptance criteria and stops: it runs the Run card's steps 0 and 1 (config, then `intent.md` and its [Step 4](./rules/intent.md#step-4--publish-the-criteria-on-the-pr) publish), starts no stack, browser, or probe, and prints `INTENT: <sealed|derived> — <n> criteria` ([`rules/intent.md` § Step 1](./rules/intent.md#step-1--read-the-sealed-region)). A later `run` reuses the same `intent.md` and the published `AC-n` IDs.
`setup` writes `.agents/aw/` ([`rules/setup.md`](./rules/setup.md)); `report` re-renders the last report and re-upserts the PR's verify report, with no stack, browser, or telemetry calls.
Every run with a PR ends by rendering its proof and, on trusted PRs, posting it — what was tested, why, the result, and uploaded screenshots and recordings — as the `aggregate` region of the PR's one verify report — on your own PR a region of the PR description, on anyone else's a comment — which a re-run from any account updates in place ([`rules/pr-comment.md`](./rules/pr-comment.md)): the verdict, what needs a human, the criteria once in a collapsed table above it, what is worth a look in the preview, and a media strip (one recording, then up to two screenshot thumbnails), everything else collapsed; whatever `policies.pr_comment` says. It posts without asking on your own PRs and on PRs opened by a bot in `policies.trusted_bots`; on anyone else's PR it renders the report, prints `comment: not posted (not your PR — ask)`, and asks once ([`rules/pr-comment.md § Whose PR posts automatically`](./rules/pr-comment.md#whose-pr-posts-automatically)). The comment is always written by `verify-comment.mjs` from `report.md`, never by hand. The script uploads every local screenshot and recording the report names (`--no-upload` skips that), never folds the aggregate (an older commit gets a visible banner), and refuses an aggregate that is only collapsed blocks.
**Your own PR:** fix, push, and re-verify until the verdict is `✅ verified`, at most 3 iterations — on `local` and `preview` alike — then post ([`rules/fix-loop.md § Own PR`](./rules/fix-loop.md#own-pr-fix-until-verified)). Someone else's PR: report only.

| Flag | Effect |
| --- | --- |
| `--no-fix` | Report findings, change no code |
| `--no-push` / `--no-comment` | Commit fixes but do not push / defer the PR comment — only for a caller that runs `report <pr-url>` itself afterwards (`aw`) |
| `--loops <n>` | Fix-and-reverify iterations (default and max `3`; `verify/telemetry/verify.yml` `loops` may lower it) |
| `--as <role>` | Run as `auth.identities.<role>` instead of the default identity ([`rules/auth.md § Several identities`](./rules/auth.md#several-identities)) |
| `--keep-stack` | Never tear the local stack down |
| `--foreign-stack <teardown\|ask\|abort>` | Overrides `policies.foreign_stack`; `aw` passes `abort` |
| `--only ui` | Prove only the `ui` criteria; what `/ui-verify <pr>` runs |
| `--driver` / `--no-recording` | Forwarded to the browser worker ([`browser-verification.md § Step 2`](./rules/browser-verification.md#step-2--run-the-browser-worker)) |

Someone else's PR is never fixed, on `local` or `preview`: its blocking findings are posted as review threads ([`ui-verify`'s `post-findings.md`](../ui-verify/rules/post-findings.md)) for the next `review-loop` run.

## Run card

Do these in order; `Read` a step's rule before its first action when it is not already in context.
Everything this run writes goes under `.agent/{branch}/verify/`, never `/tmp`, where another run uses the same names.

0. **Config** ([`rules/config.md § Resolve`](./rules/config.md#resolve-the-config-every-skill-before-any-other-step)). No `.agents/aw/environments.yml`, or no entry for the environment → run `setup` first; never guess a URL, dataset, or start command.
1. **Intent** ([`rules/intent.md`](./rules/intent.md)). Read the sealed region, keep the criteria `intent.mjs --check` names as needing a runtime, and route each to its witness in `intent.md`. The step 6 `--results` call publishes them; publish nothing here.
2. **Stack** ([`rules/local-stack.md`](./rules/local-stack.md) + the driver file; login per [`rules/auth.md`](./rules/auth.md): a stale session asks the [login hook](./rules/auth.md#the-login-hook-autonomous-sign-in) through a `needs-login` marker before it asks the user; the agent never reads `.agents/aw/.env.test-user`). Start it detached, logs to `procs/<name>.log`, poll the ready URL. A sandbox that refuses `listen` → drive the app's own request handler in-process and say `browser: not run (no local port)`.
   A criterion that needs a feature flag in a given state sets, proves, and restores it per [`rules/flags.md`](./rules/flags.md); it never asks the user to edit an env file.
   Before the stack starts, restore any flag an earlier run left set ([`flags.md` step 0](./rules/flags.md#protocol)); a `shared: true` flag is restored on every exit, and any flag that could not be restored is a `Degraded: flag <key> not restored …` line.
3. **Probe in windows** ([`rules/browser-verification.md`](./rules/browser-verification.md)). Per batch, append to `probes.jsonl`: `window_start`, run it, then `window_end` and each log's byte `log_offsets`.
   `custom <name>` criteria: run the repo's witness per [`rules/custom-verify.md § Run card`](./rules/custom-verify.md#run-card) (`scripts/custom-verify.mjs --resolve`, then `--run`, or `--up`, the dispatch, `--down`); it merges its rows into `probes.jsonl` and `findings.jsonl`, and only `OUTPUT: pass` is a `✅`.
   `ui` criteria: write `ui.md` and the target file, dispatch the `aw-tester` worker once for all of them, and grade its layout sample; a layout finding fails the criterion it was measured for. Then `api` and `worker` probes, each with a read of its side effect.
   A defect that blocks the path (a 500, a build error, a crash) → record it, then route around it without changing code (another dev-server mode, a direct request, seeded state) and keep probing; one defect must not hide the next.
4. **Telemetry, once** ([The two witnesses](#the-two-witnesses)), only when a criterion is `api`, `worker`, or `telemetry`, or `is-ui-diff.mjs` says the diff is not UI-only: after the last window closes, dispatch `telemetry-verify` over all of them and save its block to `telemetry.md`. Otherwise its line reads `not read (no criterion has a backend effect)`.
5. **Findings** ([`rules/findings.md`](./rules/findings.md)): one JSON line per defect in `findings.jsonl`, with its probe and evidence.
6. **Fix** (your own PR or no PR yet, `local` or `preview`; never someone else's PR; unless `--no-fix`: [`rules/fix-loop.md`](./rules/fix-loop.md)), then **report**: write `results.json` and publish both regions in one call, `node "${CLAUDE_SKILL_DIR}/scripts/verify-comment.mjs" --pr <pr-url> --results .agent/<branch>/verify/results.json --from-intent .agent/<branch>/intent.md` ([`rules/report.md § Results file`](./rules/report.md#results-file)); then **cleanup** ([`rules/local-stack.md § Cleanup`](./rules/local-stack.md#cleanup)). After a fix, re-run the probe that found it and publish again; stop at `✅ verified` or at `--loops`, and report a finding open at the cap under `open`.
   A criterion that failed and then passed after a fix commit writes one fast-lane lesson, when a `Covers <profile>:` line maps an item to it: `node "$L" write --prefix aw-verify --sig <profile>:<item> --path <a file the criterion's {glob} owns> --pr <n> --trigger verify-fail-fixed --lesson "<≤ 200 chars: what failed and the rule that prevents it>"`, with `L="$(cd -P "${CLAUDE_SKILL_DIR}/../../.." && pwd)/agents/shared/scripts/lessons.mjs"`; make the `CALL` it prints, and skip it on `skip` or a missing tool.
7. **Gate** (every run, after every re-post). With a PR: `node "${CLAUDE_SKILL_DIR}/scripts/verify-comment.mjs" --pr <pr-url> --check [--ui] [--media] --media-fresh --repo-dir .`, with `--ui` on a UI diff and `--media` on a diff that changes a rendering file ([`rules/media-evidence.md`](./rules/media-evidence.md)). It exits `1` and names what the PR lacks: the `intent` region, a criterion still `⬜`, an `aggregate` not in the shape the `--results` call writes, a UI diff with no sealed `ui` criterion, a rendering diff with no screenshot and no `media: not needed — <reason>` line, or a screenshot older than the head whose diff since its own capture touches a UI file with no `media:unchanged-since` justification ([`rules/pr-comment.md § Media provenance`](./rules/pr-comment.md#media-provenance)). Fix each line and re-run until it prints `report complete`; never end the run, print `AW RUN COMPLETE`, or say the PR is verified before it does. A PR you may not write to prints `gate: not run (<reason>)`.
   With no PR yet: first mark every AC in `intent.md` from the final results with `node "${CLAUDE_SKILL_DIR}/scripts/verify-comment.mjs" --local .agent/<branch>/verify --marks '<json>'`, then run `node "${CLAUDE_SKILL_DIR}/scripts/verify-comment.mjs" --check --local .agent/<branch>/verify [--ui]`. It applies the same rules to `intent.md` and `report.md`, counts an AC with no mark as not run, and names every AC line it cannot parse, such as one with no `[kind:target]` tag; re-run until it prints `local report complete`, and never hand back to the caller before it does.
8. **Smoke compile** (`run preview` only, after Gate, on a verdict of `✅ verified`): [`rules/smoke-compile.md`](./rules/smoke-compile.md). Picks the first passing `ui` criterion whose worker `route` performed no mutation, compiles that route into a committed Playwright script `deployment-verify` replays after the deploy, and drafts (never commits) its `probes.yml` wiring. Gated on the repo having opted a production identity into `environments.yml`; absent that, or with no read-only route, it reports which and compiles nothing, never a reason to hold the run.

The verdict is the most severe row of [`rules/report.md § Verdict`](./rules/report.md#verdict) whose condition holds, in the order `⛔`, `Not verified`, `⚠️`, `✅`: an AC that fails or a guardrail that does not hold is `Not verified`; an AC verified on a stand-in, not on its own target, caps the run at `⚠️` ([`rules/report.md § Substitution`](./rules/report.md#substitution)); a defect outside the ACs is reported but does not flip it.

## The two witnesses

```text
Agent(subagent_type="aw-tester", prompt="Criteria file: … Target file: … Driver: … Recording: …")   # browser-verification.md § Step 2
Agent(subagent_type="general-purpose",
      prompt='Run Skill("telemetry-verify", "--env <env> --windows .agent/<branch>/verify/probes.jsonl [--host <preview host>] [--driver <driver>] --brief .agent/<branch>/intent.md --out .agent/<branch>/verify/findings.jsonl --no-comment") and return only its TELEMETRY block')
```

- Backend `dash0-mcp` → first check that `mcp__<telemetry witness mcp_server>__getSpans` exists. Absent → `telemetry: skipped (Dash0 MCP server '<name>' not connected)`, no dispatch; never query another Dash0 server, whose empty answer proves nothing.
- One dispatch per run, after the last window: the sub-agent pays its setup once, and its ingest wait starts from the last window. A fix loop dispatches once more for the windows it re-probed.
- The worker reads no telemetry and posts nothing; `telemetry-verify` always gets `--no-comment`, so the PR holds one aggregate ([`rules/pr-comment.md`](./rules/pr-comment.md)).
- A path that emits no web event, span, or log (a client-side fill, a local-state apply) cannot be `confirms`: report it as `no regression observed (path emits no signal)` and say the browser run is its only proof.
- The block has `pipe:`, one `AC-n <verdict>` line per AC, `signals:`, `findings:`, and `[receipt] verdict: confirms|contradicts|ambiguous|null`; its findings join `findings.jsonl` as `T-<n>`.
- On Dash0 Agent0 the sub-agent type is `general`; with no dispatch tool, run it here and say `telemetry: same-context (reduced independence)`.

## Core principles

1. **Intent before clicks.** The sealed intent region defines "works"; the diff only shows where to look.
2. **The running code is the PR's code.** Prove the change is in the checkout and the environment serves it.
3. **Evidence or it did not happen.** Every pass and finding cites a screenshot, a response, a span, or a log line.
4. **Graceful is a requirement.** A crash, blank screen, unhandled rejection, raw stack trace, or silent no-op on bad input is a finding.
5. **Telemetry is the second witness.** A green UI with an ERROR span behind it, or a request whose trace never reached the API, is a finding.

## Definition of done

- [ ] `verify-comment.mjs --check [--ui]` printed `report complete` after the last post, or, with no PR, `--check --local` printed `local report complete`: it is the proof of the next four items on the PR, so a run that skipped any of them cannot pass it.
- [ ] The `intent` region on the PR, written by the `--results` call, its statuses (`⬜ ✅ ❌ ⏭️`) and each row's `Checked:` line matching the final results; a `test` row shows its `intent-report:v1` run as its proof.
- [ ] `intent.md`, `probes.jsonl`, `findings.jsonl`, and `results.json` under `.agent/{branch}/verify/`; `ui.md`, `shots/`, and `layout.jsonl` for a UI change.
- [ ] Every AC and guardrail: `pass`, `fixed → pass`, `fail`, or `⏭️ not verified on target (<what ran instead>)`, with evidence; every changed surface in the Coverage table.
- [ ] A `TELEMETRY` block covering every window, or the `not read (no criterion has a backend effect)` line step 4 allows; a connected Dash0 MCP server is never a reason to skip a run step 4 requires.
- [ ] Each fix its own commit, pushed per policy; stack left per policy.
- [ ] A diff that changes a rendering file: the `aggregate` holds screenshots (stories from the Storybook witness, routes from the browser worker) or `media: not needed — <reason>`; `--check --media` is the proof.
- [ ] The PR comment's `aggregate` region posted with every screenshot and recording uploaded, or a `comment: not posted (<reason>)` line.
- [ ] `run preview` on a UI diff: a smoke compile line in the report ([`rules/smoke-compile.md` § Skip lines](./rules/smoke-compile.md#skip-lines)) — compiled, defaulted, gated out and why, or not applicable. Never silently absent.
