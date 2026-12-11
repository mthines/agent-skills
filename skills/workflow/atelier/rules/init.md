---
title: 'Init command: personal prerequisites, run telemetry, and the builder'
impact: HIGH
tags: [atelier, init, onboarding, telemetry]
---

# `init`

Run the [first-run gate](#first-run-gate) before routing every invocation; run the steps after it for a sole `init` or when the gate asks for them.
`init` readies the person's access, opt-in run telemetry, and personal builder; repo configuration belongs to [`setup`](./setup.md).
It runs no Build, preflight, outcome sweep, state record, commit, PR, merge, or LoreKit bus write.

```text
✗ /atelier init → the builder builds a feature named "init".
✓ /atelier init a new API client → a normal Build request, not personal initialization.
```

## First-run gate

Resolve `A` as [Step 0](./step0.md) item 1 says, then run `node "$A/atelier.mjs" init --check`.
The record means onboarding decisions were reviewed, not that credentials still work or telemetry was verified.

1. Sole `init` → run the full procedure below even with a record; keep working exporters and explicit opt-outs.
   Without a human, report `Needs you: run /atelier init interactively` in `ATELIER INIT`, change nothing, and end initialization.
2. In Amp, read `ATELIER_INIT_STATE` at **personal** scope with `manage_amp` before deciding, even when the script reports `done`; an injected variable may be stale or come from project scope.
   Issue that read in the same response as the shell calls of [Step 0](./step0.md#amp-two-parallel-batches).
   `INIT: unknown personal-amp-settings` means the shell has no value and cannot see the personal setting: it is neither `missing` nor a record, and only the `manage_amp` value decides.
   Use that saved value as the record, not the shell value, and accept only `v1:configured`, `v1:disabled`, `v1:declined`, or `v1:deferred`.
   Personal lookup unavailable → report the persistence check unavailable and continue normal checks with no onboarding questions and no save.
   Never use workspace or project settings as the personal record.
3. A valid personal record → continue the original invocation with no onboarding questions, configuration writes, or smoke export.
   For a saved `configured`, run `telemetry.mjs diagnose`; a missing exporter gets one repair hint, `/atelier init`, without restarting onboarding or asking for credentials.
4. Still missing or invalid, with a human present → announce first-use personal initialization, run the procedure below, then resume the original request, setup, or review exactly once.
   Existing export settings or an explicit telemetry opt-out already answer the telemetry question: reuse them and skip smoke.
   An existing repo `.env`, even a commented template, is not a personal completion record.
5. Still missing or invalid, without a human → report `Personal init pending: run /atelier init interactively`, write no record, and continue the original invocation's normal access checks.
   A sole `init` instead ends with `ATELIER INIT` and that next action.

A record never bypasses the live GitHub, companion, and repo preflight checks of an ordinary run.
A declined or deferred telemetry choice is not a `Degraded:` item and never triggers another automatic setup question.

```text
✓ New Amp orb, empty home, personal ATELIER_INIT_STATE=v1:declined → continue without telemetry questions.
✗ New Amp orb, empty home → ask for a token again despite the personal record.
✓ Shell says initialized, personal setting absent → initialize; a project variable cannot mark personal setup complete.
✓ Amp, INIT: unknown, manage_amp returns v1:configured → a valid record; run diagnose and continue.
✗ Amp, INIT: unknown → onboard without reading the personal setting; the shell never saw it.
✓ No personal record, existing working exporter → adopt configured; no token prompt or automatic smoke.
✗ .agents/aw/.env exists → assume the person completed personal initialization.
✓ Missing record under --unattended → report init pending and continue; no inferred consent.
```

## 1. Check prerequisites

Run these without displaying environment variables, tokens, or credential files:

```bash
node --version
node "$A/paths.mjs" --check
node "$A/telemetry.mjs" diagnose
```

1. Missing Node or a `MISSING` companion → name it and the searched locations under `Needs you:`; ask before installing anything, and continue the other checks.
2. Probe GitHub as [Step 0](./step0.md) item 2 says against the current repo; outside a GitHub checkout, use `gh api user --jq .login`.
   Missing `gh` → offer to install it; an authentication failure → ask the person to run `gh auth login`, then retry the same probe once.
3. With LoreKit tools available, make one read-only list or search call and report reachable, unavailable, or not connected; it never blocks initialization.

```text
✓ gh api repos/owner/repo fails → GitHub: needs repository access; continue the telemetry checks.
✗ gh api user succeeds → claim access to owner/repo without probing it.
```

## 2. Run telemetry

Configure and verify Atelier's run telemetry as [`init-telemetry.md`](./init-telemetry.md) says.

## Choose the builder

Skip it, recording no builder and saying why under `Builder:`, when init runs from `/atelier setup`'s first-run gate (setup's preset question decides) or the repo pins `adapters.build`.
Otherwise ask once which builder Atelier uses for this person where a repo pins none ([`build.md`](./build.md#who-builds)).
Recommend `aw` when `node "$A/paths.mjs" --check` resolves it, else `session`; accept `aw`, `session`, `skill:<name>`, or `command:<cmd>` ([`build.md`](./build.md) describes each).
Name the trade-off in one line: a skill builder brings its own plan, checks, and review; `session` builds in this conversation; a command is the person's own flow.
Skipped, unattended, or no answer → record no builder, so the default applies.

```text
✗ write the builder into .agents/aw/atelier.yml   # the repo file is the team's; the builder is personal
✓ the person picks session → init --complete … --builder session
✗ /atelier setup, no record → init asks the builder, then setup asks the preset: aw comes up twice
```

## 3. Remember decisions

Record `configured` when diagnose selects an endpoint, `disabled` for an explicit opt-out, `declined` for a no, or `deferred` when the person postpones or setup fails without an endpoint.
A refused or failed smoke keeps `configured`; an interrupted or unattended interaction records nothing.

Run `node "$A/atelier.mjs" init --complete --telemetry <choice> [--builder <builder>]`.

1. Local Claude: it writes `v1:<choice>` to the owner-only `~/.config/atelier/init-state` and the builder to `~/.config/atelier/profile.yml`, with no credentials.
2. Amp: it prints `INIT: persist-personal ATELIER_INIT_STATE=v1:<choice>` (and `ATELIER_BUILDER=<builder>`) and writes no file.
   Read `manage_amp` environment-variable help, ask once to remember the choice, set each printed value at **personal** scope, reload configuration, and confirm with a personal-scope get.
   This covers local Amp and fresh orbs; never claim an orb-local file persists.
3. A refused or failed save → report not remembered and the next action; the `persist-personal` line alone is not completion.
4. `INIT: alias atelier='…'` → show it under the report in a `sh copy Copy Alias` block; never write a shell profile. `INIT: alias none — …` → its reason is the `Alias:` row.

Emit this block on every initialization exit, with one concrete next action per unresolved prerequisite:

```text
ATELIER INIT
- Companions: [resolved | missing: <names and fix>]
- GitHub: [repo access verified | account verified, no target repo | needs: <fix>]
- Memory: [reachable | unavailable (optional) | not connected (optional)]
- Telemetry: [export verified (<source>); storage <verified|not checked> | configured, smoke not run | disabled by choice | declined | needs: <fix>]
- Builder: [<builder> (personal) | default: <builder> | pinned by this repo: <builder>]
- Scope: [existing source | personal executor | personal Amp settings | this worktree | unchanged]
- Changed: [non-secret setting names and paths only, or none]
- Remembered: [personal file | personal Amp settings | no: <why>]
- Alias: [optional, below | none: <reason from INIT: alias none>]
- Needs you: [remaining fixes, or nothing for personal setup; run /atelier setup in each target repo]
```
