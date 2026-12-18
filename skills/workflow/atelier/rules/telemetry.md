---
title: Telemetry — one atelier.run span per attempt
impact: MEDIUM
tags: [atelier, telemetry, otlp, dash0]
---

# Telemetry

Load this file to wrap a wait, to end a run that recorded no stage, or to set up or debug the export.
Count attempts by `atelier.run.id` and group related attempts by `atelier.workflow.id` on `atelier.run` spans, including children ([`scripts/telemetry.mjs`](../scripts/telemetry.mjs)).
Example: a hold followed by a merge five minutes later in the same conversation and run directory on the same PR counts as two attempts, not one attempt per trace.
**Why:** [`../references/telemetry.md`](../references/telemetry.md).

## What records it

The scripts record every run boundary; never spend a tool call on telemetry alone.

| Boundary | Recorded by |
| --- | --- |
| run start, preflight gaps, the work (ticket, task, branch, repo); a run still open is closed as [abandoned](#abandoned-runs) | `preflight.mjs` |
| the PR and its author once a command names the PR; the next stage on a resume, and the human wait before it | `state.mjs --next`, `--companions`, `--record`, `merge-gate.mjs --pr` |
| the resolved adapters; one `loop` record per `--failure-line` that names an edge | `atelier.mjs next` |
| Build end, the companions, each after-Build checklist step | `state.mjs --companions`, `--checkpoint` |
| the gate decision and its facts | `merge-gate.mjs` |
| a stage decision; a run-ending decision exports the run | `state.mjs --record` |
| `atelier.wake` after a GitHub read and any required state update, separate from the finished run | `state.mjs --wake` |
| the `atelier.run.state` gauge at each boundary above and each `wait` | `telemetry.mjs` |
| tokens, models, and an estimated cost per stage and per run, read once when the run is exported | `telemetry.mjs`, through `usage.mjs` |

Match `atelier.wake.blocker` to `atelier.run.blocker` on the same PR and head, then group by `atelier.wake.event` and `atelier.wake.action`.
Count `merged` on a wake as a GitHub observation, never as an Atelier merge or another run.

The ledger is `<git common dir>/atelier-telemetry/telemetry.jsonl`, shared by every worktree of the clone; the run journal and checklist live beside it.
When that path is not writable (a Codex thread, a permission block), the scripts use a private temporary directory keyed by the clone and keep using it while it exists.
Set `ATELIER_RUN_DIR` to give a second concurrent run in the same clone its own directory.
Telemetry writes only to the ledger and stderr, never to stdout, and never changes a script's exit code.

## Usage and cost

Add nothing: the export reads usage itself, one read per stage window and one for the run.
In Amp it runs `amp threads usage <thread> --details` for the run's thread.
In Claude Code it reads the session's transcripts, `<config>/projects/<project>/<session>.jsonl` and each sub-agent's file under `<session>/subagents/`, where `<session>` is `CLAUDE_CODE_SESSION_ID` as preflight saw it and `<config>` is `CLAUDE_CONFIG_DIR` or `~/.claude`.
It reads only when an export target is set and the run is not a smoke run.
Codex and any other harness export no usage attribute at all; unknown is never `0`.
A failed, slow, or unreadable read leaves the run, its exit code, and its stdout exactly as they were, and is never a `Degraded:` item.

| Setting | Does |
| --- | --- |
| `ATELIER_USAGE=off` | reads no usage |
| `ATELIER_AMP_BIN` | the `amp` binary to call (Amp only) |
| `ATELIER_USAGE_TIMEOUT_MS` | the limit of one `amp` call, default 20000 (Amp only; Claude Code transcripts are bounded by their total size) |
| `telemetry.pricing` in `.agents/aw/atelier.yml` | a model's USD per million tokens (`input`, `output`, `cache_read`) by the name Amp reports; replaces the shipped entry for that model |

`atelier.cost.usd` is an estimate from that table, never a bill.
A model with no entry exports its tokens and no cost.
Schema and queries: [`telemetry-queries.md`](../references/telemetry-queries.md#cost).

```text
✗ treat a missing atelier.cost.usd as a free run
✓ a missing atelier.cost.usd means unknown: no price, or a harness that reports no usage
```

## What you add

Three things, each on a command you already run.

1. **Waits.** Run every command that only waits on CI or a review through `wait`, which runs it and exits with its code.
   Kinds: `ci` (checks, `ci-wait.mjs`, the undraft poll), `review` (`approval-wait.mjs`), `human`, and `other`.

   ```text
   ✗ node "$A/telemetry.mjs" wait ci; gh pr checks <pr-url> --watch        # nothing after --: a zero-length wait
   ✓ node "$A/telemetry.mjs" wait ci -- node "$A/ci-wait.mjs" --pr <pr-url>
   ```

2. **Memory.** On Build's `--record`, pass `--memory "lessons_used=<n>,<fast lane>"`: `<n>` is the lessons the builder applied (`0` when none), and `<fast lane>` is the line `lessons.mjs applied --lessons .agent/atelier-lessons.json --artifacts <the CI checks output of the first push>` prints (`arm=…,loaded=…,ids=…,bytes=…,applied=…,applied_count=…`; [build.md](./build.md#build-adapters) wrote the lessons file). They export as `memory.arm`, `memory.loaded`, `memory.ids`, `memory.bytes`, `memory.applied`, and `memory.applied_count`.
3. **Exits with nothing recorded.** A preflight stop, or a Build that fails before a PR exists, ends the run on your last command:

   ```bash
   node "$A/telemetry.mjs" finish --outcome stopped --reason "<the Needs you: gap>"             # preflight stop
   node "$A/telemetry.mjs" finish --stage build --decision failed --reason "<Needs you: line>"  # Build failed, no PR
   ```

## Export

Export is opt-in; `telemetry-summary.json` next to the ledger is written either way.
The first row that applies wins:

| Set | Exports to |
| --- | --- |
| `ATELIER_TELEMETRY=off` | nothing |
| `ATELIER_OTLP_ENDPOINT` (+ `ATELIER_OTLP_HEADERS`) | that endpoint |
| `PR_REVIEWER_OTLP_ENDPOINT` (+ `_HEADERS`), unless `PR_REVIEWER_TELEMETRY=off` | pr-reviewer's backend |
| `ATELIER_TELEMETRY=on` and `OTEL_EXPORTER_OTLP_ENDPOINT` | the host's OTLP endpoint |
| an Amp session with an enabled Dash0 plugin | the plugin's endpoint, token, and dataset |
| none of these | nothing |

1. Each `ATELIER_*`, `PR_REVIEWER_*`, and `OTEL_EXPORTER_OTLP_*` value can also come from the gitignored `.agents/aw/.env` at the worktree's top level.
   A process variable wins over the file, even when empty; an endpoint and its headers always come from the same layer.
   `AW_ENV_FILE=off` disables the file; `AW_ENV_FILE=<path>` reads another one.
2. In Amp, with no row above it, read `.amp/dash0-agent-plugin.local.md` at the worktree top level, else `~/.amp/dash0-agent-plugin.local.md`.
   The project file replaces the user file; never borrow a missing credential from the user file.
   Honour `enabled: false`; read `AMP_PLUGIN_OPTION_*` before the file's keys, then `DASH0_*`.
   The token comes from the macOS keychain, then `AMP_PLUGIN_OPTION_AUTH_TOKEN`, then the file's `auth_token`; never `DASH0_AUTH_TOKEN`.
3. `ATELIER_MODEL` (or `preflight.mjs --model <id>`) names the model; `ATELIER_HARNESS` overrides the detected harness.
   `telemetry.mjs diagnose` prints the harness, the ledger path, and the selected export, and sends nothing.
   `telemetry.mjs smoke` exports one synthetic run, and exits 1 when the export failed.
4. A run is marked `atelier.smoke=true` and dropped from every panel only when `ATELIER_SMOKE=1` (`env`), the repo has no `origin` (`no-remote`), or it came from `smoke` (`smoke-command`).
   Set `ATELIER_SMOKE=1` in every test or e2e path that can export.

```text
✗ switch the endpoint to production and keep the development token
✓ set the production endpoint and its token together, in one layer
```

## First run

Run the [personal first-run gate](./init.md#first-run-gate) before routing any invocation; `/atelier init` rechecks or repairs it.
A saved choice skips onboarding questions, never live access checks.

Only when the person asks for worktree-only export settings, use [`scripts/telemetry-env.mjs`](../scripts/telemetry-env.mjs) on `.agents/aw/.env`:

| Step | Does |
| --- | --- |
| `--check` | prints `present`, `env <source>` (the process env already decides the export), `missing`, or `no-repo`; writes nothing |
| `--init` | only on `missing`: writes a commented template; prints `blocked` and writes nothing when the path is not gitignored |
| `--set --token <t> [--region r] [--dataset d] [--endpoint url]` | only after `--init`: fills `ATELIER_OTLP_ENDPOINT` and `ATELIER_OTLP_HEADERS`; never prints the token |

`present` proves only that the file exists, never that export works or that personal init is done.
Collect a token through secure local input, never in chat or in a command the transcript shows.
`ATELIER_TELEMETRY=off` in the same file disables the export and keeps the lines.

```text
✗ write .agents/aw/verify/telemetry/verify.yml to set up the export   # that file is the application's telemetry config
✓ telemetry-env.mjs touches only .agents/aw/.env
```

## Schema

Every span, attribute, and metric name is a dashboard contract: renaming one empties the panels that read it.
Group by `*.reason_bucket` (`REASON_BUCKETS` in `telemetry.mjs`) and `*.hold_kind` (`HOLD_KINDS` in `state.mjs`), never by a free-text reason.
The full schema, the queries, and the dashboard: [`../references/telemetry-queries.md`](../references/telemetry-queries.md).

## Abandoned runs

The next `preflight.mjs` closes a run that has no run-ending record as `abandoned`, reason `superseded: a later run began`.
Its root span carries `atelier.abandon.last_event`, `.idle_s`, and `.same_work`.
A run with no decision that was active ≤ 20 s (`DUPLICATE_MAX_ACTIVE_S`) is also `atelier.run.duplicate=true`, bucket `duplicate`.
Every throughput query filters `atelier_run_duplicate=""`, and the merge rate also drops `awaiting_go` runs from its denominator ([queries](../references/telemetry-queries.md#abandoned-runs)).
