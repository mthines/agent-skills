# Setup Mode: the Observability Profile

A first-time (or repo-onboarding) interview that records durable, per-repo
facts so `guide`/`implement`/`audit` never have to re-derive the telemetry
stack or the monorepo package map. Idempotent — re-running `setup` updates
the existing profile rather than creating a duplicate.

## Storage

Write the profile as one committed file beside the repo's other agent
config, filled from
[`templates/observability-profile.template.md`](../templates/observability-profile.template.md):

```text
<repo>/.agents/aw/observability-profile.md
```

It is project config, not a private agent note: the user reviews and
commits it with the rest of `.agents/aw/`.

A repo set up before this path existed may hold the profile at the legacy
`<repo>/memory/observability-profile/INDEX.md`. On re-run, read it from
there, write the result to `.agents/aw/observability-profile.md`, and tell
the user the legacy directory can be deleted. Never write both.

```text
✗ Skill("persistent-memory", "write", "observability-profile", "--tier project-shared")   # lands in memory/, a second home
✓ write .agents/aw/observability-profile.md from the template, then show the diff for review
```

## Interview (single batched message)

Ask these in **one** message so the user answers once:

1. **Telemetry stack** — what emits traces/metrics/logs today? (Dash0 SDK,
   raw OpenTelemetry SDK, Sentry, Datadog, none yet). Can be different per
   package in a monorepo — ask "one stack for everything, or does it vary
   by package?" first.
2. **RUM/analytics stack** — PostHog, Segment, Mixpanel, Amplitude, Dash0
   SDK Web, OTel browser, none yet. Same "one or varies by package?" framing.
3. **Monorepo package map** — is this a monorepo? If yes, list each
   package/app with: path glob, `kind` (`web` / `mobile` / `api` / `worker`
   / `infra` / `shared-lib` — see [`scope-detection.md`](./scope-detection.md)),
   and which stack (from Q1/Q2) applies. If not a monorepo, this is a single
   row covering the whole repo.
4. **Existing repo-level skills to defer to** — does this repo (or an
   installed skill set) already have a specialized instrumentation skill
   for a given package (e.g. a generated OTel wrapper skill, a
   framework-specific analytics skill)? Record the skill name per package
   so `guide`/`implement` delegate there instead of the built-in rule files.
5. **Regression-detection surface** — is there an existing Dash0 dashboard
   or set of check rules this project relies on for catching regressions?
   Record names/links if so; if not, note that `regression-signals.md`'s
   "propose via Dash0 chat" path is the current state and should stay
   flagged until one exists.
6. **Telemetry schema** — does the project define its signals in an
   OpenTelemetry Weaver registry (a directory with a `manifest.yaml`), and if
   so: where does it live, which upstream semconv version does it depend on,
   which Weaver version is pinned, and does CI already run
   `weaver registry check` or `weaver registry live-check`? Record `none` when
   there is no registry — that is a real answer and it is what makes
   [`weaver-schema.md`](./weaver-schema.md) Step 1 take its advisory branch
   instead of searching the tree on every run. Do not propose adopting Weaver
   during the interview; record the state and move on.
7. **Interaction capture** — for each `web` package: is there a global
   click listener or vendor autocapture (see
   [`autocapture.md`](./autocapture.md) Step 1)? Record the mechanism, the
   attribute it reads for context (for example `data-testid`), the layouts or
   route groups it is mounted in, the opt-out for customer data, and the
   test-id catalog if there is one. Record `none` when there is no
   autocapture; do not propose adding one during the interview.
Confirm the answers back to the user verbatim before writing.
**Do not guess any of these** — a wrong package map silently misroutes
every future `guide`/`implement`/`audit` call.

## Writing the profile

Fill [`templates/observability-profile.template.md`](../templates/observability-profile.template.md)
from the confirmed answers **for Q1–Q7**, show the user the filled file,
and write it to `.agents/aw/observability-profile.md` only after they
approve. The Package Map table is the load-bearing part — keep it as the
first table in the file so [`scope-detection.md`](./scope-detection.md)
Step 1 can read it without scanning the whole document.

Running the code and reading its telemetry back is configured in `.agents/aw/` by `/aw-verify setup`, not in this profile.

## Re-running setup

Re-run whenever:

- A new package/app is added to the monorepo.
- The telemetry or RUM stack changes for any package.
- A new repo-level instrumentation skill is installed that should be
  deferred to.
- A Weaver registry is adopted, moved, or retired, or its pinned Weaver or
  upstream semconv version changes.

On re-run, update the existing file in place: change only the rows and
lines the new answers change, and show that diff before writing.
