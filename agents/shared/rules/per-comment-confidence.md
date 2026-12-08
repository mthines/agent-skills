---
title: Per-comment confidence — Skill("confidence") not LLM self-grade
impact: HIGH
tags:
  - pr-reviewer
  - confidence
  - self-grade
---

# Per-comment confidence

The single LLM that wrote a finding is a poor judge of whether the finding is correct. The AAAI SELF-[IN]CORRECT result and Anthropic's own published guidance ("Pride and Prejudice", ACL 2024) both show that naïve self-grading either amplifies bias or adds no gain over self-consistency. The current 70 % per-comment threshold in the legacy reviewer was self-graded — exactly the failure mode the literature warns against.

After the rewrite, per-comment confidence stopped being a self-grade. This rule owns **the bar** — the
threshold, the severity fan-out, the near-miss defer band, and the path-instruction injection.

**The score itself now comes from the verifier**, not from `Skill("confidence", "code")` — see
[Where the score comes from](#where-the-score-comes-from) below. The threshold semantics are
unchanged, so everything downstream of the number reads exactly as it did.

## Contents

- [Where the score comes from](#where-the-score-comes-from)
- [The check](#the-check)
- [Drop vs. defer — the near-miss band](#drop-vs-defer--the-near-miss-band)
- [Default bars](#default-bars)
- [What `confidence(code)` returns](#what-confidencecode-returns)
- [What this check does not catch](#what-this-check-does-not-catch)
- [Order](#order)
- [Logging](#logging)

---

## Where the score comes from

`Skill("confidence", "code")` asks whether **a code change is sound**. A finding is not a code
change, and the mismatch was doing real damage: a finding about correct-looking code scored well on
"is this code good" grounds that had nothing to do with whether the finding was *right*, and a
correct finding about ugly code was penalised for the ugliness it was reporting.

The score is now returned by [`finding-verifier.md`](./finding-verifier.md), which scores the
finding on its own axes:

| Dimension | Weight | Question |
| --- | --- | --- |
| Reproducible | 40 % | Can the bad outcome be reached from the code as written, with concrete inputs or a concrete caller? |
| Attributable | 30 % | Is it introduced or exposed by **this PR** — not pre-existing, not already guarded? |
| Actionable | 30 % | Would the author know what to change from the comment alone? |

What that changes here: **nothing but the source of the number.**

| Unchanged, and owned by this rule | Moved |
| --- | --- |
| the effective threshold and the profile table | the rubric that produces the score |
| the severity-aware fan-out and [`severity.md`](./severity.md) | the receipt tiers and the four-way verdict |
| the near-miss defer band and its floor | the adversarial re-derivation |
| the path-instruction injection | |
| the `(blocking)` decoration and its cap exemption | |

The `confidence(code)` call and its rubric-composition inputs described in § The check remain the
**fallback** when the verifier did not run — a `quick`-tier run without a workspace, or a finding
from a lens that emits outside the finder pipeline (`ux`, `--with …`). Both paths return a 0–100
**Final** score against the same threshold, so a mixed run does not need two bars.

This file is the canonical owner of `Skill("confidence", "code")`'s cross-harness resolution.
Resolving it follows [`lens-invocation.md`](./lens-invocation.md): try `$HOME/.claude/skills/confidence/SKILL.md` on disk (file-presence, never an error string) before trusting any host resolution.
`confidence` is classified **enhancement**, not spine, precisely because of the fallback relationship stated above — the critical inline-scoring path already moved to `finding-verifier.md`'s own rubric, so a genuine `confidence` skip degrades a path most runs do not even take. A genuine skip is logged loudly via `RUN_ANOMALY`; it never caps the review tier.
The same `RUN_ANOMALY` also fires on `lens-invocation.md`'s other case: any fall-through to host `Skill()` for `confidence` at all, not only when the fallback also fails, since this side of the call has no local copy to check the host's answer against.

**A finding with no score from either path is dropped, never posted at the threshold's benefit of the
doubt.** An unscored finding is not a confident one.

## The check

For each finding that survives `finding-grounding.md` (2.6) and `verification-receipt.md` (2.6b):

1. Resolve the effective confidence threshold for this finding's file.
   The threshold is set by the resolved `profile` from `review-config.md` (Step 1.7).
   The default (no review config present or `profile: balanced`) is **75**.
   See `review-config.md` for the full profile→threshold table.

   **Severity-aware threshold (default).** Assess the finding's tier once by applying
   [`severity.md`](./severity.md) — in this same pass as the confidence rating, never a
   separate per-finding call — and use the profile's `severity_thresholds[tier]` as the
   effective threshold (`review-config.md` § Severity-aware thresholds). The `medium` tier
   anchors the profile's historical bar (**75** for `balanced`), so a typical finding is
   gated exactly as before; `critical` / `high` get a lower bar (surface more) and `low` a
   higher one (surface less). A flat `per_comment_confidence_threshold: N` override
   collapses all tiers back to `N` (pre-severity behavior). The `defer_floor` band and all
   rules below use the effective threshold unchanged. A finding whose **base-tier impact** is
   `critical` or `high` is additionally decorated `(blocking)` (severity's § Mapping to a
   reviewer's blocking flag), exempting it from the placement caps
   (`rubric-composition.md § Placement`). A tier raised **only** by the Step 2 path floor is
   **not** blocking — the floor sets the confidence bar, not the blocking decoration.

2. Construct a `confidence(code)` call with the finding as input:
   - **Target**: `<file:line>`
   - **Claim**: the comment body (without prefix and decoration)
   - **Evidence**: the changed-file patch hunk that contains the line, PLUS any verification receipt from Step 2.6b (raw tool output that supports or modifies the claim)
   - **Context expansion — mandatory for `issue`-typed findings**: also read and include (a) the
     **enclosing function or method body** the line sits in — the hunk alone routinely hides a
     guard two lines above it or a cleanup below it — and (b) when the touched symbol is
     exported, **one representative caller** (cheapest hit of a repo grep for the symbol). Both
     are reads the run can already make (`gh api contents` or the local checkout); together they
     are what turns "plausible from the hunk" into either a confirmed defect or a discovered
     guard that clears the finding before it wastes an author's attention. `suggestion` /
     `question` / `nitpick` findings may include them but are not required to.
   - **Acceptance criteria** (the reviewer's own rubric questions — inputs to the call, NOT scores the skill returns):
     - Is the claim factually correct given the patch hunk?
     - Can the PR author act on it without additional context?
     - Does posting this comment improve the PR more than it adds noise?
3. Run `Skill("confidence", "code")`.
4. Apply the drop/defer decision below on the returned **Final** score. Log the outcome with the score and the effective threshold.

## Drop vs. defer — the near-miss band

A finding scoring just under the bar is not noise; it is a real observation the scorer is not yet confident enough to inline. Dropping it silently is how a genuine weakness disappears from one review and reappears "new" in the next — the single most common cause of a reviewer that "keeps finding more stuff it could have caught the first time".

So a near-miss `issue` or `suggestion` is **never dropped**: one the verifier confirmed **clears and posts inline**, and one it did not confirm is **deferred to an advisory surface**. Define the defer floor:

```python
def defer_floor(threshold: int) -> int:
    # near-miss band is [defer_floor, threshold); default threshold 80 → band [65, 80).
    # Floored at 50 (not 65) so the sub-65 severity tiers keep a non-empty band: with a 65
    # floor, critical (65) gave an empty [65,65) and assertive-critical (60) an inverted
    # [65,60), so near-miss critical/high findings were dropped instead of deferred.
    return max(threshold - 15, 50)
```

For a finding that survived `finding-grounding.md` (2.6) and `verification-receipt.md` (2.6b), on its **Final** score:

| Final score | `issue` / `suggestion` | `question` / `nitpick` |
| --- | --- | --- |
| `>= threshold` | **clears** — eligible to post inline (2.8 → 2.9 → 2.9b) | **clears** |
| `defer_floor <= Final < threshold`, verdict `confirmed` | **clears** — posts inline like any other finding; placement ranks it by prefix, materiality and score like the rest, so a lower score overflows a cap before a higher-scoring finding of the same prefix | **drop** |
| `defer_floor <= Final < threshold`, any other verdict (`ambiguous`, `unobtainable`, or none) | **defer** to the review body's `Low-confidence findings` advisory section — never inline, never dropped | **drop** (a low-confidence nitpick/question is genuinely not worth surfacing) |
| `Final < defer_floor` | **drop** | **drop** |

A `confirmed` verdict means the verifier re-derived the claim from the code and found it true; the score then only measures how sure the reviewer is about its impact, so a hard cliff at the bar must not hide a checked claim in a table. Only `issue` and `suggestion` clear or defer in the band — they are the finding types whose loss actually costs the author. A sub-threshold `question` or `nitpick` is still dropped, because a hedged nitpick surfaced anywhere is noise.

**Advisory findings (near-miss and not confirmed) are a distinct class, not "cleared".** They:

- never post inline and never consume an inline slot;
- bypass `comment-shape.md` (2.8), `conventional-comments.md` (2.9), and placement (2.9b) — they render only in the body's `Low-confidence findings` `<details>` section;
- are **never** auto-applied by `implement-suggestion` — they are advisory (below the confidence bar), and `reviewer-report-ingest.md` marks the section non-actionable;
- never affect any gate, the `FAILING_GATE_COUNT`, or the verdict;
- are **not** carried forward — a full re-review re-derives them from the diff, so an incremental run that skips them loses nothing durable.

This keeps the `Findings cleared` / `Deferred (over inline cap)` / `Final findings posted` identity below untouched: advisory findings are neither `cleared` nor over-cap-deferred, so they are tracked on their own `Confidence-deferred (advisory)` counter and excluded from `<CL> - <DEF> == <F>`.

## Default bars

`profile: balanced` gates `critical` 65 · `high` 70 · `medium` 75 · `low` 85.
Repos tune the bars with `profile: chill` (medium 90) or `profile: assertive` (medium 70) in `.agents/review/config.yaml`.
A flat `per_comment_confidence_threshold: N` overrides every tier's bar, with or without a `profile:` field (`review-config.md` § Run-level knobs).
See `agents/shared/rules/review-config.md` for the full profile table and hierarchical discovery rules.

**Why:** the evidence for these numbers, and what it cannot show, is in [`confidence-thresholds.md`](../references/confidence-thresholds.md).

## What `confidence(code)` returns

`confidence(code)` scores three dimensions — **Correctness** (40 %), **Completeness** (30 %), **No regressions** (30 %) — and returns one weighted **Final** score (see `skills/quality/confidence/SKILL.md` § For `code` mode).
The drop decision is on the **Final** score.
A finding whose Final is dragged below the `medium` bar (75) by any dimension is noise — a claim that is correct but incomplete, or complete but wrong, does not help the author.

```python
def passes_confidence(final_score: int, threshold: int = 75) -> bool:
    # threshold resolved from review-config.md profile (default: 75 = balanced)
    # final_score = weighted average of Correctness (40%),
    # Completeness (30%), No-regressions (30%)
    return final_score >= threshold
```

The acceptance-criteria questions in step 1 (accurate? actionable? helpful?) are the reviewer's rubric for framing the call — they are NOT scores the skill returns.

## What this check does not catch

- Findings that the model is over-confident on across all three dimensions. This is the residual false-positive that `finding-grounding.md` is designed to catch.
- Findings that are correct but redundant with another rubric. Handled by dedupe in `rubric-composition.md` before this step.
- Findings that are correct and useful but stylistically wrong (too long, has bullets). Handled by `comment-shape.md` before this step.

## Order

The pipeline runs strict left-to-right:

```
review pass
  → rubric-composition.md (dedupe + cap)                      [2.5]
  → finding-grounding.md   (claimed symbols exist?)            [2.6]
  → verification-receipt.md (behavioral claim proven?)         [2.6b]
  → per-comment-confidence (Skill("confidence", "code") ≥ threshold?) [2.7]
  → conventional-comments.md (prefix prepend + decoration)    [2.9]
  → comment-shape.md       (render-comment.mjs: title + ≤ 200 chars?) [2.8]
  → (PR Mode only) line-validity.md (hunk-bounds RIGHT-side)  [3.5]
  → emit / post
```

Each step is a hard gate. A finding that fails any of them is dropped, with the drop logged in the terminal Quality Gate summary — with one exception: at 2.7 a near-miss `issue` or `suggestion` (score in `[defer_floor, threshold)`) is cleared when the verifier confirmed it, and otherwise deferred to the `Low-confidence findings` advisory section rather than dropped (see § Drop vs. defer).

## Logging

The Quality Gate summary in the agent's terminal output reports:

```
Quality Gate:
  Findings produced:        24
  Dedupe drops:              6
  Grounding drops:           3
  Receipt drops:             2  (behavioral claims with null/contradicting proof)
  Receipt downgrades:        1  (ambiguous proof → downgraded to question:)
  Filter drops:              1  (suppressed by review-config filters)
  Materiality drops:         0  (cosmetic nitpick/suggestion dropped on a docs-only incremental delta — pre-clearing)
  Prior-comment dedup:       2  (already said in a prior review pass)
  Anti-flip-flop drops:      0  (would contradict a resolved prior suggestion)
  Confidence drops:          7 (avg score: 64, threshold: 80)
  Confidence-deferred (advisory): 2  (issue/suggestion in [65,80) — advisory body section, not dropped)
  Shape drops:               2
  Carried forward:           1  (deferred by a prior incremental run)
  Findings cleared:          7  (survived every quality gate)
  Deferred (over inline cap): 1  (pr-reviewer only — listed in the review body, not dropped)
  Final findings posted:     6
```

`Findings cleared` is the honest measure of what the review found; `Final findings posted` is only how many fit inline.
The two differ solely by `Deferred (over inline cap)`, and in `reviewer` they are always equal (no placement cap).
A finding that cleared every gate is never subtracted anywhere else in this summary — if `Findings cleared` minus `Deferred` does not equal `Final findings posted`, the pipeline has a bug.

A run that posts 6 findings out of 24 produced is healthy. A run that posts 22 out of 24 is suspicious — the gates are not biting.
