---
title: Setup command — ready a repo for atelier runs
impact: MEDIUM
tags: [atelier, setup, preflight]
---

# `setup`

`/atelier setup` readies a repo for atelier runs: it reads preflight, hands each gap to the skill that owns the fix, and shows what changed.
For personal GitHub access and Atelier run telemetry, use [`/atelier init`](./init-command.md); keep application telemetry and repo configuration here.
It writes one config itself, `.agents/aw/atelier.yml`, records no stage, and starts no trace.
The setup skills it calls ask the user questions, so it runs interactively only: under `--unattended`, print `Needs you: run /atelier setup interactively` and stop.
`preflight.mjs --setup` prints the plan from this table, in this order (`deployment-verify`'s setup reads the `telemetry.yml` that `aw-verify`'s writes):

| Gap | `--setup` prints |
| --- | --- |
| `sign-in`, `telemetry` | `SETUP: Skill("aw-verify", "setup") — fixes <gaps>` (one call for both) |
| `flag-provider`, or `release.yml` without `pipeline:` | `SETUP: Skill("deployment-verify", "setup") — fixes <what is missing>` (one call for both) |
| no `.agents/aw/observability-profile.md` (nor the legacy `memory/observability-profile/INDEX.md`) | `SETUP: Skill("measurable", "setup") — fixes observability-profile (…)`; with `telemetry.yml` → `backend: logs` or `none`, `DECIDED: observability-profile — …` instead (no OpenTelemetry to profile) |
| no `.agents/aw/tracker.yml` | `SETUP: Skill("ticket", "setup") — fixes tracker (…)` |
| `ci-on-draft` | `MANUAL: ci-on-draft — <the workflows that skip drafts> — <the fix>` |
| `flag-provider` with `release.yml` → `providers: []` | `DECIDED: flag-provider — …`: an answer, not missing setup; never delegated, never under `Needs you:` |
| `merge.yml` → `protection: "<why>"` | `DECIDED: merge-protection — <why> …`: the repo's answer on a merge queue and required checks (a user-owned repo cannot have a queue; a required-checks rule can block the release job's own push); never a gap, never delegated, and never a reason to propose one |
| the default branch requires no review | `DECIDED: merge — …`: atelier merges by itself once the gate passes; read from branch protection and rulesets, never delegated |
| the default branch requires an approving review | `MANUAL: merge — …`: atelier holds the merge for a person; add an auto-approval check to `stages.merge.approval.wait_for` in `.agents/aw/atelier.yml` to let it wait for one |

```text
✗ release.yml declares providers: [] → Skill("deployment-verify", "setup") on every /atelier setup   # it cannot invent a provider
✓ release.yml declares providers: [] → DECIDED: flag-provider — …                                     # printed, not re-asked
```

1. Resolve script paths and probe GitHub as [Step 0](./step0.md) items 1–2, with `A="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts"`.
   Then run `node "$A/atelier.mjs" config --setup` and print its output: it writes `.agents/aw/atelier.yml` when the repo has none (carrying over `.agents/aw/merge.yml` and `preflight.yml`), or appends only the top-level blocks the file lacks; it never removes or rewrites a key, and prints a `SETUP_SUGGEST:` line instead of writing into a block the user owns.
   On a repo with no `atelier.yml` it writes nothing and prints `SETUP_ASK: preset aw|none — propose <p>`: ask the user once, recommending the proposal.
   `aw` pins `build: aw` and `verify: aw-verify` for the whole team (the opinionated start in `atelier.aw.example.yml`); `none` pins no adapter, so each person's builder applies ([`profiles.md`](./profiles.md)) and the verifier defaults.
   Re-run `config.mjs --setup --preset <answer>`; under `--unattended`, use the proposal.
   A team that proves with its own command sets `adapters.verify: command:<cmd>` itself afterwards (`atelier.session.example.yml`).
   Exit 2 → print its `CONFIG:` line under `Needs you:` and continue; never edit the file to make it pass.
   `ACCESS_PATH` is `mcp` or `none` → keep `MANUAL: github — run gh auth login for <owner/repo>; the scripts' --pr, --fetch, and --upsert modes need gh` for the end, and continue: setup itself needs no GitHub.
2. Before: run `node "$A/preflight.mjs" --setup --json > setup-before.json`, then `node "$A/preflight.mjs" --setup`, and print its table and lines.
3. Run each `SETUP:` line's call, one at a time, in the printed order, at the top level of this session.
   The called skill owns its questions, its files, and its validation; never write `.agents/aw/*` or the observability profile yourself, and never answer its questions for the user.
   A call that stops or that the user declines → note it for `Ran:` and run the next one.
4. Print every `MANUAL:` line, with the GitHub one from step 1, for `Needs you:`; never edit `.github/workflows/` here.
5. After: run `node "$A/preflight.mjs" --compare setup-before.json` and print its table, adding its `MANUAL: pipeline` line, when printed, to `Needs you:`; when the `telemetry` row is `ok`, call the tool it names once, as Step 0 item 4 does.
6. Commit nothing: pass on the paths the setup skills printed for the user to review and commit.

```text
✗ telemetry gap → write .agents/aw/telemetry.yml with backend: dash0-mcp      # re-implements aw-verify setup and skips its smoke probe
✓ telemetry gap → Skill("aw-verify", "setup") → its Phase E smoke validates what it wrote
```

Emit this block on every exit of `setup`, in place of the run's terminal contract:

```text
ATELIER SETUP
- Before: [the PREFLIGHT line from step 2]
- After: [the PREFLIGHT line from step 5] · [its SETUP: <n> fixed, <m> remaining line]
- Ran: [each Skill call: done | stopped: <reason> | declined, or "nothing to delegate"]
- Files to review and commit: [.agents/aw/atelier.yml when config.mjs --setup wrote or updated it, and the paths the setup skills printed, or "none"]
- Needs you: [the MANUAL: lines and each remaining gap with its fix, or "nothing"]
```
