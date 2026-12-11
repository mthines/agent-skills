---
title: 'Init command: personal prerequisites and run telemetry'
impact: HIGH
tags: [atelier, init, onboarding, telemetry]
---

# `init`

Run the first-run gate before routing every invocation; run the remaining procedure for sole `init` or when the gate requests it.
Initialize the person's access, opt-in run telemetry, and personal builder; leave repository configuration to [`setup`](./setup-command.md).
Initialization itself runs no Build, preflight, outcome sweep, state record, commit, PR, merge, or LoreKit bus write.

## Contents

- [First-run gate](#first-run-gate).
- [Check prerequisites](#1-check-prerequisites).
- [Configure run telemetry](#2-configure-run-telemetry-with-consent).
- [Choose the builder](#choose-the-builder).
- [Verify and report](#3-verify-and-report).
- [Remember decisions](#4-remember-decisions).

```text
✓ /atelier init → personal checks, opt-in telemetry, ATELIER INIT.
✗ /atelier init → aw → build a feature named "init".
✓ /atelier init a new API client → normal Build request, not personal initialization.
```

## First-run gate

Resolve `A` to this skill's actual `scripts/` directory as [Step 0](./step0.md) item 1 specifies, then run `node "$A/atelier.mjs" init --check`.
The record means onboarding decisions were reviewed, not that credentials still work or telemetry was verified.

1. Sole `init` → run the full procedure below even with a record; preserve working exporters and explicit opt-outs.
   Without a human, report `Needs you: run /atelier init interactively` in `ATELIER INIT`, change nothing, and end initialization.
2. In Amp, read `ATELIER_INIT_STATE` at **personal** scope with `manage_amp` before deciding, even when the script reports `done`; an injected variable may be stale or come from project scope.
   Use that saved value as the record, not the shell value: accept only `v1:configured`, `v1:disabled`, `v1:declined`, or `v1:deferred`.
   Personal lookup unavailable → report the persistence check unavailable and continue normal checks without onboarding questions or a save.
   Never use workspace or project settings as the personal record.
3. A valid personal record → continue the original invocation without onboarding questions, configuration writes, or a smoke export.
   For a saved `configured` choice, run `telemetry.mjs diagnose`; a missing exporter gets one repair hint, `/atelier init`, without restarting onboarding or requesting credentials.
4. Still missing or invalid, with a human present → announce first-use personal initialization and run the procedure below, then resume the original request, setup, or review exactly once.
   Existing export settings or an explicit telemetry opt-out already answer the telemetry question; reuse them and skip smoke on automatic initialization.
   An existing repo `.env`, including a commented template, is not a personal completion record.
5. Still missing or invalid, without a human → report `Personal init pending: run /atelier init interactively`, write no record, and continue the original invocation's normal access checks.
   Sole `init` instead ends with `ATELIER INIT` and that next action.

Keep live GitHub, companion, and repo preflight checks on every ordinary run; a record never bypasses them.
A declined or deferred telemetry choice is not a `Degraded:` item and never causes another automatic setup question.

```text
✓ New Amp orb, empty home, personal ATELIER_INIT_STATE=v1:declined → continue without telemetry questions.
✗ New Amp orb, empty home → ask for a token again despite the personal record.
✓ Shell says initialized, personal setting absent → initialize; a project variable cannot mark personal setup complete.
✓ No personal record, existing working exporter → adopt configured; no token prompt or automatic smoke.
✗ .agents/aw/.env exists → assume the person completed personal initialization.
✓ Missing record under --unattended → report init pending and continue; no inferred consent.
```

## 1. Check prerequisites

Resolve `A` to this skill's actual `scripts/` directory as [Step 0](./step0.md) item 1 specifies.
Run the following probes without displaying environment variables, tokens, or raw credential files:

```bash
node --version
node "$A/paths.mjs" --check
node "$A/telemetry.mjs" diagnose
```

1. Missing Node or a `MISSING` companion → name the missing component and the resolver's searched locations under `Needs you:`; ask before installing anything, and continue checks that can run.
2. Probe GitHub with [Step 0](./step0.md) item 2 against the current repository; outside a GitHub checkout, use `gh api user --jq .login` instead.
   Missing `gh` → offer installation; authentication failure → ask the person to complete `gh auth login`, then retry the same probe once.
   An authenticated account without access to the target repo still needs access; never substitute `gh auth status` or a successful user lookup for the repo probe.
3. If LoreKit tools are available, make one read-only list/search call.
   Report reachable, unavailable, or not connected; an unavailable optional memory connection never blocks initialization and never prompts for invented credentials.

```text
✓ gh api repos/owner/repo fails → GitHub: needs repository access; continue telemetry checks.
✗ gh api user succeeds → claim access to owner/repo without probing it.
```

## 2. Configure run telemetry with consent

Use `telemetry.mjs diagnose` and [Export precedence](./telemetry.md#export) to identify the active source.
This is Atelier's own stage, wait-time, and outcome telemetry, not the application's `.agents/aw/telemetry.yml`.
Report the source name and configuration scope, never headers or tokens.
Use secure credential entry for every delegated setup below, or ask the person to enter credentials locally when no secure input tool exists; never ask for a token in chat or print a credential-bearing command.

1. `ATELIER_TELEMETRY=off` or selected `AMP_PLUGIN_DISABLED` → report disabled by choice, preserve it, and skip configuration and smoke.
2. A selected export endpoint → reuse it without copying credentials or asking for the token again; proceed to the smoke consent below.
3. No endpoint → ask once whether to enable Atelier run telemetry with Dash0, explaining what is exported.
   Declined → report declined, leave exporter configuration untouched, and remember the choice in step 4.
   Accepted → use the host's existing configuration owner below, then rerun diagnose.
   A `telemetry-env.mjs --check` result of `present` proves only a file exists; an empty template still needs configuration on an explicit `init`.

### Amp

On a persistent local executor, invoke `dash0-agent-plugin:dash0-configure` when available and default to its user-level scope, `~/.amp/dash0-agent-plugin.local.md`.
The owner handles endpoint, dataset, team name, privacy options, owner-only file permissions, and preservation of existing keys and credentials.
Inspect and explain a project override before changing the user file: the project file replaces it entirely.
Do not create a project override or a repo `.env` to duplicate working personal credentials.
If the configuration skill is unavailable, name it as the missing setup capability and offer to connect the Dash0 plugin; do not invent a second credential format.

In an Amp orb, use Amp's managed personal environment variables and secrets instead of an ephemeral home file.
Read `manage_amp` help for those topics before changing them; configure `AMP_PLUGIN_OPTION_OTLP_URL`, `AMP_PLUGIN_OPTION_DATASET`, and `AMP_PLUGIN_OPTION_TEAM_NAME` as personal variables, and `AMP_PLUGIN_OPTION_AUTH_TOKEN` as a secret.
Omit the secret value so the secure input dialog collects it; never place it in an ordinary variable or tool argument.
Ask before applying the non-secret settings, never change workspace scope without explicit approval, and reload configuration before rerunning diagnose.

### Other harnesses

Reuse a configured host exporter through [Export precedence](./telemetry.md#export).
For local Claude Code without one, default to user-level `env` settings in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json` when configured): `ATELIER_OTLP_ENDPOINT` and `ATELIER_OTLP_HEADERS`.
Ask the person to enter credential values locally, preserve all existing settings, restrict file access to the owner, and start a fresh Claude session to verify settings that this session cannot reload.
Do not claim a shell export persists across Claude sessions.
Offer the existing gitignored repo-local [export helper](./telemetry.md#first-run) only when the person requests worktree-only credentials; explain that it does not configure other checkouts.
Keep endpoint and headers in the same configuration layer, preserve existing settings, and rerun diagnose in an environment that loads the new values.

```text
✓ Existing AMP_PLUGIN export → keep its credential source; ask permission for one synthetic export.
✗ Existing AMP_PLUGIN export → ask for the token again and write it into .agents/aw/.env.
✓ AMP_PLUGIN_DISABLED → Telemetry: disabled by choice; no smoke and no configuration write.
✗ TELEMETRY_ENV: present <path> → declare telemetry verified without an export.
```

## Choose the builder

Ask once which builder Atelier uses for this person where a repo pins none ([`profiles.md`](./profiles.md)): recommend `aw` when `node "$A/paths.mjs" --check` resolves it, else `session`, and accept any `aw`, `session`, `skill:<name>`, or `command:<cmd>`.
Name the trade-off in one line: `aw` writes a brief and sealed checks and runs its own review; `session` builds in this conversation; a skill or command is the person's own flow.
Skipped, unattended, or no answer → record no builder, so the default applies.
A repo whose `.agents/aw/atelier.yml` pins `adapters.build` still builds with that; say so when the current repo pins one.

```text
✓ aw installed → "Builder: aw (recommended), session, skill:<name>, or command:<cmd>?" → user picks session → --builder session
✗ write builder: session into .agents/aw/atelier.yml   # the repo file is the team's; the builder is personal
```

## 3. Verify and report

On explicit `init` with an endpoint selected, ask permission to send one synthetic run and one outcome marked `atelier.smoke=true` to that destination.
Automatic first-use initialization skips smoke; report configured, smoke not run, and offer explicit `/atelier init` for verification.
On consent, run `node "$A/telemetry.mjs" smoke` once and inspect its JSON result: both `exported` and `outcome_exported` must be `true` to report export verified.
A zero exit without that JSON, or either field false, is unverified; report the actual error or missing evidence, preserve configuration, and offer a focused repair instead of rotating credentials blindly.
Report HTTP acceptance as export verified, not proof the backend stored the spans; if a read-capable telemetry connection exists, query the returned `trace_id` and report storage separately.
Consent declined → report configured, smoke not run.
Do not let an optional telemetry failure prevent the other initialization checks from being reported.

```text
✓ smoke JSON: exported=true, outcome_exported=false → export incomplete; outcome failed.
✗ smoke exits 0 without JSON → telemetry verified.
```

## 4. Remember decisions

After the checks and telemetry question finish, record `configured` when diagnose selects an endpoint, `disabled` for an explicit opt-out, `declined` for a no, or `deferred` when the person postpones setup or setup fails without an endpoint.
Smoke refusal or failure does not erase a configured choice or require another automatic smoke prompt.
An interrupted or unattended interaction records nothing; missing access still gets reported and checked on later runs.

Run `node "$A/atelier.mjs" init --complete --telemetry <choice> [--builder <builder>]`.
On local Claude, it writes only `v1:<choice>` to the owner-only `~/.config/atelier/init-state`, and the builder to `~/.config/atelier/profile.yml`, shared across checkouts on that machine, with no credentials.
In Amp, it prints `INIT: persist-personal ATELIER_INIT_STATE=v1:<choice>` (and `ATELIER_BUILDER=<builder>`) and writes no home file; persist each printed setting the same way.
Read `manage_amp` environment-variable help, ask once to remember the choice for future Amp runs, then set that non-secret value at **personal** scope, reload configuration, and confirm it with a personal-scope get.
This managed setting covers local Amp and fresh orbs; never claim an orb-local file persists.
A refused or failed save → report not remembered and the next action; never report completion from the script's `persist-personal` line alone.

```text
✓ User declines telemetry → save v1:declined; next checkout skips onboarding.
✗ User declines telemetry → save a bearer token in the completion record.
✓ Smoke fails after configuration → save configured; report export unverified with a repair hint.
✗ Save fails → claim later orbs will remember anyway.
```

Emit this block on every initialization exit, including partial setup, with one concrete next action per unresolved prerequisite:

```text
ATELIER INIT
- Companions: [resolved | missing: <names and fix>]
- GitHub: [repo access verified | account verified, no target repo | needs: <fix>]
- Memory: [reachable | unavailable (optional) | not connected (optional)]
- Telemetry: [export verified (<source>); storage <verified|not checked> | configured, smoke not run | disabled by choice | declined | needs: <fix>]
- Builder: [<builder> (personal) | default: <aw|session> | pinned by this repo: <builder>]
- Scope: [existing source | personal executor | personal Amp settings | this worktree | unchanged]
- Changed: [non-secret setting names and paths only, or none]
- Remembered: [personal file | personal Amp settings | no: <why>]
- Needs you: [remaining fixes, or nothing for personal setup; run /atelier setup in each target repo]
```
