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
3. **Door.** A PR someone else opened rarely carries a door marker yet, so decide it before the contract check below reads it — read the diff against [flag policy](./flag-policy.md) § The doors, and write the marker yourself; this never defaults to a human.
   Two-way: add `<!-- atelier:no-flag — <class>: <why> -->` if neither it nor a flag contract exists yet. The class is open — any word whose reason explains the limited rollout risk and shows a plain revert undoes the change completely.
   One-way: never write the no-flag marker. Name the tier yourself — `<!-- atelier:one-way:flag-contained|outward|irreversible — <why> -->` (a bare marker defaults to `outward`): draft the flag contract for `flag-contained` when you can tell which flag fits (`node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>`); `outward` still needs a flag or the no-flag path's own scrutiny once you've written the marker, never a free pass; `irreversible` needs a human's recorded `--human-verified` approval before the merge — never try to satisfy it with a contract alone.
   A removed or reshaped route is always irreversible; check `flag_policy.public_url_params` (`.agents/aw/atelier.yml` `stages.merge`, legacy `.agents/aw/merge.yml`) before calling a diff that drops a query or URL-state parameter two-way — a listed one is public API, an unlisted one stays two-way.
   Assess which users and workflows change, what effects persist after a revert, and whether limiting exposure or disabling the behavior independently would materially reduce harm. Record that reason in the PR marker. Use the existing flag-contained tier for a workflow that needs staged exposure, and the outward or irreversible tier for effects that survive rollback.
   Genuinely unclear which door or tier, from the diff and its description alone → Build `hold`, reason `intake: door unclear`, `Needs you: say whether <the change> is undone by a plain revert with nothing left over, is flag-contained, reaches outward, or is irreversible (rules/flag-policy.md), then re-run /atelier <pr-url>`.
   Never guess a looser tier to avoid the flag or approval path, and never skip this step because the contract check "would catch it anyway" — it catches a wrong guess, it does not replace an honest one.
   Write the decision into the PR description too, one line naming the tier and the deciding rule in your own words — `merge-gate.mjs --pr <n> --contract-only`'s JSON `door` field gives you the gate's exact reason once step 4 below has run once; quote it rather than re-deriving your own.
4. **Contract.** `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/merge-gate.mjs" --pr <pr-url> --contract-only`.
   Exit 0 → continue.
   Exit 1 → the same one-time send-back as Build step 4 (`Skill("aw", "<pr-url>: make the merge gate pass — <MERGE_GATE line> <the gate's how-to lines>")`), then the gate again; a second exit 1 → Build `refuse`, reason = the `MERGE_GATE:` line.
   Exit 2 → Build `failed`, reason = its stderr.

A resumed Build `hold` whose reason starts `intake:` re-runs Intake, and records Build `skipped` (reason `existing PR`) once the criteria are confirmed, the door is written or confirmed, or `--accept-gaps` is given; it never runs `aw` on the PR as a whole.

```text
✗ skipped Build → Ready → review-loop (no criteria on the PR) → … → Merge: refused_by contract → refuse    # found at the end
✓ skipped Build → Intake: intent published, contract gated → Ready → review-loop sees the criteria
✗ INTENT: diff only → continue                                                                                # the criteria restate the code
✓ INTENT: diff only → Build hold "intake: criteria derived from the diff alone"
✗ a dropdown reorder PR with no marker → send straight to the contract check → one avoidable round trip through aw
✓ a dropdown reorder PR with no marker → Intake writes <!-- atelier:no-flag — reorder: … --> itself → contract check passes
✗ a migration PR labelled "internal cleanup" with no flag → write the no-flag marker anyway, since the author did not ask for a flag
✓ a migration PR labelled "internal cleanup" with no flag → never write no-flag; draft a contract, or let the contract check send it to aw
```
