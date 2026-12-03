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
3. **Door.** A PR someone else opened rarely carries a door marker yet, so decide it before the contract check below reads it: read the diff and its description against `rules/flag-policy.md` § Two-way and one-way doors and § The one-way tiers, and write the marker yourself — this is not a question that defaults to a human.
   A two-way door (undone by a plain revert, with nothing left over): add `<!-- atelier:no-flag — <class>: <why> -->` to the PR body if it carries neither that marker nor a flag contract yet.
   The class is open — pick any word whose reason shows a plain revert undoes the change completely; the six in `flag-policy.md` are examples, not the ones to match.
   A one-way door: never write the no-flag marker, and name its tier when you write `atelier:one-way` yourself — a bare marker with no `:tier` defaults to `outward`, so name it explicitly when you mean something stricter:
   - **Flag-contained** (the risky behavior sits entirely behind a default-off flag, with no effect until it is on — an additive migration counts here too): draft the flag contract yourself when you can tell which flag fits (`node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>`), or add `<!-- atelier:one-way:flag-contained — <why> -->` when no mechanical signal would have caught it. Atelier can ship this tier autonomously once the contract is in place (`flag-policy.md` § The one-way tiers).
   - **Outward** (an email, a webhook, or data written to another service — the merge is as safe as a two-way door, but only a human flips the flag): a mechanical match on `outward_globs` with no marker ships flag-off for free; an effect the globs would not catch (a job, a backfill, a third-party call) gets `<!-- atelier:one-way:outward — <why> -->` instead — writing it still requires a flag or the no-flag path's own scrutiny, it never grants the free mechanical pass.
   - **Irreversible** (a destructive migration or data rewrite, data deletion, a breaking public API/schema change, or an auth/billing/permissions change): never write the no-flag marker and never draft a flag contract as the whole fix — add `<!-- atelier:one-way:irreversible — <why> -->` when no mechanical signal would catch it, or leave it for the contract check below; this tier needs a human's recorded `--human-verified` approval before the merge, whatever flag it also carries (`flag-policy.md` § Human-verified).
   A removed or reshaped route is its own irreversible door (`flag-policy.md` § Removed route): check `.agents/aw/merge.yml` → `flag_policy.public_url_params` before writing a two-way marker on a diff that drops a query or URL-state parameter — a listed one is public API and a one-way door, an unlisted one is read as internal and stays two-way; say which you assumed in the reason.
   A large but otherwise two-way diff (over `max_unflagged_lines` or `max_new_ui_files`, no other trigger hit) still needs a flag unless the PR already carries a before/after contract naming a touched span, or a fresh `--human-verified` signal (`flag-policy.md` § Large two-way doors) — write the no-flag marker only once one of those two exists, never in anticipation of adding one later.
   Genuinely unclear which door — or which tier of one-way door — this is, from the diff and its description alone → Build `hold`, reason `intake: door unclear`, `Needs you: say whether <the change> is undone by a plain revert with nothing left over, is flag-contained, reaches outward, or is irreversible (rules/flag-policy.md), then re-run /atelier <pr-url>`.
   Never guess a looser tier to avoid the flag or approval path, and never skip this step because the mechanical signals in the contract check "would catch it anyway" — they catch a wrong guess, they do not replace an honest one, and a PR with neither marker nor contract still refuses at the next step until one is there.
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
