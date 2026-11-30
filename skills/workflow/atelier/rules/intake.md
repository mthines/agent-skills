---
title: Intake — criteria and contract for a PR atelier did not build
impact: HIGH
tags: [atelier, intake, criteria, contract, existing-pr]
---

# Intake

A PR atelier did not build has no brief, so nothing says what it must do, and the review that follows would judge it against nothing.
Intake runs once on such a PR, right after the Build `skipped (existing PR)` record and before Ready, so the review and the proof share one list of criteria and a missing rollout contract fails here, not at the merge.
It reads state each time, so a re-run repeats nothing that is done: it keeps no checkpoint.
**Why:** a skipped Build never ran the early gate, so a PR with no contract reached Merge, where `refused_by = contract` is a terminal `refuse`.

1. **Criteria.** `node "${AW_VERIFY_DIR:-$HOME/.claude/skills/aw-verify}/scripts/verify-comment.mjs" --pr <pr-url> --check` prints `no intent region` → `Skill("aw-verify", "intent <pr-url>")` and keep its `INTENT:` line.
   An `intent` region already on the PR is kept as is, and Intake continues without an `INTENT:` line.
2. **Unconfirmed criteria.** `INTENT: diff only` → Build `hold`, reason `intake: criteria derived from the diff alone`, `Needs you: confirm or edit the AC rows on <pr-url> (or ask the author what it should do), then re-run /atelier <pr-url>`.
   Only the user's `--accept-gaps` continues, and the Build reason carries `accepted: unconfirmed criteria (user)` into Ready.
3. **Contract.** `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/merge-gate.mjs" --pr <pr-url> --contract-only`.
   Exit 0 → continue.
   Exit 1 → the same one-time send-back as Build step 4 (`Skill("aw", "<pr-url>: make the merge gate pass — <MERGE_GATE line> <the gate's how-to lines>")`), then the gate again; a second exit 1 → Build `refuse`, reason = the `MERGE_GATE:` line.
   Exit 2 → Build `failed`, reason = its stderr.

A resumed Build `hold` whose reason starts `intake:` re-runs Intake, and records Build `skipped` (reason `existing PR`) once the criteria are confirmed or `--accept-gaps` is given; it never runs `aw` on the PR as a whole.

```text
✗ skipped Build → Ready → review-loop (no criteria on the PR) → … → Merge: refused_by contract → refuse    # found at the end
✓ skipped Build → Intake: intent published, contract gated → Ready → review-loop sees the criteria
✗ INTENT: diff only → continue                                                                                # the criteria restate the code
✓ INTENT: diff only → Build hold "intake: criteria derived from the diff alone"
```
