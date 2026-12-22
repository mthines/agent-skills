---
title: Loops — four counted gate failures, the no-progress stop, and the user's --retry
impact: HIGH
tags: [atelier, loops, retry, needs-you]
---

# Loops

Load this file when a gate prints a failing line: pass that line to `atelier.mjs next`, which names the edge and decides whether the run loops back or stops for a person.
**Why:** an agent-judged loop retries forever or gives up after one try; a counted edge does neither.

## Ask the driver

On any failing gate line (the last line a gate script printed), run:

```bash
node "$A/atelier.mjs" next --head <sha> --body-file state.md --failure-line "<the gate's line, verbatim>" --pr <pr-url> --out next.md
node "$A/atelier.mjs" state --upsert --pr <pr-url> --body-file next.md && mv next.md state.md   # always, whatever it printed
```

| It prints | Exit | Do |
| --- | --- | --- |
| `NEXT: loop <edge> → <stage> (<n>/<max>) — …` | 0 | record the failing stage `failed` with the line as its reason (`hold` for `ready.ci-red`: red CI is a [snapshot](./ready.md#red-ci-is-a-snapshot)), then run `<stage>` now; after a loop to `build`, prove again only what `intent.mjs --affected --since <proven head>` lists |
| `NEEDS_YOU: decide — loop <edge> stopped: …` | 3 | record the stage `hold` with the first line as the reason (kind `needs-decision`; `ci-red` for the `ready.ci-red` edge, which [subscribes to CI](./ready.md#red-ci-is-a-snapshot)), print the four lines under `Needs you:`, and end the run |
| `NEEDS_YOU: <type> — <line>` | 3 | not a loop: record the stage `hold` with the line as its reason (the kind follows from the line), print it under `Needs you:`, and end the run |
| `HOLD: <kind> — <line>` | 3 | a wait: record the stage `hold` with the line as its reason and wake on its subscription |

Pass the line unedited: the script matches it against its own table and fingerprints it, ignoring shas, durations, and URLs.

```text
✗ CI red → "probably flaky, one more push" → CI red → push again           # an uncounted loop
✗ --failure-line "CI looks red because of the lint job"                    # a paraphrase: no edge matches, so it stops
✓ CI: red — 1 failing: l1 → atelier.mjs next --failure-line "CI: red — 1 failing: l1" → NEXT: loop … (1/3) → Ready
✓ the same CI red again → NEEDS_YOU: decide — … no progress → hold, stop
```

## The edges

The four edges and their targets are fixed; a repo sets only `max` per edge in `.agents/aw/atelier.yml`, and `node "$A/atelier.mjs" loops` prints the table.

| The gate's line | Edge | Loops to | Default max |
| --- | --- | --- | --- |
| `PROOF: fail — …` (`prove.mjs --check`) | `verify.fail` | build | 1 |
| `CI: red — …` or `MERGE_GATE: refuse — CI red at …` | `ready.ci-red` | ready | 3 |
| `review: Stop reason: cap-reached` or `no-progress` | `ready.review` | ready | 2 |
| `MERGE_GATE: refuse — ` on review threads, missing proof, unproven containment, or a stale or missing rollback test | `merge.gate` | ready | 1 |

```yaml
loops:
  ready.ci-red: { max: 1 }   # stop sooner; the target never changes
  verify.fail:  { max: 2 }
```

## Retry

Only the user passes `--retry` (`/atelier <pr> --retry`).
On resume, run `atelier.mjs next --head <sha> --body-file state.md --retry --out next.md` once and upsert `next.md`: it prints `RETRY: cleared <edges>` and gives each stopped edge its rounds back, once.
A later `--retry` on a running edge changes nothing, so carrying the flag through the run never resets a counter twice.

## What is not a loop

Waiting spends no round: `CI: pending`, `APPROVAL_WAIT: pending`, and a running pipeline stay holds that wake on a subscription.
A contract refusal at the merge, an irreversible door, an outward flag flip, a repo `human:` rule, a `proof: human` criterion (`PROOF: human`), and a red pipeline after the merge always stop, and no config makes them loop.
The builder's inner loop (its own checks and attempt budget) stays inside the builder; atelier counts only round trips through its own gates.
