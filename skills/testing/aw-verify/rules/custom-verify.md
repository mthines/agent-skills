---
title: Custom verify — a witness the repo defines in config, not in a skill
impact: HIGH
tags:
  - custom-verify
  - witness
  - config
  - aw-verify
---

# Custom verify

A repo whose change cannot be proven in a browser, by a request, or from telemetry (a live DAW, a CLI run, a hardware rig) defines its own witness in `.agents/aw/verify/`.
The witness is configuration plus a committed script or brief; no new skill.
`aw-verify` routes a criterion to it, runs its lifecycle, and renders its output like every other witness.

## Contents

[Files](#files) · [The manifest](#the-manifest) · [Lifecycle](#lifecycle) · [Output contract](#output-contract) · [Run card](#run-card) · [Built-in drivers](#built-in-drivers-and-aliases) · [Rules](#rules)

## Files

One folder per witness; a simple witness is the single file `verify/<name>.yml`.

```text
.agents/aw/verify/reaper/
  verify.yml        # the manifest — schema: ../../verify.schema.json
  instructions.md   # agent driver: the sub-agent's brief
  profile.md        # criteria checklist that replaces the built-in profiles for this witness's criteria
  probe.mjs         # command driver: the committed script
```

Schema: [`verify.schema.json`](../verify.schema.json); template: [`templates/aw/verify.yml`](../templates/aw/verify.yml); script: [`scripts/custom-verify.mjs`](../scripts/custom-verify.mjs).
A witness name is lower-case letters, digits, and hyphens, and never a built-in method name (`ui`, `api`, `telemetry`, `test`, `human`, `custom`).

## The manifest

| Key | Meaning |
| --- | --- |
| `driver` | `command` (a committed script writes the output), `agent` (a sub-agent reads `run.instructions` or `run.skill`), `ui`, `telemetry` ([built-ins](#built-in-drivers-and-aliases)) |
| `applies.paths` | Globs. A diff touching one should carry `proof: custom <name>` criteria. `intent.mjs --check --since <base>` prints `· note: witness <name> applies to <file>, no criterion has proof: custom <name>` when it does not, and `--resolve` prints `SUGGEST:`. A criterion whose proof is `custom <name>` always routes here |
| `applies.required` | Default `false`. `true` turns that note into `INTENT: invalid`: the repo's rule that a change to `applies.paths` is proven by this witness |
| `env` | An entry of `environments.yml` (`local`). URL, stack, auth, and fixtures stay there; the run card starts that environment's stack first, and the script gets `AW_VERIFY_URL` |
| `environment` | `preconditions`, `setup`, `ready`, `teardown`, `lock` ([Lifecycle](#lifecycle)) |
| `run` | `command` or `instructions` / `skill`, plus `allowed_tools`, `timeout_seconds`, `safety` |
| `profile.md` (a file, not a key) | The checklist for this witness's criteria, in the `intent` skill's profile item format. `intent.mjs --check` applies it as `custom-<name>` whenever a criterion has `proof: custom <name>`, asks for a `Covers custom-<name>:` line, and judges those criteria by it alone, never by the `api-endpoint` or `ui-component` profile their surface kind would trigger |
| `finding_prefix` | Upper-case prefix of this witness's finding ids; default the name in upper case |

```yaml
# .agents/aw/verify/rig/verify.yml
version: 1
driver: command
applies: { paths: ['rig/**'] }
environment:
  preconditions: [{ name: rig attached, run: 'rig status', why: plug the rig in }]
  setup: ['rig start --name verify']
  ready: { run: 'rig ready --name verify', timeout_seconds: 60 }
  teardown: ['rig stop --name verify']
  lock: rig
run:
  command: node .agents/aw/verify/rig/probe.mjs
  timeout_seconds: 300
  safety: [Never reflash the rig.]
```

```yaml
# ✗ Wrong — a prompt with no environment, no teardown, and nothing the report can read
run: { instructions: "go check that it works" }
# ✓ Right — the lifecycle is declared; the middle is free; the output follows the contract
```

`custom-verify.mjs --validate <name>` prints `WITNESS: ok` or `WITNESS: invalid — <first problem>`; a manifest with a `setup` and no `teardown`, an unknown key, or a `run.command` naming a missing script is invalid.

## Lifecycle

`--up`, the script or the dispatch, `--down`, in that order; `--run <name>` does all three for a `command` witness.

1. **Preconditions** run first.
   One that exits non-zero stops the run as `RUN: blocked — <the step's why>`; nothing else starts, and no teardown runs.
2. **Lock** (`environment.lock`): one run holds it per machine.
   A held lock is `blocked` after `lock_wait_seconds`.
   `--run` holds it by its process, so a lock whose process died is taken over.
   The split flow (`--up`, a dispatch, `--down`) holds it by a one-hour lease, and only the run that took it (same `--out`) can release it.
   One waiter at a time removes a stale lock, and it judges the lock stale again before it does, so six waiters on one expired lock give it to exactly one.
3. **Setup**, then **ready** polled until it exits 0 or `timeout_seconds` passes.
4. The witness runs within `run.timeout_seconds`, in its own process group.
   Over budget kills the whole group and is `inconclusive`, never a pass.
   A script that exits non-zero is `inconclusive` whatever it wrote.
5. **Teardown** runs on every exit: success, failure, timeout, a failed setup, SIGINT or SIGTERM of `--run`.
   Every step runs even when one fails, and `--down` needs only a manifest that parses.
   A failed step makes `--run` `inconclusive` (`teardown failed: <step>`), because the environment is not known to be clean.

```text
✗ teardown only on success → a failed run leaves the instance running and the next run finds it half-owned
✓ down runs in a finally; it is safe when nothing was started
```

An `agent` witness runs `--up`, dispatches the sub-agent with the brief, runs `--down` whatever the sub-agent returned, then `--check-output`.
The brief is `run.instructions` (or the skill), then `run.safety`, the criteria file (`<out>/criteria.json`), the output folder, and the [output contract](#output-contract) verbatim.

## Output contract

The only fixed part; the report renders every witness from it.
The witness writes both files into its output folder, `AW_VERIFY_OUT`, which the caller passes as `--out` (`.agent/{branch}/verify/<name>/` by convention).
`--up` and `--run` first tear down an earlier run that never reached `--down` (its teardown runs and its lock is released), then clear what that run left there.

`probes.jsonl`: one row per criterion routed to the witness, exactly one.

```json
{"id":"AC-1","result":"pass","window_start":"2026-01-02T03:04:05Z","window_end":"2026-01-02T03:04:41Z","evidence":[".agent/feat-x/verify/reaper/measure.json"],"measured":{"live_lufs":-14.2,"render_lufs":-14.2}}
```

| Field | Rule |
| --- | --- |
| `id` | A criterion of this witness |
| `result` | `pass`, `fail`, or `skipped` (with a `reason`) |
| `window_start`, `window_end` | UTC ISO-8601 (`…Z`); the span telemetry-verify may read |
| `evidence` | Existing, non-empty files written during this run; at least one for `pass` and `fail`. Images and recordings reach the report as screenshots and recordings |
| other keys | Free (`measured`, `notes`); never read by a gate |

`findings.jsonl` (optional; absent means none): the [`findings.md`](./findings.md) record, with `id` as `<PREFIX>-<n>`.

`--check-output <name>` (also run by `--run`) refuses a row with no evidence file, a missing row, a second row, a window that is not UTC ISO, or a finding with an unknown `kind`, `severity`, or `status`, and prints `OUTPUT: pass|fail|inconclusive — AC-1 pass · …`.
A broken or missing report is `inconclusive`.
An open `high` or `critical` in-scope finding, or a `fail` row, is `fail`.
A run whose rows are all `skipped` is `inconclusive`.
Passes beside skipped rows are `partial` (exit 1).
`--merge-into <run dir>` puts the rows into the run's `probes.jsonl` (with `witness: <name>`) and `findings.jsonl`, replacing this witness's earlier rows (a re-run after a fix) and refusing a finding id another witness holds.

```text
✗ pass written because the script exited 0                  # no probe row, no evidence: inconclusive
✓ pass with evidence: [".agent/x/verify/rig/scope.csv"]     # the measurement the verdict rests on
```

## Run card

Step 3 of the aw-verify run card, for criteria whose proof is `custom <name>`:

1. `node "$CV" --resolve --intent .agent/{branch}/intent.md --base origin/main`: one `WITNESS:` line per witness, `SUGGEST:` lines, and `CUSTOM: <name>(<ids>)`.
   A `missing` witness stops the run `blocked`.
   With `--json`, it prints one JSON object (`witnesses`, `suggest`, `custom`) and no `CUSTOM:` line.
   `CV="${CLAUDE_SKILL_DIR}/scripts/custom-verify.mjs"`.
2. `--validate <name>` for each; an invalid manifest is `blocked`, never a pass.
3. A `command` witness: `--run <name> --intent … --out .agent/{branch}/verify/<name> --merge-into .agent/{branch}/verify --head <sha>`.
   An `agent` witness: `--up`, dispatch, `--down`, `--check-output … --merge-into …`.
4. Record `window_start` / `window_end` from its rows in `probes.jsonl` (the merge does it); telemetry reads them in step 4 like any other window.
5. Grade by `OUTPUT:`: `pass` writes `✅`, `fail` writes `❌` with its findings, `partial` writes `✅` only for the `pass` ids and `⏭️ not verified on target (skipped: <reason>)` for the rest, `inconclusive` writes `⏭️ not verified on target (<problem>)`, and `blocked` the same with the reason.
   Never write `✅` for an id the witness did not report `pass`.

A criterion of a witness whose `applies.paths` do not cover the diff is still proven: the criterion decides, the paths only suggest (or, with `applies.required`, demand a criterion when they do cover the diff).

## Built-in drivers and aliases

`ui` is the browser worker, `telemetry` is `telemetry-verify`; both are witnesses in the same shape, and the witness named `ui` can only use the `ui` driver, `telemetry` the `telemetry` driver.
Their settings live where every witness's do: `verify/ui/verify.yml` holds `driver: ui`, and `verify/telemetry/verify.yml` holds `driver: telemetry`, each with its keys under `config:` (the keys of [`ui.schema.json`](../ui.schema.json) and [`telemetry.schema.json`](../telemetry.schema.json); other docs name a key without the `config:` prefix).
Templates: [`templates/aw/verify/ui/verify.yml`](../templates/aw/verify/ui/verify.yml), [`templates/aw/verify/telemetry/verify.yml`](../templates/aw/verify/telemetry/verify.yml); `/aw-verify setup` writes them.
`environments.yml` stays one shared file, never a witness: a witness's `env:` names one of its entries, and `deployment-verify` reads it too.

**Legacy files.** A repo written before this format has `.agents/aw/ui.yml` and `.agents/aw/telemetry.yml`.
They stay valid: with no `verify/<name>`, every reader takes the whole legacy file as that witness's `config` (`WITNESS: ui — … · alias ui.yml`), and a `verify/` file wins when both exist.
`node "$CV" --migrate ui` and `--migrate telemetry` move one into the directory format (`--dry-run` first): the keys become `config:`, comments stay, and it refuses unless the new file reads back as the old one did.

| Reader | Resolves the ui settings as |
| --- | --- |
| `verify-env.mjs`, atelier's `merge-gate.mjs` (`surface`), `ui-verify`, `aw-tester` | `verify/ui/verify.yml` `config`, else legacy `ui.yml` |
| atelier's `preflight.mjs`, `telemetry-verify` | `verify/telemetry/verify.yml` `config`, else legacy `telemetry.yml` |

The personal overlay (`~/.agents/aw/config.yml` → `repos.<slug>.ui` or `.telemetry`) merges over either source, as [`config.md § Resolve`](./config.md#resolve-the-config-every-skill-before-any-other-step) says.
A `config` key the built-in's schema does not know is refused (`--validate ui`); a legacy file is never validated by this script, so what read fine before reads fine now.

## Rules

- **The criterion is the contract.** A witness proves the sealed criterion as written; a vague one is a `criterion-quality` finding, never a rewrite.
- **Never touch what the repo did not allow.** `run.safety` lists the rules; a `command` script owns them, an `agent` brief carries them.
- **No secret in `verify.yml`.** Credentials come from the environment, named by `environments.yml`.
- **No repo value in a skill.** Commands, ports, and instance names live in the witness folder.
