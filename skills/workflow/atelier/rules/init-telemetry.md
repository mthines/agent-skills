---
title: 'Init: configure and verify run telemetry with consent'
impact: HIGH
tags: [atelier, init, onboarding, telemetry]
---

# Init: run telemetry

Load this file at step 2 of [`init`](./init.md).
This is Atelier's own stage, wait-time, and outcome telemetry, not the application's `.agents/aw/verify/telemetry/verify.yml`.
Report the source name and scope, never headers or tokens.
Collect every credential through secure input, or ask the person to enter it locally; never ask for a token in chat or print a command that carries one.

## Configure

Use `telemetry.mjs diagnose` and [Export precedence](./telemetry.md#export) to find the active source.

1. `ATELIER_TELEMETRY=off` or a selected `AMP_PLUGIN_DISABLED` → report disabled by choice, keep it, and skip configuration and smoke.
2. A selected export endpoint → reuse it without copying credentials or asking for the token again; go to [Verify](#verify).
3. No endpoint → ask once whether to enable Atelier run telemetry with Dash0, saying what is exported.
   Declined → report declined, leave exporter configuration untouched, and remember the choice ([`init.md` step 3](./init.md)).
   Accepted → configure it through the host's owner below, then rerun diagnose.
   `telemetry-env.mjs --check` printing `present` proves only that a file exists; an empty template still needs configuration on an explicit `init`.

### Amp

1. On a persistent local executor, invoke `dash0-agent-plugin:dash0-configure` when available, defaulting to its user scope, `~/.amp/dash0-agent-plugin.local.md`.
   It owns the endpoint, dataset, team name, privacy options, file permissions, and existing keys.
   Explain a project override before changing the user file: the project file replaces it entirely.
   Never create a project override or a repo `.env` that duplicates working personal credentials.
   Skill unavailable → name it as the missing capability and offer to connect the Dash0 plugin; never invent a second credential format.
2. In an Amp orb, use Amp's managed personal variables and secrets, not a home file.
   Read `manage_amp` help first; set `AMP_PLUGIN_OPTION_OTLP_URL`, `AMP_PLUGIN_OPTION_DATASET`, and `AMP_PLUGIN_OPTION_TEAM_NAME` as personal variables and `AMP_PLUGIN_OPTION_AUTH_TOKEN` as a secret.
   Omit the secret's value so the secure dialog collects it.
   Ask before applying the non-secret settings, never change workspace scope without explicit approval, and reload configuration before rerunning diagnose.

### Other harnesses

1. Reuse a configured host exporter ([Export precedence](./telemetry.md#export)).
2. Local Claude Code without one → user-level `env` in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`): `ATELIER_OTLP_ENDPOINT` and `ATELIER_OTLP_HEADERS`.
   Have the person enter the values locally, keep all other settings, restrict the file to its owner, and verify in a fresh Claude session.
   Never claim a shell export persists across sessions.
3. Offer the repo-local [export helper](./telemetry.md#first-run) only when the person asks for worktree-only credentials, and say it configures no other checkout.
4. Keep the endpoint and its headers in one layer, and rerun diagnose where the new values load.

```text
✓ Existing AMP_PLUGIN export → keep its credential source; ask permission for one synthetic export.
✗ Existing AMP_PLUGIN export → ask for the token again and write it into .agents/aw/.env.
✗ TELEMETRY_ENV: present <path> → declare telemetry verified without an export.
```

## Verify

1. Automatic first-use initialization skips smoke: report `configured, smoke not run` and offer an explicit `/atelier init`.
2. Explicit `init` with an endpoint selected → ask permission to send one synthetic run marked `atelier.smoke=true`.
   Declined → report `configured, smoke not run`.
3. On consent, run `node "$A/telemetry.mjs" smoke` once and read its JSON: report export verified only when both `exported` and `outcome_exported` are `true`.
   No JSON, or either field false → unverified: report the error, keep the configuration, and offer a focused repair, never a blind credential rotation.
4. HTTP acceptance is export verified, not storage; with a read-capable telemetry connection, query the returned `trace_id` and report storage separately.
5. A telemetry failure never hides the other initialization results.

```text
✓ smoke JSON: exported=true, outcome_exported=false → export incomplete; outcome failed.
✗ smoke exits 0 without JSON → telemetry verified.
```
