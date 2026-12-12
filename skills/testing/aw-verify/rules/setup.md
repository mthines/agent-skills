---
title: Setup — detect the repo, write `.agents/aw/` once, validate every dependency
impact: HIGH
tags:
  - setup
  - config
  - auth
  - idempotent
---

# Setup

`/aw-verify setup` makes the whole suite (`aw-verify`, `ui-verify`, `telemetry-verify`, `aw-tester`, `aw`) runnable in this repo.
It detects what it can, asks once for the rest, and writes the files in [`config.md`](./config.md).
It is safe to re-run: a re-run validates what exists and asks only about what broke or is missing.
`run` calls it inline when `.agents/aw/environments.yml` is absent.

## Phase A — Detect (no questions)

### A1 — Repo and existing config

Resolve the slug and load every config layer per [`config.md § Resolve`](./config.md#resolve-the-config-every-skill-before-any-other-step).
A value any layer already sets is validated, not asked again.

### A2 — Local stack (skipped when `environments.local.stack.driver` is set)

First row that matches; record the evidence:

| Evidence in the checkout | Driver | Prefill |
| --- | --- | --- |
| `CLAUDE.md`, `AGENTS.md`, README, or a repo skill names a dev-environment CLI that starts named components | `cli` | `stack.cli` from `<tool> --help` per [`stack/cli.md`](./stack/cli.md); `component_map` from the docs |
| `compose.yaml` / `docker-compose.y*ml` at the root with a service publishing a port | `compose` | `url` from the first published web port |
| `package.json` with a `dev` or `start` script | `command` | `run: <pm> run dev` (pm from the lockfile); port from `--port`/`-p`, else the framework default (Vite `5173`, Next.js `3000`, Astro `4321`) |
| `Procfile` / `Procfile.dev` | `command` | One entry per process line |
| `Makefile` with `run`, `dev`, or `serve` | `command` | `run: make <target>`; ask for the port |
| `manage.py` | `command` | `run: python manage.py runserver 8000` |
| `go.mod` with a `main` under `cmd/` | `command` | `run: go run ./cmd/<name>`; ask for the port |
| Nothing | `none` | Ask for `url` |

A monorepo with several matches → list them for Phase B.

### A3 — Auth, per environment

Detect login signals (`next-auth` / `auth.js` imports, `/api/auth` routes, OAuth config, Clerk), test backdoors (dev-only cookies, `E2E_AUTH_TOKEN`), and host deployment protection (`vercel.json`, a `VERCEL_AUTOMATION_BYPASS_SECRET` in CI config).
Apply [`auth.md § Reuse before you scaffold`](./auth.md#reuse-before-you-scaffold) before proposing any new script.

### A4 — Fixtures

`db:seed`, `db:reset`, `seed:*`, `test:setup` scripts → `fixtures.seed` / `fixtures.cleanup`.

### A5 — Preview URL

Read recent PRs' deployments and bot comments (`gh api repos/{owner}/{repo}/deployments`, the PR comments) to see how previews are published:

| Found | Write `environments.preview.url` |
| --- | --- |
| GitHub deployments or a Vercel / Netlify / Cloudflare / Render bot comment | `{ from: pr-deployment }` |
| A `github-actions[bot]` comment carrying a stable per-PR alias | add `comment: { authors: [github-actions], host_pattern: '<regex>' }` |
| A deterministic alias in CI config | add `template: '<https://…{pr}…>'` (`{pr}`, `{branch}`, `{sha}`) |
| No previews | omit `environments.preview` |

### A6 — UI surface

Propose the ui witness's `surface` (`config.surface` in `verify/ui/verify.yml`) only when `ui-verify`'s `is-ui-diff.mjs` defaults would be wrong:
plain `.ts`/`.js` are UI in a frontend-only repo; only some monorepo packages are UI; components live in a non-default directory.
In a monorepo whose packages are proven differently (a web app on the preview, a service on the local stack, docs by checks), propose a `verify:` block ([`config.md § verify`](./config.md#verify--path-scoped-environments)); one environment for everything needs none.

A monorepo where only some packages are UI writes `surface.include` **and `mode: replace`**.
Without `mode: replace` the defaults still apply next to `include`, and a backend package whose path has a default UI segment (`components/`, `app/`, `pages/`) reads as UI, so the merge gate asks for a browser spec the change cannot have.
After writing the surface, check it on a changed backend path:

```bash
node "$UI_VERIFY_DIR/scripts/is-ui-diff.mjs" --files "<a backend .ts path>" --surface-json '<the surface as JSON>'   # must end with UI_DIFF: no
```

```yaml
# ✗ a monorepo surface that still counts components/<backend>/src/x.ts as UI
surface: { include: ['components/ui/**'] }
# ✓ only the listed paths are UI
surface: { mode: replace, include: ['components/ui/**'] }
```

### A7 — Telemetry

| Evidence | Backend |
| --- | --- |
| A connected MCP server exposes `listDatasets` and the repo depends on OpenTelemetry (`@opentelemetry/`, `go.opentelemetry.io/otel`, `opentelemetry-`) or `@dash0/sdk-web` | `dash0-mcp` — ask for each environment's dataset; pick the server whose `listDatasets` contains it |
| Otherwise | `logs` |

The dataset may already be in the stack tool's config; when `notes.md` names that file and its keys, read **those keys only** — such files hold tokens. Read `.mcp.json` keys and URLs only, never headers.
For web events, record `web.service_name` from the web SDK init call.

### A8 — Feature flags

Read `CLAUDE.md`, `AGENTS.md`, the stack tool's docs, and the flag module's README for where a flag is set per service (a stack config file, a gitignored service config, an env file).
A service whose flag file is denied to the agent (an `.env*`) needs another route; look for a process-env override in the stack tool before writing `manual`.
Prefill `environments.local.flags` from [`config.md § flags`](./config.md#flags); a hosted environment gets `flags: manual`.
Run the repo's `verify` command on a flag that is already set; a command that cannot show the value is written without `verify`.

### A8b — Default-branch pipeline

Write nothing here: `release.yml` → `pipeline:` belongs to `/deployment-verify setup` (its `rules/config.md`, § `setup`), which owns `release.yml` and is its only writer.
When `.agents/aw/release.yml` is absent or has no `pipeline:` block, add `run /deployment-verify setup to write release.yml, including pipeline:` to the Phase E summary; `atelier`'s Deliver stage reads that block, and `/atelier setup` runs both setups in order.

### A9 — Dependencies

| Value | Probe | Fallback |
| --- | --- | --- |
| `ui-verify`, `telemetry-verify`, `attach-media`, `ux` | in the available skills | Note what degrades |
| gh auth | `gh auth status` exits 0 | `blocked — run gh auth login` |
| Driver tool | `stack.cli.check` / `docker compose version` / the `run` binary on `PATH` | `blocked (<install hint>)` |

## Phase B — Ask (one batched `AskUserQuestion`)

Ask only what Phase A did not settle; pre-fill the detected value as the first option.

1. **Local stack** — driver, commands, URL (only when A2 was ambiguous or empty). Also the flag mechanism per service when A8 found none or several.
2. **Login per environment** — strategy from [`auth.md`](./auth.md); the sign-in URL with the org param (`auth.login_url`); for the preview, whether it sits behind deployment protection.
3. **Test user** — email and role (the smoke spec and `E2E_EMAIL` default).
   Then ask once: "Any other role to verify as (member, viewer)?"
   Each answer becomes an `auth.identities.<role>` entry with its own `storage_state` and `credentials.item` ([`auth.md § Several identities`](./auth.md#several-identities)).
4. **Telemetry** — dataset per environment for a `dash0-mcp` candidate, or `logs`.
5. **Repo facts** — "Anything a new developer must know to run and test this repo (login, seed data, tenant, test commands, commit format)?" → `notes.md`. Skip when it exists.
6. **Credential source** (personal; skip when `~/.agents/aw/config.yml` has `credentials.provider`) — where the fixture test user's login comes from: `bitwarden`, `1password`, or `env` (`E2E_EMAIL` / `E2E_PASSWORD`). For a manager, also ask the item name, shared in `auth.credentials.item`. Never ask for the password itself.
7. **Your policies** — foreign stack (`teardown` / `ask` / `abort`), cleanup (`leave` / `teardown`), push (`own-prs` / `always` / `never`), and PR comment (`always` / `own-prs` / `never`; default `always`). Skip when `~/.agents/aw/config.yml` has them.

`manual` login → warn: `Authed criteria will be skipped (auth.strategy: manual). Add a test-mode login and re-run /aw-verify setup to enable them.`

## Phase C — Probe the login

Per `storage-state` environment and per identity, when the login hook is installed, ask it as [`auth.md § The login hook`](./auth.md#the-login-hook-autonomous-sign-in) says; otherwise print the command from [`auth.md`](./auth.md#the-agent-reads-a-session-it-does-not-type-the-login) and wait for the user to run it; then check the state file is new and `authed_check` is visible. A failure shows the script's `final page:` / `page errors:` lines and returns to Phase B. Offer the scheduled refresh once a login works. A preview with no resolvable PR → `unconfirmed (no preview yet)`.

## Phase D — Write

1. Render the committed files from [`templates/aw/`](../templates/aw/) with only keys that differ from the template defaults: `.agents/aw/environments.yml` (with `flags` and its scripts under `.agents/aw/scripts/flags/` when A8 found a mechanism), `.agents/aw/verify/ui/verify.yml`, `.agents/aw/verify/telemetry/verify.yml` (the settings go under `config:`; a repo that still has `ui.yml` or `telemetry.yml` is moved with `custom-verify.mjs --migrate`, never rewritten by hand), and `notes.md`.
   `environments.yml` starts with the template's first line, `# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/testing/aw-verify/environments.schema.json`, and writes every command on one line (no `|` or `>` block strings).
   The two witness files start with their template's first line, `# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/testing/aw-verify/verify.schema.json`.
2. Copy the chosen login script from [`templates/scripts/`](../templates/scripts/) to `.agents/aw/scripts/auth/`.
3. Personal values (a dataset only you export to, the MCP server key, the credential provider, policies) → `~/.agents/aw/config.yml` under `repos.<slug>` and `policies`; merge, never drop another repo's block. A new file starts with [`templates/aw/config.yml`](../templates/aw/config.yml)'s first line, `# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/testing/aw-verify/config.schema.json`; an existing file without it gets it added.
4. Gitignore the state directory: `grep -qx '.auth/' .gitignore || echo '.auth/' >> .gitignore` (or the reused convention's directory).
   When a `storage-state` environment's login runs from env credentials, also gitignore `.agents/aw/.env.test-user`, tell the user to put `TESTING_USERNAME` and `TESTING_PASSWORD` in it; never write the env file yourself ([`auth.md § Provide the credentials`](./auth.md#provide-the-credentials-once-per-repo)).
5. First run: show every file before writing. Re-run: show a unified diff and write only after the user confirms; an empty diff → `No changes — .agents/aw is up to date.`
6. Never overwrite an existing state file without asking.
7. Do not commit; print the paths for the user to review and commit.

## Phase E — Smoke and validate

Write `.agent/{branch}/verify/target.local.yml` per [`browser-verification.md § Step 1`](./browser-verification.md#step-1--write-the-criteria-and-target-files) and `.agent/{branch}/verify/ui.md` with one criterion, then dispatch `aw-tester`:

```markdown
- AC-1 [ui:/] Signed in as the test user, the home page loads with no error page and no "Sign in" prompt — proof: ui
```

`green` → `ok`; `red` → show diagnostics and return to Phase B; `inconclusive` is expected for `manual`.
The smoke needs the local app up: start it per [`local-stack.md`](./local-stack.md) first, or skip with `smoke: skipped (stack not running)`.

Then print one line per dependency — `ok`, `degraded (<what falls back>)`, or `blocked (<fix>)`; setup succeeds when nothing is `blocked`:

```text
verify setup — acme/shop
  local      ok  command: web (pnpm dev → http://localhost:5173) · login storage-state ✓ · smoke green
  preview    ok  pr-deployment · login storage-state + bypass header · unconfirmed (no preview yet)
  telemetry  ok  dash0-mcp · local alice-local (personal) · preview default
  ui         ok  surface: apps/web/**
  deps       ok  ui-verify, telemetry-verify, attach-media, gh
  wrote .agents/aw/{environments,ui,telemetry}.yml, notes.md, scripts/auth/login-headful.mjs — review and commit
  wrote ~/.agents/aw/config.yml (repos.acme/shop)
```

## Common mistakes

- Printing `.mcp.json` or a tool config to check it. **Fix:** read the named keys only; both hold tokens.
- Writing a personal dataset into a committed file. **Fix:** `~/.agents/aw/config.yml` → `repos.<slug>`.
- Picking a telemetry server because it is connected. **Fix:** its `listDatasets` must contain the dataset.
- Writing repo facts into a rule file. **Fix:** `notes.md`; `rules/` stays repo-agnostic.
