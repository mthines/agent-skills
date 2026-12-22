---
title: Intake — criteria and contract for a PR atelier did not build
impact: HIGH
tags: [atelier, intake, criteria, contract, existing-pr]
---

# Intake

Run Intake once on a PR atelier did not build, right after the Build `skipped` baseline and before Ready.
For a Build flagged `from-session`, retain that source on holds and re-record its skipped baseline with `--from-session`; never replace it with `existing PR`.
It reads state each time, so a re-run repeats nothing done and keeps no checkpoint.
**Why:** a skipped Build never ran the early gate, so the review had no criteria and a missing contract surfaced only as a terminal `refuse` at Merge.

1. **Criteria.** `node "${INTENT_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs" --check --pr <pr-url>`.
   An `intent:v1` region already on the PR is kept as is; continue.
   `INTENT: invalid — no intent region …` → publish the region per the `intent` skill (§ Write the region), through the configured verifier's criteria step when it has one ([`verification.md`](./verification.md#who-verifies)), sourcing rows from the PR description, its ticket, or the author.
2. **Unconfirmed criteria.** Rows derived from the diff alone (`INTENT: derived`, or nothing but the diff to source them) → Build `hold`, reason `intake: criteria derived from the diff alone`, `Needs you: confirm or edit the AC rows on <pr-url> (or ask the author what it should do), then re-run /atelier <pr-url>`.
   Only the user's `--accept-gaps` continues; the Build reason then carries `accepted: unconfirmed criteria (user)`.
3. **Door.** With `stages.merge.flags: false`, write no marker; mark only a one-way change no file pattern catches, with `<!-- atelier:one-way:irreversible|outward — <why> -->` ([No flags](./flag-policy.md#no-flags)), and skip to step 4.
   Otherwise decide the door from the diff with [flag policy § Two-way and one-way doors](./flag-policy.md#two-way-and-one-way-doors) and write the marker yourself; never default to a human.

   | Door | Write |
   | --- | --- |
   | two-way (limited rollout risk, a plain revert undoes it completely) | `<!-- atelier:no-flag — <class>: <why> -->`, unless it or a flag contract exists; the class is open |
   | one-way | `<!-- atelier:one-way:flag-contained\|outward\|irreversible — <why> -->`, never `no-flag`; for `flag-contained`, draft the contract with `node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>` when you can tell which flag fits ([containment and approval](./flag-policy.md#containment-and-approval)) |

   A removed or reshaped route is always irreversible.
   A dropped query or URL-state parameter listed in `flag_policy.public_url_params` (`.agents/aw/atelier.yml` `stages.merge`) is public API; unlisted stays two-way.
   Never pick a looser tier to avoid a flag or an approval.
   Door or tier unclear from the diff and description → Build `hold`, reason `intake: door unclear`, `Needs you: say whether <the change> is undone by a plain revert with nothing left over, is flag-contained, reaches outward, or is irreversible (rules/flag-policy.md), then re-run /atelier <pr-url>`.
   Write one line in the PR description naming the tier, quoting the gate JSON's `door` reason once step 4 has run.
4. **Contract.** `node "$A/atelier.mjs" gate --pr <pr-url> --contract-only`.
   Exit 0 → continue.
   `refused_by: rollback` (an existing PR with a destructive migration and no tested plan) → Build `hold`, reason `intake: rollback plan missing`, `Needs you: draft the rollback plan and publish it (rules/rollback.md), then re-run /atelier <pr-url>`; never write the plan for the author.
   Exit 1 otherwise → hand the builder the `MERGE_GATE:` and how-to lines once, as [Build step 4](./build.md#checklist) does, then run the gate again; a second exit 1 → Build `refuse`, reason = the `MERGE_GATE:` line.
   Exit 2 → Build `failed`, reason = its stderr.
5. **Forecast.** `node "$A/atelier.mjs" forecast --pr <pr-url>`; append its `FORECAST:` line to the Build `skipped` reason as [Build step 4](./build.md#checklist) does. It never holds Intake.

A resumed Build `hold` whose reason starts `intake:` re-runs Intake and records Build `skipped` with its original source (`--from-session`, otherwise reason `existing PR`) once the criteria are confirmed, the door is settled, or `--accept-gaps` is given; it never rebuilds the PR.

```text
✗ INTENT: diff only → continue                                         # the criteria restate the code
✓ INTENT: diff only → Build hold "intake: criteria derived from the diff alone"
✗ a migration PR labelled "internal cleanup" → write no-flag because nobody asked for a flag
✓ a migration PR labelled "internal cleanup" → never no-flag; draft a contract, or let step 4 send it to the builder
```
