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
3. **Door.** A PR someone else opened rarely carries a door marker yet, so decide it before the contract check below reads it: read the diff and its description against `rules/flag-policy.md` § Two-way and one-way doors, and write the marker yourself — this is not a question that defaults to a human.
   A two-way door (undone by a plain revert, with nothing left over): add `<!-- atelier:no-flag — <class>: <why> -->` to the PR body if it carries neither that marker nor a flag contract yet.
   The class is open — pick any word whose reason shows a plain revert undoes the change completely; the six in `flag-policy.md` are examples, not the ones to match.
   A one-way door (a migration, a schema or contract file, an always-flag path, a removed route, or a change whose data, auth, billing, permissions, or externally persisted effects a revert cannot undo): never write the no-flag marker — either draft the flag contract yourself when you can tell which flag fits (`node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>`), add `<!-- atelier:one-way — <why> -->` when no mechanical signal would have caught it (an external side effect a file list cannot see), or leave it for the contract check below, which hands the PR to `aw` to add one.
   A removed or reshaped route is its own one-way door (`flag-policy.md` § Removed route): check `.agents/aw/merge.yml` → `flag_policy.public_url_params` before writing a two-way marker on a diff that drops a query or URL-state parameter — a listed one is public API and a one-way door, an unlisted one is read as internal and stays two-way; say which you assumed in the reason.
   A large but otherwise two-way diff (over `max_unflagged_lines` or `max_new_ui_files`, no other trigger hit) still needs a flag unless the PR already carries a before/after contract naming a touched span, or a fresh `--human-verified` signal (`flag-policy.md` § Large two-way doors) — write the no-flag marker only once one of those two exists, never in anticipation of adding one later.
   Genuinely unclear which door this is, from the diff and its description alone → Build `hold`, reason `intake: door unclear`, `Needs you: say whether <the change> is undone by a plain revert with nothing left over, or needs a flag and/or your approval (rules/flag-policy.md), then re-run /atelier <pr-url>`.
   Never guess two-way to avoid the flag path, and never skip this step because the mechanical signals in the contract check "would catch it anyway" — they catch a wrong guess, they do not replace an honest one, and a PR with neither marker nor contract still refuses at the next step until one is there.
   Write the decision into the PR description too (`flag-policy.md` § Explain the door decision), one line naming the tier and the deciding rule in your own words — `merge-gate.mjs --pr <n> --contract-only`'s JSON `door` field gives you the exact reason the gate itself used, once step 4 below has run once; quote it rather than re-deriving your own.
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
