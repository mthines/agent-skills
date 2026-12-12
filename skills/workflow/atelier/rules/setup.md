---
title: Setup command — ready a repo for atelier runs
impact: MEDIUM
tags: [atelier, setup, preflight]
---

# `setup`

Load this file for `/atelier setup`.
It writes `.agents/aw/atelier.yml`, hands each preflight gap to the skill that owns its fix, and shows what changed; it records no stage and starts no trace.
Personal access and run telemetry belong to [`init`](./init.md).
The setup skills ask the user questions: under `--unattended`, print `Needs you: run /atelier setup interactively` and stop.

## Steps

1. Resolve `A`, run the first-run gate, and probe GitHub, as [Step 0](./step0.md) items 1–2 say.
   `ACCESS_PATH` is `mcp` or `none` → keep `MANUAL: github — run gh auth login for <owner/repo>; the scripts' --pr, --fetch, and --upsert modes need gh` for the end, and continue.
2. Run `node "$A/atelier.mjs" config --setup` and print its output.

   | It prints | Do |
   | --- | --- |
   | `SETUP_ASK: preset aw\|none — propose <p> …` and/or `SETUP_ASK: flags yes\|no — …` (no `atelier.yml` yet, or one without `stages.merge.flags`; nothing written) | ask the user every question printed, in one message, recommending `<p>`, then rerun with what the last `SETUP_ASK:` line names (`--preset <answer> --flags <answer>`) |
   | `+ <key>` lines and `SETUP: wrote\|updated\|unchanged — .agents/aw/atelier.yml` | the file is written or extended; it never removes or rewrites a key, and carries over `merge.yml` and `preflight.yml`; on an existing file the answers add `adapters` and `stages.merge.flags` only |
   | `SETUP_SUGGEST: <path> = <value>` | not written, because the block is the user's: show it under `Needs you:` |
   | exit 2 with a `CONFIG:` line | print it under `Needs you:` and continue; never edit the file to make it pass |

   `--flags no` writes `stages.merge.flags: false`: atelier then never mentions flags ([`flag-policy.md` § No flags](./flag-policy.md#no-flags)).
   `--preset aw` pins the team's builder and verifier (`atelier.aw.example.yml`); `--preset none` pins no adapter, so each person's builder ([`build.md`](./build.md#who-builds)) and the default verifier apply.
   A team that proves with its own command sets `adapters.verify: command:<cmd>` afterwards (`atelier.session.example.yml`); the annotated example of every key sits beside these files.
3. Run `node "$A/preflight.mjs" --setup --json > setup-before.json`, then `node "$A/preflight.mjs" --setup`, and print its table and lines.
4. Run each `SETUP: Skill(…)` line, one at a time, in the printed order, at the top level of this session.
   The called skill owns its questions, files, and validation: never write `.agents/aw/*` or the observability profile yourself, and never answer its questions for the user.
   A call that stops or that the user declines → note it for `Ran:` and run the next one.
5. Collect every `MANUAL:` line for `Needs you:`; never edit `.github/workflows/` here.
6. Run `node "$A/preflight.mjs" --compare setup-before.json` and print its table; add its `MANUAL: pipeline` line, when printed, to `Needs you:`.
   When the `telemetry` row is `ok`, call the tool it names once, as Step 0 item 4 does.
7. When the lorekit tools are connected and no policy named `fast-lane one-offs` exists in the repo's scope, create it as [`promote.md` § Grooming policy](./promote.md#grooming-policy) says; skip silently otherwise.
8. Commit nothing: list the paths to review and commit.

## What `preflight.mjs --setup` prints

| Gap | Line |
| --- | --- |
| `sign-in`, `telemetry` | `SETUP: Skill("<verifier>", "setup") — fixes <gaps>`, one call for both |
| `flag-provider`, or `release.yml` without `pipeline:` | `SETUP: Skill("deployment-verify", "setup") — fixes <what is missing>`, one call for both |
| no `.agents/aw/observability-profile.md` | `SETUP: Skill("measurable", "setup") — …`; with `verify/telemetry/verify.yml` `backend: logs` or `none`, `DECIDED: observability-profile — …` instead |
| no `.agents/aw/tracker.yml` | `SETUP: Skill("ticket", "setup") — fixes tracker (…)` |
| `ci-on-draft` | `MANUAL: ci-on-draft — <workflows that skip drafts> — <fix>` |
| `release.yml` `providers: []` | `DECIDED: flag-provider — …` |
| `merge.yml` `protection: "<why>"` | `DECIDED: merge-protection — <why> …` |
| the default branch requires no review | `DECIDED: merge — …`: atelier merges by itself once the gate passes |
| the default branch requires an approving review | `MANUAL: merge — …`: add an auto-approval check to `stages.merge.approval.wait_for` to let atelier wait for one |

A `DECIDED:` line is the repo's answer: print it, never delegate it, never list it under `Needs you:`, and never propose to change it.

```text
✗ release.yml declares providers: [] → Skill("deployment-verify", "setup") again   # it cannot invent a provider
✓ release.yml declares providers: [] → DECIDED: flag-provider — …
✗ telemetry gap → write .agents/aw/verify/telemetry/verify.yml yourself                         # skips the setup skill's own validation
✓ telemetry gap → run the printed SETUP: Skill(…) line
```

## Report

Emit this block on every exit, in place of the run's terminal contract:

```text
ATELIER SETUP
- Before: [the PREFLIGHT line from step 3]
- After: [the PREFLIGHT line from step 6] · [its SETUP: <n> fixed, <m> remaining line]
- Ran: [each Skill call: done | stopped: <reason> | declined, or "nothing to delegate"]
- Files to review and commit: [.agents/aw/atelier.yml when config --setup wrote it, and the paths the setup skills printed, or "none"]
- Needs you: [the MANUAL: lines and each remaining gap with its fix, or "nothing"]
```
