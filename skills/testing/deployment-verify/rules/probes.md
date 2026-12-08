---
title: Probes — the same tagged requests before and after a no-flag deploy, or against the previous release in one window, judged per route
impact: HIGH
tags: [deployment-verify, probes, synthetic, baseline, control-arm, auth, no-flag, cli, package]
---

# Probes

A no-flag run compares before with after ([`loop.md`](./loop.md#no-flag--before-and-after)).
On real traffic the two sides are different requests: another route mix, cold instances, the deploy pipeline's own test burst.
A probe sends the same request set on both sides, after a warm-up, and [`decide.mjs`](../scripts/decide.mjs) judges each route against its own before side.
When the previous release can still be run beside the new one (a published CLI or package), prefer a [control arm](#control-arm--the-previous-release-in-the-same-window): both releases in one window, so drift in the backend cannot read as a regression.
[`scripts/probe.mjs`](../scripts/probe.mjs) runs it; [`scripts/tick.mjs`](../scripts/tick.mjs) calls it. This file is their specification.

**Why:** a pooled before/after verdict moves when the route mix moves, not only when the code does: a fast route in the before window and a slow one in the after window read as a latency regression.

## When probes run

Every row must hold; otherwise the run measures real traffic exactly as before.

| Condition | Source |
| --- | --- |
| The contract has no `flag`, or its provider is `rollout: boolean` or `rollout: pr` | the PR's contract, `release.yml` |
| `.agents/aw/probes.yml` exists and is valid | committed in the repo |
| A probe's `covers` names one of the contract's `root_spans` | `probes.yml` |

A `rollout: percent` run never probes: its control cohort already shares the window.
A `rollout: pr` run probes like a no-flag run: the feature PR's deploy, then its flip ([`config.md` § Flag providers](./config.md#flag-providers)).

## After a boolean flip

A `rollout: boolean` flag has no live control cohort, so the probes run once, after the flip and its window, as functional checks.
When the window shows no flag-on request, they run anyway and the window is measured again through them: the probe requests carry the cohort attribute, so a flag that is really on turns live from them alone.
Their results count only once the flag is live: a flip that never shows in telemetry, even after the probes, ends `INCONCLUSIVE`, flag off, whatever the probes found.

| Probes after the flip | Real traffic | Verdict |
| --- | --- | --- |
| A route has an error | any | `ROLLBACK`: the flag goes off |
| Pass, and `tag.span_filter` finds tagged spans | too thin (`HOLD`) | `PASS — verified by probes after the flip` |
| Pass, and `tag.span_filter` finds no tagged span | too thin (`HOLD`) | `INCONCLUSIVE`, flag off: nothing shows the probes reached the flag-on code |
| Pass, with no `tag.span_filter` | too thin | unchanged `HOLD`: unconfirmed probes never upgrade it |
| Pass | enough | real traffic decides, as without probes |

The probe requests carry the flag-on cohort's attribute like any request, so a later window extended by a `HOLD` counts them.

```yaml
# ✗ Wrong — no span filter: the probes can pass against an endpoint that never reached the flag-on code
defaults: { identity: probe, tag: { header: { X-Deployment-Verify: probe } } }
# ✓ Right — the tagged spans prove the probes were served
defaults: { identity: probe, tag: { header: { X-Deployment-Verify: probe }, span_filter: { deployment.verify: probe } } }
```

## `probes.yml`

Committed beside `release.yml`. It holds request shapes only: base URLs and identities come from `environments.yml`, and no value in it is a secret.
Schema: [`probes.schema.json`](../probes.schema.json) — every key, its type and its default. A full example: [`probes.example.yml`](../probes.example.yml). The committed file starts with `# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/testing/deployment-verify/probes.schema.json`.

```yaml
version: 1
defaults:
  identity: probe                        # environments.<env>.auth.identities.probe
  tag:
    header: { X-Deployment-Verify: probe }                  # sent on every request
    span_filter: { deployment.environment.name: test }      # finds the probe's own spans, to confirm which version answered
  warmup: { requests: 3, discard: true }  # passes sent and thrown away first
  budget: { max_rpm: 60 }                 # requests are paced under this
  rounds: 20                              # measured passes: per-route n = rounds × requests on that route
  history: issue                          # optional: keep results per version (below)
  mcp_path: /functions/v1/mcp             # optional: appended to the URL when the environment has no mcp_url
probes:
  reads:
    covers: [lorekit.memories, lorekit.mcp]
    fixtures:
      setup: node scripts/probe-fixtures.mjs   # idempotent; prints a JSON object, e.g. {"key": "probe-1"}
    requests:
      - name: list
        http: { method: GET, path: /functions/v1/memories?scope=project::probe }
        route: /memories
        expect: { status: 200, json: $.items }
      - name: read
        mcp: { tool: memory.read, args: { scope: project::probe, key: "{fixture.key}" } }
        route: /mcp
        expect: { isError: false }
```

| Field | Rule |
| --- | --- |
| request kind | Exactly one of `http` (`method`, `path`, `headers`, `body`), `mcp` (`tool`, `args`: a JSON-RPC `tools/call` POST), `command` (`run`: exit 0 is ok) |
| `route` | Required. The `http.route` its span reports; routes are compared one by one, never pooled |
| `expect` | `http`: `status` (default 2xx) and `json` (a `$.a.b` path that must exist). `mcp`: `isError` (default `false`). A miss is an error sample, and so is a refused, reset or timed-out request (`defaults.timeout_ms`, default 15000) |
| `{fixture.<k>}` | Filled from the `fixtures.setup` command's JSON stdout. Setup is idempotent and has no teardown, so every version reads the same data |
| `rounds` | Size it so each route's n is at least `thresholds.min_test_requests`; a smaller window ends `INCONCLUSIVE`, never `PASS` |
| `<route>@baseline` | A route ending in `@baseline` is the [control arm](#control-arm--the-previous-release-in-the-same-window) of `<route>` |

Validate with `node ${CLAUDE_SKILL_DIR}/scripts/probe.mjs --check [--env <env>]`: it names each problem by its path (`probes.reads.requests[1].route: required`).
Draft one for review with `node ${CLAUDE_SKILL_DIR}/scripts/tick.mjs --draft-probes --pr <n>`: one probe covering the contract's root spans, one request per `api:` criterion. A human reviews and commits it; the draft is never written for them.

## Auth — a bearer identity

A probe sends as one `environments.yml` identity with `strategy: bearer`, an `auth.identities.<role>` entry in the shape the `aw-verify` skill's `rules/auth.md` defines:

```yaml
environments:
  production:
    url: https://api.example.com
    auth:
      identities:
        probe:
          strategy: bearer
          token: { env: EXAMPLE_PROBE_TOKEN }       # or { command: <mints one>, ttl_seconds: 3000 }
          header: Authorization                      # default; sent as `Bearer <token>`
          check: { http: { path: /me } }             # the preflight request
```

1. **Least privilege.** A read-only token, scoped to probe data and a probe account, never a person's or an admin's.
2. **Preflight before every window.** The `check` request runs first. A 401 or 403 mints a fresh token once (`command` only), then stops the run `STOPPED — probe auth failed`.
3. **An auth failure is never a sample.** A 401 or 403 anywhere in a window stops the run; it never counts as an error and never reaches `decide.mjs`.
4. **The token never leaves memory.** It is never in `probes.yml`, the report, the state, or a log line. A minted token is cached in a `0600` file in the OS temp directory, outside the repo, until `ttl_seconds`.

```yaml
# ✗ Wrong — a value in a tracked file, and an expired token read as a 100 % error rate → ROLLBACK
headers: { Authorization: "Bearer lk_ro_9f2c…" }
# ✓ Right — the name of an env var; a 401 ends STOPPED and nothing is rolled back
token: { env: EXAMPLE_PROBE_TOKEN }
```

## Smoke probes

A no-flag deploy with little or no real traffic has nothing to pool or compare, so an ordinary probe window ends `INCONCLUSIVE` (too few requests) long before it ever regresses. A smoke probe closes that gap with a single recorded replay of the path `aw-verify` already proved against the preview, so the deploy still gets tagged, judged traffic on the changed route.

**Compiled once, at PR time.** `aw-verify` picks the `[smoke]`-tagged spec (`ui-verify`'s `rules/spec-format.md` § Smoke path), compiles its already-passing route into a plain Playwright script, and commits it with the PR (`aw-verify`'s `rules/smoke-compile.md`). This file never writes or generates that script; it only replays it.

```yaml
probes:
  smoke:
    covers: [dashboards.open]                       # the contract's root_spans this spec exercises
    identity: smoke                                 # environments.yml → auth.identities.smoke (below)
    requests:
      - name: open-dashboard
        route: /dashboards/{dashboardId}
        smoke: true
        command: { run: "node .agents/aw/scripts/smoke/open-dashboard.spec.mjs" }
```

| Field | Rule |
| --- | --- |
| `smoke: true` | Marks this `command` request's exit code with the contract below, instead of the plain "exit 0 is ok" rule every other `command` probe uses. At most one per probe block |
| `identity` | Optional, overrides `defaults.identity` for this probe's requests only — a smoke probe needs a browser session, so it rarely shares a bearer probe's identity |
| `rounds` | `1` is normal: a smoke probe proves the path once per deploy, not a traffic volume. Override `defaults.rounds` per probe when one probe needs more than another |

**The exit-code contract.** `probe.mjs` reads a `smoke: true` command's exit code and its last stderr line; the compiled script (`aw-verify`'s `templates/scripts/smoke.spec.mjs.template`) writes both:

| Exit | Meaning | Counted as |
| --- | --- | --- |
| `0` | Every step passed | a clean sample — `smoke.ok` |
| `2` | A locator did not match (the UI drifted since the script was compiled) | `smoke.stale` — never an error, never a rollback |
| `3` | The stored session is signed out | an auth failure, same as an HTTP 401/403: the whole run stops, nothing is sampled |
| anything else | A real failure in the replayed path | `smoke.ok === false` (not stale), its message in `smoke.detail` |

## Identity — a browser session

A smoke probe's identity reuses `aw-verify`'s own browser sign-in (`rules/auth.md`) instead of a bearer token, under `strategy: storage-state` in `environments.yml` — the same fields that skill's `storage-state` and `sso-click-through` strategies already write, read here by `probe.mjs` instead of `aw-tester`:

```yaml
environments:
  production:
    url: https://example.com
    auth:
      identities:
        smoke:
          strategy: storage-state
          storage_state: .auth/production-smoke.json     # gitignored; a stored session, refreshed on a schedule
          authed_check: '{role: "button", name: "Account menu"}'
          refresh:
            when: always
            command: AUTH_STORAGE_STATE=.auth/production-smoke.json node .agents/aw/scripts/auth/refresh-smoke.mjs
          scope: { org: smoke-test, account: smoke@example.com }   # required — the test org/account this identity is confined to
```

1. **`scope` is required**, not optional: it is the one field that proves this identity is a dedicated test account, confined to a test org or scope, never a real customer's session. `probe.mjs --check` refuses a `storage-state` identity with no `scope`.
2. **Least privilege**, as for a bearer identity: a read-only test account, never an admin or a real person's.
3. **No secret in the file**, same rule as `bearer`: `storage_state` names a path, never a session value; `refresh.command` mints or refreshes it the way `aw-verify`'s login scripts already do, and the file it writes is gitignored like any other `storage_state`.
4. **Stop on session invalid, same as stop on 401.** A signed-out replay (exit `3`, [above](#smoke-probes)) is never a sample; the run stops the same way a bearer probe's 401 does, named by its own cause instead of a generic auth failure: `STOPPED — smoke session signed out (<identity.role>)`.
5. **The compiled script owns the browser**, not `probe.mjs`: `probe.mjs` only resolves `storage_state` to an absolute path and passes it, `authed_check`, and `refresh.command` to the command as environment variables (`AW_PROBE_STORAGE_STATE`, `AW_PROBE_AUTHED_CHECK`, `AW_PROBE_REFRESH_COMMAND`) — never as a header, never read by `probe.mjs` itself.
6. **Only the first `tag.header` entry reaches a command**, as `AW_PROBE_TAG_HEADER_NAME`/`AW_PROBE_TAG_HEADER_VALUE`: an http/mcp request can carry every entry under `defaults.tag.header` as real headers, but a command has no header to set several on, so `tag.header` should name exactly one pair when a probe block has a `smoke: true` request.

```yaml
# ✗ Wrong — no scope: nothing proves this is a dedicated test account
smoke: { strategy: storage-state, storage_state: .auth/prod.json }
# ✓ Right — scope names the test org this identity is confined to
smoke: { strategy: storage-state, storage_state: .auth/prod.json, scope: { org: smoke-test } }
```

## The before side

Take the first that exists:

1. **Live.** A run that starts before the new version serves probes the old version during the `deploy` phase, once. After the ingest wait it checks the deploy again: the new version live by then may have answered the probe, so the window is discarded. Report: `probe: before live at <time>`.
2. **History.** With `history: issue`, an after-probe that passed, or the first one recorded with no before side, is recorded as one comment on the repo's `deployment-verify baselines` issue, keyed by environment and version. A run that starts after the deploy uses the latest record on another version in the same environment. Report: `probe: before history <version>`.
3. **Neither.** The after-probe is recorded and the run ends `INCONCLUSIVE — no before-side probe … baseline recorded for <version>`. The next deploy has a before side.

Never end `PASS` with no before side: an after window alone proves nothing changed for the better or the worse — except a `smoke: true` route, which has no before side by design and is judged on its own clean replay instead ([§ A smoke route needs no volume](#a-smoke-route-needs-no-volume)).
Never record a regressed window: the next deploy would be judged against it, and a fix that is still slow would pass.

## Control arm — the previous release in the same window

Every round sends each request to the previous release and to the new one, and `decide.mjs` judges `<route>` against `<route>@baseline` from the same window.
When the after window holds both arms of a route, the controller uses them and needs no before side (no live before probe, no `history`).
A route with no control arm is still judged against its before side; with neither, the run ends `INCONCLUSIVE` naming the route, so pair every route or none.
A control arm is always a `command` request: every `http` and `mcp` request goes to the one `base.url` with the shared tag, so an `http` route ending in `@baseline` would probe the new release against itself.
**Why:** [`../references/design.md` § A control arm for releases that run side by side](../references/design.md#a-control-arm-for-releases-that-run-side-by-side).

```text
✗ Wrong — the old release probed in one window, the new one in the next; the backend slows between them → ROLLBACK on an unchanged release
✗ Wrong — an http request routed `api.list@baseline`; it hits the same base.url as the test arm → PASS on a real regression
✓ Right — both releases in every round, each a command running its own binary; the slow backend shows on both arms → PASS
```

1. **Order each round baseline, test, test, baseline.** A slow spell or a cold instance mid-window then lands on both arms equally; a fixed order gives one arm every first-after-idle request.
2. **Warm up both arms.** `warmup` passes cover every request of both arms and are discarded; keep `budget.max_rpm` high enough that the service never goes idle between requests.
3. **Tag the control arm differently.** The version check counts tagged spans from an old version as a deploy still rolling out (`stale`), so the control arm must not match `tag.span_filter`: send it as `deployment.environment.name: test-baseline` when the filter is `test`.
4. **Run each release the same way.** Install both once outside the measured window and call the binaries directly; resolving them per request (`npx -y pkg@x`) adds registry lookups to every sample.
5. **Give start-up its own route.** When the release's own start-up time matters, add a no-network request (`--version`) as a route with both arms.

`decide.mjs` compares means: when an arm's `avg_ms` and `p50` disagree, name the outlier in the report before trusting the verdict.

## Published packages — a CLI or library with no server

A release that ships through a registry (npm, PyPI, a Homebrew tap) and whose runs emit telemetry is verified with a `command` probe and a control arm, not opted out with `deployment-verify:none`:

```yaml
probes:
  cli:
    covers: [lorekit.cli.search, lorekit.cli.show]
    fixtures:
      setup: .agents/aw/scripts/probe/cli-version.sh   # installs the latest release and the one before; prints {bin, baseline_bin}
    requests:   # per route: baseline, test, test, baseline
      - { name: show-baseline, route: lorekit.cli.show@baseline, command: { run: ".agents/aw/scripts/probe/cli-call.sh {fixture.baseline_bin} test-baseline '.remote.found == true' show global::probe-key" } }
      - { name: show-test,     route: lorekit.cli.show,          command: { run: ".agents/aw/scripts/probe/cli-call.sh {fixture.bin} test '.remote.found == true' show global::probe-key" } }
      # … show-test, show-baseline again, then the same four for search
```

- **Exit 0 is not success.** A CLI that falls back to local data, or prints an empty result when the backend times out, exits 0; assert on its `--json` output (`jq -e`) so a remote failure is an error sample.
- **Detect the release by its tag.** `service.version` is the package version, so `detect: { attribute: service.version, equals: merge_sha, tag_prefix: "<the release tag prefix>" }` (`cli-v` for `cli-v1.79.1`).
- **Check the registry serves it.** A publish job can report success while the registry does not serve the version, and the fixture then resolves the old release as "latest" and passes against itself. Add a pipeline job after publish that installs the exact version (`npx -y <pkg>@<version> --version`) and fails when it cannot.
- **Keep it light.** Commands that page through a whole store are load on a shared backend, sent `rounds` × 2 times; probe one page.

## Verdict

After the deploy is live, one probe window is the after side.
**Confirm who answered.** With `tag.span_filter` and a `detect.attribute`, the controller waits the ingest delay and counts the window's tagged root spans by version. Any answered by an old version (a rolling deploy still in progress) → probe again on the next tick; still stale → `INCONCLUSIVE`, never a verdict. With no `span_filter` the report says `served by not confirmed`. For each route probed on both sides, `decide.mjs` gets `test` = after, `control.n = 0`, `baseline` = before, with the contract's thresholds; a route with a control arm gets `test` = `<route>`, `control` = `<route>@baseline`, both from the after window.
The worst route decides: ROLLBACK over HOLD over PASS, with the route named in the reason.

| Worst route | Outcome |
| --- | --- |
| PASS | `PASS — every probed route held against its own before side`, or `… against the previous release in the same window` |
| HOLD | `INCONCLUSIVE — probe window too small …`: raise `rounds` |
| ROLLBACK | `release.yml` → `rollback` `kind: platform`, else `ESCALATE — rollback needs a human` ([`rollback.md`](./rollback.md)). After a platform rollback, the same probes prove recovery against the same reference (the control arm, else the before side); a route still regressed → `ESCALATE` |

No route judged against a reference → `INCONCLUSIVE`. The report adds one row per route: the reference's `n/err/avg/p95` (`before`, `control`, or `ref` when routes mix the two), the release's (`after` or `test`), and the verdict.

```text
✗ Wrong — pooled: before 60 × /mcp at 10 ms + 20 × /memories at 900 ms; after the mix flips → x3.1 → ROLLBACK
✓ Right — per route: /mcp 10 → 10 ms PASS, /memories 900 → 950 ms PASS → PASS
```

### A smoke route needs no volume

A `smoke: true` route is judged on its own clean replay, not a request count: `decide.mjs` never holds it for `min_test_requests`, the way a thin traffic cohort is held.

| Smoke replay | Verdict | Reason |
| --- | --- | --- |
| Exit `0`, and no other route has enough real traffic to decide | `PASS` | `verified by synthetic run` — real traffic still decides whenever a route has enough of it; the synthetic run only covers a route real traffic cannot yet |
| Exit `2` (stale) | `HOLD` → `INCONCLUSIVE` | `smoke script stale — <locator> not found`, never `raise rounds` (rounds were never the problem) and never `ROLLBACK` — a drifted selector proves nothing about the deploy |
| Any other non-zero exit | `ROLLBACK` | `smoke probe failed — <message>` — a real exception in the replayed path, judged the same as a route with a real error-rate regression |

A smoke route with enough real traffic to judge on its own is judged on that traffic as usual; the smoke replay still runs (cheap, and it confirms the version tag), but a clean real-traffic verdict is never overridden by it, and real traffic's own regression is never hidden behind a passing replay.

```text
✗ Wrong — a smoke route held INCONCLUSIVE because its "n=1" is below min_test_requests: the whole reason smoke probes exist is that this traffic never arrives
✓ Right — a smoke route's single clean replay, with the version tag confirmed, is PASS on its own: "verified by synthetic run"
```

## Budget and side effects

- Pace every request under `budget.max_rpm`, and keep the total under the service's own rate limit for the probe account.
- Probe traffic is real traffic to the service: reads may bump counters, and writes leave rows. Use a dedicated probe account and scope, and prefer read-only requests.
- The verdict reads client timings; telemetry only confirms which version answered. Send the tag on every request so `span_filter` can find it.
