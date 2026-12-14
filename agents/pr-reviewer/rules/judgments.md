---
title: pr-reviewer — writing judgments.json
impact: HIGH
tags:
  - pr-reviewer
  - judgments
  - write-path
---

# pr-reviewer — writing `judgments.json`

`judgments.json` is the only file the model writes for Step 4; `finalize.mjs` derives the report, the inline comments, the gates, the verdict, and the write plan from it and `context.json`.

1. Copy [`schemas/judgments.example.json`](../schemas/judgments.example.json) and replace every value with this run's; drop `threads[]` entries on a first run and `impact_trace` when no consumer or dependency was traced.
2. Run `node "$AGENT_SUPPORT/pr-reviewer/scripts/validate-judgments.mjs" <judgments.json>` before `finalize.mjs`. It prints `OK`, or one line per error naming the JSON path and the rule it broke.
3. Fix only the paths it names. Open [`schemas/judgments.schema.json`](../schemas/judgments.schema.json) only for a field the error names and the table below does not explain; never read the whole schema.

```text
✗ cat schemas/judgments.schema.json   # 18 KB to learn a shape the example already shows
✓ cp schemas/judgments.example.json <dir>/judgments.json → edit → validate-judgments.mjs → finalize.mjs
```

**Why:** the schema is a validator's input, not a writing guide; an example plus a validator that names each bad path costs one small read and at most one fix round.

## The fields

**What the model still supplies**, via `judgments.json` (schema:
[`schemas/judgments.schema.json`](../schemas/judgments.schema.json), enforced by
`validate-judgments.mjs`):

| Field | Content |
| --- | --- |
| `summary` | The report's top-level `SUMMARY` scalar (≤ 240 chars) — the one line of prose `finalize.mjs` cannot derive from the candidates. |
| `intent_review` | Step 2.7's `{derived, criteria: [3–5 testable outcomes], comparison, assessments: [{id, criterion, status, evidence}]}`; status is `met`, `not met`, or `unverifiable`. Omit only on a skipped or zero-delta review. See [`intent-review.md`](./intent-review.md). |
| `gates.gate4` | Self-review-signals judgment (Gate 4): each pre-candidate marked `confirm` or `exempt`, plus any finding the scan cannot see. |
| `candidates[]`, `threads[]`, `lenses` | Everything Steps 2–2.9c produced. `finalize.mjs` computes thresholds, the defer band, placement, caps, and the gates and verdict from these; it invents none of it. |
| `lenses.*_log` | One line per lens step, starting `ran` or `skipped (<reason>)`: `standards_log` and `measurability_log` always; `verify_behavior_log` and `confidence_log` on every run that reaches Step 2.6. |
| `scanned_files` | `SCANNED_FILES` (Step 2), as repo-relative paths. `finalize.mjs` counts it against `context.scopePaths` for the report's `Checked` row. Omitted, the row drops its files-read part. |
| `impact_trace` | Per changed export the consumer-impact finder traced, and per dependency the dependency finder read (`symbol` = package, `path` = manifest), `{symbol, path, verified: [<files read that still hold>]}` ([`impact-graph.md` § In the report](./impact-graph.md#in-the-report)). `finalize.mjs` builds the report's `Reach`, `Dependencies`, and `Overlapping PRs` rows from it, `impact.json`, and the posted consumer-impact claims. |
| `candidates[].decide` | `true` on a claim that is the author's choice between two acceptable options — rendered `Decide: <title>` and counted `to decide`. Never together with `blocking`. |
| `candidates[].fix` | The remedy. When it is one line of ≤ 140 chars, the findings table shows it under the title; on a `decide` candidate, write the context for the choice instead. |
| `candidates[].first_seen_sha` | Only on a carried finding: its `CARRIED_FINDINGS` entry's `first_seen_sha` ([`prior-comment-awareness.md` § Carry-forward](../../shared/rules/prior-comment-awareness.md#carry-forward-of-deferred-findings)), also on a fresh finding that duplicates a carried entry. Any other fresh finding has none. |
| `prior_dedup` | Every finding dropped because of an earlier review: `already-posted` and `flip-flop` with the prior `comment_id`, `addressed` with the carried `first_seen_sha`. Keep `[]` when none was dropped; finalize counts it, the report never shows it. |

## `context.render`

There is no second, hand-assembled JSON file: every report slot (`RUN.tier`, `RUN.depth`, `IMPACT`, `WITHHELD`, `FINDINGS[]`, …; `render-report.mjs` names them and rejects unknown ones) is read straight off `context.json` and `judgments.json` by `finalize.mjs`. `context.render.*` is the one passthrough bag for facts `finalize.mjs` was never scoped to compute (`IMPACT_IMAGE` — [`posting.md` § The impact image](./posting.md#the-impact-image) — `INTEGRATIONS`, `SKIPPED_FILES`, `RUN_ANOMALY`, `carriedForward`, and — only to override what `finalize/reach.mjs` builds from `scanned_files` / `impact_trace` — `COVERAGE` and `IMPACT`): set these on `context.json` before invoking `finalize.mjs`, never post-patch the rendered body.
