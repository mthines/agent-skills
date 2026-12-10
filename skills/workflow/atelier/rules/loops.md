---
title: Loops — named gate failures, their limits, the budget, and the no-progress stop
impact: HIGH
tags: [atelier, loops, budget, needs-you]
---

# Loops

A gate failure is never yours to route: name its edge, and `atelier.mjs next` decides whether the run loops back or stops for a person.
**Why:** a loop judged by the agent either retries forever or gives up after one try; a counted edge does neither.

## Contents

- [Name the edge](#name-the-edge)
- [Ask the driver](#ask-the-driver)
- [Defaults](#defaults)
- [What is not a loop](#what-is-not-a-loop)

## Name the edge

| The failure | Edge |
| --- | --- |
| Build's early gate refused (`merge-gate.mjs --early` exit 1) | `build.gate` |
| A criterion failed its proof (`INTENT: unproven`, or the verify report shows a failed criterion) | `verify.fail` |
| `CI: red` at Ready | `ready.ci-red` |
| `review-loop` stopped `cap-reached` or `no-progress` with fixable threads | `ready.review` |
| `merge-gate.mjs` refused on `ci`, `threads`, or `proof` | `merge.gate` |
| `PIPELINE: red` after the merge | `deliver.red` |

Nothing else is an edge: a contract refusal at the merge, an irreversible door, an outward flag flip, a repo `human:` rule, and a `human` proof criterion always stop, and no config makes them loop.

## Ask the driver

```bash
A="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts"
node "$A/atelier.mjs" next --head <sha> --body-file state.md --failure <edge> --detail "<the failing lines>" --pr <pr-url> --out next.md
node "$A/state.mjs" --upsert --pr <pr-url> --body-file next.md && mv next.md state.md   # always, whatever it printed
```

| It prints | Exit | Do |
| --- | --- | --- |
| `NEXT: loop <edge> → <stage> (<n>/<max>) — …` | 0 | run `<stage>` with the failing lines; after a loop to `build`, prove again only what `intent.mjs --affected --since <proven head>` lists |
| `NEEDS_YOU: decide — loop <edge> stopped: …` | 3 | record the stage `hold --kind needs-decision` with the first line as the reason, print the four lines under `Needs you:`, and end the run |

Pass the gate's own failing lines as `--detail`, unedited: the no-progress check fingerprints them, ignoring shas, durations, and URLs.
Only the user passes `--retry`; it clears that edge's counter.

```text
✗ CI red → "probably flaky, one more push" → CI red → push again          # an uncounted loop
✓ CI red → atelier.mjs next --failure ready.ci-red → NEXT: loop … (1/3) → Ready
✓ the same CI red again → NEEDS_YOU: decide — … no progress → hold, stop
```

## Defaults

With no `loops:` block, the table is the rounds atelier always allowed; `node "$A/atelier.mjs" loops` prints the merged table and budget.
A repo overrides one key per edge in `.agents/aw/atelier.yml`; `budget:` (`attempts`, `wall_minutes`) caps every edge together and is unset by default.

```yaml
loops:
  ready.ci-red: { max: 1 }        # stop sooner; `to` keeps its default
  verify.fail:  { to: build, max: 2 }
budget: { attempts: 6, wall_minutes: 180 }
```

## What is not a loop

Waiting spends no round: `CI: pending`, `APPROVAL_WAIT: pending`, and a running pipeline stay holds that wake on a subscription.
The builder's inner loop (aw's `checks.yaml` and its attempt budget) stays inside the builder; atelier counts only round trips through its own gates.
