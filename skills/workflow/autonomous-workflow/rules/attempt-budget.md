---
title: Durable attempt budget
impact: HIGH
tags: [budget, resume, compaction]
---

# Attempt budget

## Before starting or resuming work

On Lite and Full, read the current `.agent/{branch}/plan.md` before execution, after compaction or handoff, and before each new attempt.
Keep Micro's existing fast-check path unchanged.
Treat `turn_cap` as a workflow-attempt allowance, not a count of model turns, tool calls, tokens, or elapsed time.
An attempt is one named investigation or change followed by its verification result; a repair after that result starts another attempt, even on the same slice.
Polling a running check, collecting its result, cleanup, and reporting do not start attempts.

1. Initialize only a new, unstarted plan with `attempts_started: 0` and `active_attempt: null`.
   Keep the existing `turn_cap` defaults: Lite 12, Full 30.
2. Validate the checkpoint: `turn_cap` is a positive integer, `attempts_started` is a nonnegative integer no greater than the cap, and `active_attempt` is either null or a nonempty description with `attempts_started > 0`.
   Missing, malformed, or contradicted state in an existing run is unknown usage: print `BLOCKED: AW budget unknown`, preserve the file, and ask the user for a remaining allowance.
   Never infer zero from a missing field or from a new context window.
3. If `active_attempt` names unfinished work, inspect its files and check results and resume that attempt without incrementing, including at the cap.
   If its result already exists, record that result under `## Turn Cap` and clear `active_attempt` in the same edit; do not rerun the work just because completion was not recorded.
   A failed result closes the attempt too; the next repair needs step 4.
4. Before a new attempt, if `attempts_started == turn_cap`, print `BLOCKED: AW budget exhausted (<used>/<cap>)` and ask for additional attempts.
   Otherwise, increment `attempts_started` and set `active_attempt` to the named outcome in one edit, save and reread it, then begin the work.
   When its verification returns, record the attempt number and result under `## Turn Cap` and clear `active_attempt` in one edit.
   Keep only the latest result there; put any longer evidence in the existing progress record.
5. Preserve all three fields and the latest result during plan regeneration, re-sealing, tier changes, and follow-ups on the same plan.
   Only an explicit user allowance changes the cap: with known usage, add the allowance to `turn_cap` without resetting `attempts_started`.
   With unknown usage, record the user's allowance and that prior usage remains unknown under `## Turn Cap`, then start a new accounting period at zero with that allowance as the cap.
   A bare `continue`, `--retry`, or instruction to finish is not an allowance.

The AW executor is the only checkpoint writer; helpers report their result to it and never edit these fields.
Pass a bounded outcome to a helper, rather than handing it the remaining budget for its own repair loop.
Companion retry caps still apply and grant no extra AW attempts.
At the cap, finish the already-started attempt and cleanup/reporting, but launch no new investigation, change, or repair.
This checkpoint relies on the executor following the skill; it is not a harness-enforced spending limit.

```yaml
# Before beginning the last allowed attempt.
turn_cap: 12
attempts_started: 12
active_attempt: "Reject an expired token and verify no row is written."
```

```text
Wrong: resume 11/12 → reset to 0 → repair until checks pass.
Right: resume 11/12 with active_attempt null → save 12/12 and outcome → work → record failure and clear → block before repair 13.
Wrong: compact during attempt 12 → charge attempt 13, or keep repairing inside attempt 12.
Right: resume attempt 12 → collect its check result → close attempt → request an allowance if a repair is needed.
Wrong: regenerate plan version 3 → apply the template's zero counter.
Right: regenerate plan version 3 → preserve usage, active attempt, cap, and latest result.
Wrong: old plan has no counter → assume zero.
Right: report unknown usage → user grants 3 remaining attempts → record unknown prior usage and authorization → start a 3-attempt accounting period.
```
