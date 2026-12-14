---
title: Depth routing — three tiers from what the change reaches
impact: HIGH
tags:
  - pr-reviewer
  - routing
  - cost
---

# Depth routing

The tier decides how hard a run looks; the run mode decides what it looks at.
[`route-depth.mjs`](../scripts/route-depth.mjs) executes the routing: `routeDepth()` returns the tier with its reasons, and `budgetFor()` turns the tier into the finders, their scope, the topology, and the tool-call budget.
`prepare-review.mjs` runs both and writes `context.routing` and `context.budget`.
Read the tier from `context.routing.tier`, the reasons from `context.routing.why[]`, and the work from `context.budget`; never re-derive them.

The routing measures what the change reaches, not its size: a twelve-line signature change with fourteen callers routes `deep`, and a four-hundred-line generated-client refresh that reaches nothing does not.

## The three tiers

First match wins.

1. **`quick` override.** At least 80% of the push's hunks sit within ±5 lines of a review thread, and the push's blast radius is `none`: the push answers the review.
2. **`deep`** when any trigger fires: a first run (`D1`), `--full` (`D2`), the refresh counters (`D4` churn since the last deep pass, `D5` three incremental runs, `D6` no deep pass on record), a high-stakes path (`D7`), propagation (`D8`), a `medium` or `high` blast radius (`D9`), a major dependency bump (`D10`), a hot changed signature (`D11`), more than 100 delta lines (`D12`), or a new file (`D13`).
3. **`standard`** when the delta has a risky shape, a `low` blast radius, a used dependency bump, a same-symbol overlap with another PR, or 11–100 delta lines.
4. **`quick`** otherwise.

Three rules adjust the table, all inside `routeDepth()`:

- **Size exclusion.** A delta made only of `docs-only`, `test-only`, or generated files with blast radius `none` skips `D12`, `D13`, and the 11–100 line band.
- **Size scaling.** A first run of at most 400 lines that fires no risk trigger skips `D1`, `D6`, `D12`, and `D13`, and reviews the whole PR at `standard` (31–400 lines) or `quick` (30 or fewer). The report shows mode `full` with `RUN.scaled: true`.
- **Delta scaling.** A re-review of a PR over 400 lines whose only triggers are `D12` or `D13`, on a push of at most 400 lines, reviews the delta at `standard` with `routing.deltaScaled: true`.

On a re-run, every band rule reads the blast radius of this push, not the whole PR (`deltaScopedBlast()` in `prepare-review.mjs`).

## What each tier runs

| Tier | Finders | Topology |
| --- | --- | --- |
| `deep` | every finder over the whole PR; consumer-impact over every changed export; dependency over every delta | `hybrid` on a whole-PR mode |
| `standard` | correctness, quality, and intent; consumer-impact and standards on the delta; dependency over this push's deltas | `hybrid` on a whole-PR mode |
| `quick` | correctness, quality, and intent on the delta with enclosing-function context; gates; thread reconciliation | `in-context`, lean, no impact image |

`hybrid` means the caller runs the blind finders as one worker before dispatching the reviewer, which derives and compares intent after verification ([`pr-review` § Step 2](../../../skills/quality/pr-review/SKILL.md#step-2-dispatch-the-agent)).

## Capability cap

When `DEPTH_CAPABILITY` is `diff-only` ([`workspace.md`](./workspace.md)), `routeDepth()` caps `deep` at `standard` and sets `capApplied`.
A `deep` label on a run whose consumer trace and type check cannot run would describe a review that did not happen; the report names the cap.

## Zero delta

A push with no authored change short-circuits to the gates, thread reconciliation, and the report.
It lowers cost; it never predicts a clean pass, so the report says the delta was empty.

## Announce the decision

State the tier with its inputs in the terminal, from `context.routing.why[]`:

```text
Tier: deep — blast_radius=high (retryRequest: 14 consumer files across 3 packages, signature change)
```
