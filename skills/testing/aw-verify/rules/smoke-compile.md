---
title: Smoke compile — turn the [smoke] spec's passing route into a production replay, once, at PR time
impact: HIGH
tags:
  - smoke
  - deployment-verify
  - route-cache
  - probes
  - no-flag
  - compile-once
---

# Smoke compile

A no-flag deploy with little or no real traffic has nothing to measure, so `deployment-verify` ends `INCONCLUSIVE` or, worse, passes on too few samples.
This step closes that gap at PR time, when a model is already paying attention, so the deploy itself spends no tokens: it turns the `[smoke]`-tagged spec's already-passing route into a plain script, committed with the PR, that `deployment-verify`'s `probe.mjs` replays as a `command` probe (`rules/probes.md` § Smoke probes) — a clean run wakes nobody, an exception does.

Run this once per `run preview` that ends `✅ verified` on a UI diff, after [step 7 — Gate](../SKILL.md#run-card), never before every criterion is proven.
Never run it on `local`: only a route replayed against the real deployed app is worth replaying against production.

## Contents

- [Step 1 — Pick the spec](#step-1--pick-the-spec)
- [Step 2 — The safety gate: mutations: none](#step-2--the-safety-gate-mutations-none)
- [Step 3 — The identity gate](#step-3--the-identity-gate)
- [Step 4 — Compile](#step-4--compile)
- [Step 5 — Draft the probe, never commit it unreviewed](#step-5--draft-the-probe-never-commit-it-unreviewed)
- [Skip lines](#skip-lines)

## Step 1 — Pick the spec

Take the spec whose title carries `[smoke]` (`ui-verify`'s `rules/spec-format.md` § Smoke path).
No spec is tagged → the default is `## Spec 1`'s first `[must-follow]` step; say so in the compile log (`smoke: no spec tagged [smoke] — defaulting to Spec 1`), since an untagged default has not been judged safe by the one agent with full context (`author`), only mechanically checked in [Step 2](#step-2--the-safety-gate-mutations-none).

## Step 2 — The safety gate: mutations: none

Read the picked spec's route-cache file, `.agent/{branch}/.aw-tester/routes/<spec-id>-<sha8>.md` (`autonomous-workflow`'s `rules/spec-run-contract.md` § 6.6) — present only when this run's `run preview` passed it by exploration or replay.
Its `# mutations:` line is the mechanical safety check `rules/spec-format.md`'s "read-only, or safe to repeat" rule asks for: `none` means no `WHEN` step performed a mutation (§ 6.2).

| `# mutations:` | Do |
| --- | --- |
| `none` | Continue to [Step 3](#step-3--the-identity-gate) |
| any step listed | Do not compile. Log `smoke: not compiled (<spec-id> performs a mutation at step <n> — mark a different spec [smoke], or none on this PR is safe)` |
| no route-cache file (the spec explored every time, or never ran) | Do not compile. Log `smoke: not compiled (<spec-id> has no cached route — a scoped locator or a goto detour never caches; rules/spec-run-contract.md § 6.6)` |

Never compile a spec graded `route: healed` from case 3 (§ 6.6: a mutation performed, a later step failed) — that run never reached a clean pass on this exact route; wait for a later green run.

## Step 3 — The identity gate

Compiling costs nothing unused, but replaying in production needs a signed-in session the repo opted into.
Read `.agents/aw/environments.yml` → `environments.production.auth.identities` for an entry whose `strategy` is `storage-state` and which carries a `scope` (the test org or account this identity is confined to — `deployment-verify`'s `rules/config.md` § storage-state identity for a probe).
None found → compile nothing; log `smoke: not compiled (no environments.production.auth.identities.<role> with strategy: storage-state and scope — see deployment-verify's rules/config.md)`.
A page with no login wall at all (`auth.strategy: none`) needs no identity: continue, and leave `AW_PROBE_STORAGE_STATE` unset in the draft ([Step 5](#step-5--draft-the-probe-never-commit-it-unreviewed)).

## Step 4 — Compile

Translate the route-cache grammar block into [`templates/scripts/smoke.spec.mjs.template`](../templates/scripts/smoke.spec.mjs.template), never re-deriving locators from the spec's prose — the route cache is what actually resolved against the live preview:

| Route cache | Template |
| --- | --- |
| `url:` | `START`, with every `{placeholder}` resolved to the one concrete, production-safe value the spec's own run used against the preview — baked into the script as a literal, never left for `probes.yml`'s `{fixture.<k>}` substitution to fill later: that substitution rewrites a probe's `command.run` line's own text (e.g. an argument), not a constant inside the script file it runs, and this script's identity is a fixed test-org fixture (the identity's `scope`, `rules/probes.md` § Identity — a browser session), not a value that changes per deploy |
| Each `WHEN … clicked` / `… filled "…"` | One `STEPS` entry, `action: "click"` / `"fill"`, with the locator's `role` and `name` verbatim |
| Each `THEN` whose evidence is a `locator:` line | One `STEPS` entry, `action: "expect-visible"` |
| A `THEN` judged by `text:`, `capture:`, or `network:` only | Dropped — the template asserts visibility only; a network assertion needs a second witness this script does not have, so leave that `Expected` item to the next real preview run |

Never invent a step the route cache does not have, and never add a step `rules/spec-format.md`'s safety rule would reject — the script is exactly what already ran clean, nothing more.
Write the filled file to `.agents/aw/scripts/smoke/<spec-id-slug>.spec.mjs`, tracked and committed with the PR like any other source file: it holds no secret, only environment variable names ([`templates/scripts/smoke.spec.mjs.template`](../templates/scripts/smoke.spec.mjs.template)'s own header documents every one).
Show the filled `STEPS` and `START` before writing, the same way `rules/auth.md` shows a login script's `CUSTOMIZE` block — a locator mismatch here is the most common failure, and this is the one chance a human reads it before it runs unattended in production.

## Step 5 — Draft the probe, never commit it unreviewed

Print a `.agents/aw/probes.yml` entry for review, the same way `tick.mjs --draft-probes` does for any other probe (`deployment-verify`'s `rules/config.md` § `setup` step 7) — never write or commit `probes.yml` yourself:

```yaml
probes:
  smoke:
    covers: [<the contract's root_spans this spec exercises — ask if the PR has no contract yet>]
    identity: smoke                                 # environments.yml → auth.identities.smoke, strategy: storage-state
    requests:
      - name: <spec-id-slug>
        route: <the spec's Changed target, as a route a span reports>
        smoke: true
        command: { run: "node .agents/aw/scripts/smoke/<spec-id-slug>.spec.mjs" }
```

A new `probes.yml` starts with `# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/testing/deployment-verify/probes.schema.json`; the schema lists every probe key.

`rounds: 1` is enough — a smoke probe proves the path once per deploy, not a traffic volume (`rules/probes.md` § Smoke probes).
A reviewer commits it (and the `environments.yml` identity, if not already there) once satisfied; until then the script sits unused in the repo, same as a drafted bearer probe no one has wired up yet.

## Skip lines

Report this step's outcome exactly once, in the PR's verify report, never silently — Steps 1–5 above are a model-run procedure, not a script:

| Condition | Report line |
| --- | --- |
| Compiled, probe drafted | `smoke: compiled <spec-id> → .agents/aw/scripts/smoke/<slug>.spec.mjs; probes.yml draft printed for review` |
| No `[smoke]` tag, defaulted | add `(no spec tagged [smoke] — used Spec 1's first must-follow step)` |
| Gated out (Step 2 or 3) | the exact `smoke: not compiled (…)` line from that step |
| Not a UI diff, or `run local` | `smoke: not applicable (no preview run on this diff)` |

None of these caps the verdict ([`rules/report.md` § Verdict](./report.md#verdict)): a repo that never opts in stays exactly as verified as before, and `atelier`'s Deliver step falls back to the service-wide before/after comparison it always had (`deployment-verify`'s `rules/probes.md`), saying plainly that is all it checked.
