---
title: Smoke compile — turn a passing read-only criterion route into a production replay, once, at PR time
impact: HIGH
tags:
  - smoke
  - deployment-verify
  - probes
  - no-flag
  - compile-once
---

# Smoke compile

A no-flag deploy with little or no real traffic has nothing to measure, so `deployment-verify` ends `INCONCLUSIVE` or, worse, passes on too few samples.
This step closes that gap at PR time, when a model is already paying attention, so the deploy itself spends no tokens: it turns an already-passing, read-only criterion route into a plain script, committed with the PR, that `deployment-verify`'s `probe.mjs` replays as a `command` probe (`rules/probes.md` § Smoke probes) — a clean run wakes nobody, an exception does.

Run this once per `run preview` that ends `✅ verified` on a UI diff, after [step 7 — Gate](../SKILL.md#run-card), never before every criterion is proven.
Never run it on `local`: only a route replayed against the real deployed app is worth replaying against production.

## Contents

- [Step 1 — Pick the criterion](#step-1--pick-the-criterion)
- [Step 2 — The identity gate](#step-2--the-identity-gate)
- [Step 3 — Compile](#step-3--compile)
- [Step 4 — Draft the probe, never commit it unreviewed](#step-4--draft-the-probe-never-commit-it-unreviewed)
- [Skip lines](#skip-lines)

## Step 1 — Pick the criterion

From the worker's verdict ([`criterion-run.md` § 6](../../ui-verify/rules/criterion-run.md#6-verdict)), take the first `ui` criterion, in row order, with `result: pass` and `mutations: none`.
`mutations: none` is the mechanical safety check: no action on its route issued a `POST`, `PUT`, `PATCH`, or `DELETE`, so replaying it unattended in production changes nothing.

| Verdict | Do |
| --- | --- |
| A passing criterion with `mutations: none` | Continue to [Step 2](#step-2--the-identity-gate) |
| Every passing criterion mutates | Do not compile. Log `smoke: not compiled (every passing ui criterion performs a mutation)` |

Never pick a criterion whose start needs seeded fixture state a production account does not have.

## Step 2 — The identity gate

Compiling costs nothing unused, but replaying in production needs a signed-in session the repo opted into.
Read `.agents/aw/environments.yml` → `environments.production.auth.identities` for an entry whose `strategy` is `storage-state` and which carries a `scope` (the test org or account this identity is confined to — `deployment-verify`'s `rules/config.md` § storage-state identity for a probe).
None found → compile nothing; log `smoke: not compiled (no environments.production.auth.identities.<role> with strategy: storage-state and scope — see deployment-verify's rules/config.md)`.
A page with no login wall at all (`auth.strategy: none`) needs no identity: continue, and leave `AW_PROBE_STORAGE_STATE` unset in the draft ([Step 4](#step-4--draft-the-probe-never-commit-it-unreviewed)).

## Step 3 — Compile

Translate the criterion's `route` into [`templates/scripts/smoke.spec.mjs.template`](../templates/scripts/smoke.spec.mjs.template), never re-deriving locators from the criterion's prose: the route is what actually resolved against the live preview.

| Verdict | Template |
| --- | --- |
| The row's `[ui:<route>]` | `START`, with every `{placeholder}` resolved to the concrete, production-safe value the preview run used, baked in as a literal |
| Each `route` action (`click`, `fill`) | One `STEPS` entry with the locator's `role` and `name` verbatim |
| Each outcome whose evidence is a `locator:` line | One `STEPS` entry, `action: "expect-visible"` |
| An outcome judged by `text:`, `capture:`, or `network:` only | Dropped: the template asserts visibility only |

Never invent a step the route does not have: the script is exactly what already ran clean.
Write the filled file to `.agents/aw/scripts/smoke/<ac-id>.spec.mjs`, tracked and committed with the PR like any other source file: it holds no secret, only environment variable names ([`templates/scripts/smoke.spec.mjs.template`](../templates/scripts/smoke.spec.mjs.template)'s own header documents every one).
Show the filled `STEPS` and `START` before writing, the same way `rules/auth.md` shows a login script's `CUSTOMIZE` block — a locator mismatch here is the most common failure, and this is the one chance a human reads it before it runs unattended in production.

## Step 4 — Draft the probe, never commit it unreviewed

Print a `.agents/aw/probes.yml` entry for review, the same way `tick.mjs --draft-probes` does for any other probe (`deployment-verify`'s `rules/config.md` § `setup` step 7) — never write or commit `probes.yml` yourself:

```yaml
probes:
  smoke:
    covers: [<the contract's root_spans this criterion exercises — ask if the PR has no contract yet>]
    identity: smoke                                 # environments.yml → auth.identities.smoke, strategy: storage-state
    requests:
      - name: <ac-id>
        route: <the criterion's [ui:<route>], as a route a span reports>
        smoke: true
        command: { run: "node .agents/aw/scripts/smoke/<ac-id>.spec.mjs" }
```

A new `probes.yml` starts with `# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/testing/deployment-verify/probes.schema.json`; the schema lists every probe key.

`rounds: 1` is enough — a smoke probe proves the path once per deploy, not a traffic volume (`rules/probes.md` § Smoke probes).
A reviewer commits it (and the `environments.yml` identity, if not already there) once satisfied; until then the script sits unused in the repo, same as a drafted bearer probe no one has wired up yet.

## Skip lines

Report this step's outcome exactly once, in the PR's verify report, never silently — Steps 1–4 above are a model-run procedure, not a script:

| Condition | Report line |
| --- | --- |
| Compiled, probe drafted | `smoke: compiled <ac-id> → .agents/aw/scripts/smoke/<ac-id>.spec.mjs; probes.yml draft printed for review` |
| Gated out (Step 1 or 2) | the exact `smoke: not compiled (…)` line from that step |
| Not a UI diff, or `run local` | `smoke: not applicable (no preview run on this diff)` |

None of these caps the verdict ([`rules/report.md` § Verdict](./report.md#verdict)): a repo that never opts in stays exactly as verified as before, and `atelier`'s Deliver step falls back to the service-wide before/after comparison it always had (`deployment-verify`'s `rules/probes.md`), saying plainly that is all it checked.
