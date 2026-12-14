---
title: Intent review after the blind review
impact: HIGH
tags: [pr-reviewer, intent, acceptance-criteria]
---

# Post-blind intent review

Run once after the existing finders and verifier finish, within the same review and tool budget.
Keep the blind findings unchanged; stated criteria never excuse a defect outside their scope.
Use only the diff, code, and check results already read, plus `context.paths.intent`, which prepare cached from the same PR read.
Fetch no tickets, files, runtime evidence, or additional context for this step, and run no acceptance commands, sealing, or workflow loops.

## Derive, then compare

1. Before opening `context.paths.intent`, write `intent_review.derived`: two short sentences describing the outcome inferred from the diff, plus `intent_review.criteria`: 3–5 testable outcomes.
   Derive outcomes, not implementation steps, using the shared intent skill's criterion convention: what a caller or user can observe.
   These are review hypotheses for the author to correct, never a new sealed contract or proof that the change is complete.
2. Freeze that text, then read `context.paths.intent`.
   Its `intent` is `parseIntent` from the same intent skill AW and Atelier use, with the actual `<!-- intent:v1 -->` … `<!-- /intent -->` grammar; do not parse a second format or load the skill's build loop.
3. Compare the derived outcome with `intent.done`, its criteria, and the cached description.
   Write the agreement or discrepancy in `intent_review.comparison`.
   A material mismatch is an `intent-mismatch` finding, even if the implementation is internally correct; wording differences alone are not findings.
   Preserve the existing amendment check in `finders.md`.
4. For every stated AC, keep its id and statement in `intent_review.assessments[]` as `{id, criterion, status, evidence}`.
   Apply the status table below, with code references or the precise missing evidence.
5. Without existing criteria, leave `assessments: []`, show the derived intent and criteria, and ask the author to correct them in `comparison`.
   Missing intent alone is not a defect.
   A malformed region is not missing intent: name the parser's problems, assess any recovered rows, and mark unrecoverable criteria unverifiable in `comparison`.
   An unreadable sidecar or partial/incremental scope is a limitation, never evidence that an unseen AC is met.
6. Add supported mismatches and unmet criteria to the usual candidate pipeline as `finder: intent`, `defect_class: intent-mismatch`.
   Apply the existing consolidation, verifier, severity, and confidence rules to these candidates using already-collected evidence only; unavailable evidence stays unverified.
   Never reopen the blind review or lower its verdict.

```text
✓ Derive “Admins can export CSV” from the code → read AC-2 “All users can export” → report the discrepancy.
✗ Read AC-2 first → derive “All users can export” → miss the admin restriction.
✓ No stated intent → show three diff-derived outcomes and ask the author to correct them.
✗ No stated intent → treat the inferred goals as promises the author broke.
```

## Criterion status

Choose the first applicable row for each stated AC.
These are review assessments, not AW/Atelier proof receipts, and never write an intent-report region.

| Condition in already-collected evidence | Status |
| --- | --- |
| Code or an executed check contradicts any required outcome | `not met` |
| Evidence establishes every required outcome at the criterion's proof depth | `met` |
| Otherwise: a runtime, command result, approval, file, or scope needed to decide is missing | `unverifiable` |

```text
✓ AC-2 requires 403; the read handler returns 200 on that path → not met.
✓ AC-3 requires design approval; no approval was read → unverifiable, even if the copy looks correct.
✗ AC-4 names a passing test command in the PR body → met without a head-bound result.
```
