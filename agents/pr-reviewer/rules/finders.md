---
title: Finders — independent generators that flag, never filter
impact: HIGH
tags:
  - pr-reviewer
  - detection
  - candidates
---

# Finders

The pipeline this replaces asked **one** generator to be careful and then ran eleven filters over its output.
That is the wrong shape. A careful generator does the filters' job badly and in secret: it declines to raise things, and nothing downstream can tell the difference between "no defect there" and "the generator talked itself out of it".

Phase D inverts it. **Finders flag. The verifier filters.**

That inversion is not this repo's idea, and it is worth knowing where it comes from before softening
it: Cursor reports that their agentic Bugbot rebuild *under*-flagged until the prompts told it to
"investigate every suspicious pattern and err on the side of flagging", with precision recovered by
the pipeline around the generator rather than by a cautious generator
([Building Bugbot](https://cursor.com/blog/building-bugbot)), and Claude Code Review runs parallel
per-class finders followed by "a verification step [that] checks candidates against actual code
behavior" ([docs](https://code.claude.com/docs/en/code-review)).

## Contents

- [The polarity rule](#the-polarity-rule)
- [What a finder never knows](#what-a-finder-never-knows)
- [The candidate record](#the-candidate-record)
- [The finder table](#the-finder-table)
- [The intent finder reads the sealed criteria](#the-intent-finder-reads-the-sealed-criteria)
- [Independence, and what breaks it](#independence-and-what-breaks-it)
- [What finders receive](#what-finders-receive)

---

## The polarity rule

Every finder prompt says, in substance:

> Investigate every suspicious pattern in your scope. Err on the side of flagging. Something you flag that turns out to be guarded costs one verifier pass; something you decline to flag costs a bug in production.

This is not an invitation to noise, because the noise never reaches the PR — the verifier drops `contradicted` candidates and the confidence gate drops weak ones.
It is a statement about **where** the judgment lives. A finder that suppresses is judging without evidence it is in a position to gather.

```text
✅ RIGHT (finder) — "sync.ts:88 checks `=== null`; client.ts:214 now throws. Flag it."
❌ WRONG (finder) — "sync.ts:88 checks `=== null`, but there is probably a catch
                     somewhere upstream, so I will not raise it."
```

The second one is the verifier's sentence, and the verifier is the thing that can go and look.

## What a finder never knows

A finder is **never** told:

- the confidence threshold, or that one exists;
- the placement caps (per-file, per-run);
- the review config's `filters:` entries;
- how many candidates the other finders produced.

Handing a generator its own filter makes it pre-filter, and it will do so silently.
Filters apply **after** verification: a filtered *verified* finding is a maintainer preference, while a filtered *candidate* is a defect nobody looked at.

## The candidate record

Every finder emits this shape and nothing else. It never posts, never scores its own confidence, and never assigns a final severity.

```yaml
- finder: consumer-impact                 # enumerable — see fingerprint.mjs FINDERS
  defect_class: contract-break            # enumerable — see fingerprint.mjs DEFECT_CLASSES
  path: src/jobs/sync.ts
  line: 88
  symbol: retryRequest                    # the changed export this is about, or omitted
  claim: "`retryRequest` now throws `RetryExhausted` instead of returning `null`; this caller checks `=== null` and never catches."
  bad_outcome: "unhandled rejection in the sync job after 3 failed attempts"
  evidence:
    - "src/api/client.ts:214 (throw added)"
    - "src/jobs/sync.ts:88 (null check)"
  severity_hint: high                     # a hint; `severity` decides
  fix: |
    try { … } catch (e) { if (e instanceof RetryExhausted) return markFailed(job); throw e }
  verify_by: "grep callers of retryRequest for try/catch; run src/jobs/sync.test.ts"
```

Two fields carry more weight than they look like they do:

- **`bad_outcome`** is what makes a candidate falsifiable. "This is fragile" has no bad outcome and cannot be verified or dropped; "the sync job throws an unhandled rejection after three failures" can be. A candidate with no concrete bad outcome is a `quality` candidate at best, and the finder should say so rather than dressing it as correctness.
- **`verify_by`** is the finder handing the verifier a cheap test. A finder that knows how to check its own claim and does not say so wastes the verifier's budget re-deriving it.

A scale claim names its assumed load and source, and cites any `shortcut:` marker in `evidence` ([rule](../../shared/rules/shortcut-markers.md)).

`finder` and `defect_class` come from the enums in [`scripts/fingerprint.mjs`](../scripts/fingerprint.mjs) so the fingerprint is buildable:

```bash
node agents/pr-reviewer/scripts/fingerprint.mjs build \
  --finder consumer-impact --defect-class contract-break \
  --symbol retryRequest --path src/jobs/sync.ts
```

An unknown value exits non-zero rather than producing a key nothing else will ever match.

## The finder table

| Finder | Scope | Looks for | Replaces |
| --- | --- | --- | --- |
| **correctness** | delta hunks + enclosing function + the graph's consumer list per touched symbol | logic, edge cases, error paths, races, state assumptions; the shape checklists kept verbatim | Persona 1, with `critical`'s code-mode taxonomy folded in as a checklist |
| **consumer-impact** | every changed export with ≥ 1 consumer (all of them in `deep`, delta-only in `standard`) | per consumer, does its expectation still hold — return value, throws, ordering, nullability, async-ness, defaults — and does the diff update it? | the old holistic escalation's selection-and-trace, plus the consequence surface that did not exist. See [`finder-consumer-impact.md`](./finder-consumer-impact.md) |
| **dependency** | `impact.json.dependencies[]` | changelog for `(from, to]`, breaking and deprecated APIs, intersected with `usage_sites` | Persona 4, which never resolved a version. See [`finder-dependency.md`](./finder-dependency.md) |
| **intent** | the whole PR, after the blind review | derived intent vs stated intent, each acceptance criterion, scope creep, and unmentioned behavior changes | the retired Gate 1, Persona 3, and holistic intent-match |
| **standards** | delta files (all files in `deep`) | the repo's own governing docs | [`standards-conformance.md`](../../shared/rules/standards-conformance.md), unchanged |
| **quality** | delta | maintainability, tests, naming — **material only**; cosmetic emits nothing inline outside `deep` | Persona 2, judged against the `quality` checklist in [`rubric-composition.md` § Load order](../../shared/rules/rubric-composition.md#load-order) |
| `ux`, `critical`, `--with …` | as today | as today | unchanged |


**Every finder reads the packet's `## Review context` section** — the maintainers' `REVIEW.md` notes for the changed paths, read from the base commit. A change that contradicts a note is a candidate under the finder's own class, citing the code line and naming the note as the reason; the notes never suppress a candidate. See [`review-context.md`](../../shared/rules/review-context.md).

**Persona 4 is retired, not renamed.** It was gated on the diff touching a manifest, which meant a transitive major bump through a lockfile — the common case — never triggered it, and it never resolved a version even when it did fire. The dependency finder runs off resolved lockfile deltas instead.

## The intent finder reads the sealed criteria

On PRs, run this finder only after the blind review, following [`intent-review.md`](./intent-review.md).
Branch-only review keeps its existing intent-file and brief fallback below; it does not produce a PR intent section.

1. On a PR, read the deferred `context.paths.intent` only after deriving intent from the diff. On a branch review with no PR, `branch-reviewer` passes the branch's `.agent/<branch>/intent.md` instead.
2. When the region is present, check every criterion row against the diff. A criterion the diff does not implement, or implements differently, is a candidate with `defect_class: intent-mismatch`, citing the criterion id and the code line.
3. When the region is absent on a PR, compare only with its cached title and body, and show the derived intent for correction; fetch no linked tickets. Branch review retains its own fallback order.
4. In both cases, flag scope creep and any behavior change the criteria and the description do not mention.
5. An `Amended: AC-<n> <old>→<new> — <reason> | was: <old row>` line in the region is Build's own correction of a sealed test row. Compare the `was:` row with the current one: a candidate with `defect_class: intent-mismatch` when the new command or wording checks less than the old one for an outcome the change still owes (a weaker `grep`, a broader allowlist that hides a real hit, a dropped assertion), citing the criterion id. An amendment whose `<reason>` the diff or repo confirms, and that checks the same outcome, is not a finding.

```text
✅ RIGHT — "AC-2 was amended from `test -f out.json && jq .ok out.json` to `test -f out.json`; the ok check is gone." (intent-mismatch)
❌ WRONG — "AC-6 was amended to also allow promoted.txt." (lessons.mjs writes that path and the diff does not touch it: same outcome, no finding)
```

```text
✅ RIGHT — "AC3 says an empty filter returns all rows; handlers/list.ts:41 returns [] for an empty filter."
❌ WRONG — "The description says this adds filtering; the diff adds filtering." (restates the summary, no criterion checked)
```

## Independence, and what breaks it

Run blind finders concurrently where the runtime allows parallel calls in one turn; run the intent finder after the blind review, never alongside it.

**The split is about independence of framing, not speed.** Two things break it even when the calls are parallel:

1. **Passing one finder's candidates to another.** The second then confirms the first rather than looking. Cross-finder agreement is computed in Phase F, from the emitted records, after all finders have run.
2. **A shared running summary.** "Findings so far: 6" is enough to make the next finder quieter. Give each finder the code, the graph, and its own scope. Nothing about the run.

## What finders receive

| Input | Every finder | Notes |
| --- | --- | --- |
| `$WORKDIR` | yes | the code, on disk — never fetch a file over the API |
| `impact.json` | yes | leads, never verdicts ([`impact-graph.md`](./impact-graph.md)) |
| its own scope | yes | from the tier ([`depth-routing.md`](./depth-routing.md)) |
| telemetry leads | correctness, consumer-impact, intent | [`telemetry.md`](./telemetry.md) — read the code the lead points at |
| cached stated intent and PR description (`context.paths.intent`) | intent, after the blind review only | derive first, then compare ([intent-review.md](./intent-review.md)); no ticket fetch |

Everything in that list is a **pointer at code to read**.
None of it is evidence on its own, and a finding whose evidence is a graph edge or a span count rather than a line of code is not a finding yet.
