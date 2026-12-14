---
title: From session — capture intent and adopt completed work
impact: HIGH
tags: [atelier, session, intent, adoption]
---

# From session

## Select route

Before choosing Build, select the first matching route from the user's invocation, the conversation, and the checkout:

| Condition | Route |
| --- | --- |
| Sole `init`, `setup`, or `flow`, first argument `review <pr>`, or a supplied PR reference | `command` or `existing`: keep that route; combining it with `--from-session` asks which route the user means. `init a new client` and `setup SSO` are implementation requests, not commands. |
| Explicit `--from-session` | `session`: adopt completed work; a conflicting new implementation request asks which route the user means. |
| The user requests new or unfinished implementation, even alongside completed work | `build`: run the configured builder for the requested implementation. |
| No positional request (bare `/atelier` or run options only), or a request to finish, review, or merge work from this session; the initial implementation is complete; one intended change is identifiable from accepted conversation requirements or existing sealed intent, and matching local changes or branch commits are present | `session`: adopt that change; remaining tests, review, and gates do not require another initial Build. |
| No identifiable completed change or implementation request, multiple possible changes, or missing/conflicting requirements | `ask`: ask which work or requirement the user means; under `--unattended`, report the blocking question and stop. |

A dirty checkout alone never establishes session ownership or completion; preserve unrelated edits.
Read the conversation and inspect the matching diff or branch commits before selecting automatic adoption, including when the working tree is clean.

```text
✓ implementation complete → /atelier → adopt the identified change
✓ "Run the remaining eval, then merge using atelier if it passes" → adopt, run the eval and normal gates
✗ unrelated dirty files → /atelier → assume they are completed session work
✓ export complete → /atelier Add SSO → Build SSO, preserve the export
```

## Enter adoption

Run this route when [Select route](#select-route) chooses `session`, automatically or with the explicit `--from-session` override.
Keep the checkout and its changes; do not invoke the configured builder for the initial implementation or change `adapters.build`.
Announce which completed change you are adopting.
When selected automatically and the current skill invocation lacks `--from-session`, re-enter once with `Skill("atelier", "--from-session <run options>")` (Amp: `name: atelier`, `arguments: --from-session <run options>`), so the Claude hook observes the selected route.
Carry forward run options and user-imposed limits, never positional continuation text; capture that text's requirements in intent instead.
The flag composes with run options such as `--ticket`, `--unattended`, and `--stop-before merge`, but not with a positional request, PR reference, `init`, `setup`, `flow`, or `review`.
For an incompatible invocation, ask the user to choose the session route or the other route; under `--unattended`, report the conflict and stop.

```text
✓ /atelier --from-session --stop-before merge
✓ completed export → /atelier → Skill("atelier", "--from-session") → capture intent
✗ Skill("atelier", "--from-session Merge the finished export")   # drop continuation text
✗ /atelier --from-session Add SSO   # a new request belongs to Build
```

## Capture intent

Read the conversation's original goal, accepted requirements, constraints, and later user corrections before inspecting implementation details.
An assistant's proposal counts only when the user accepted it; a later correction replaces the earlier requirement.
Use the diff to locate affected surfaces and check coverage, never as the sole source of expected behavior.
Choose the first matching action:

| Condition | Action |
| --- | --- |
| Sealed intent already exists for this change | `reuse`: keep its rows, IDs, and proof methods; a conflicting user correction needs an explicit amendment or the user's reseal authorization, never silent replacement. |
| The conversation establishes the outcome and leaves no conflicting requirement unresolved | `capture`: write `.agent/<branch>/intent.md` through the `intent` skill, including its task profiles, and seal new criteria with `--after-build`. |
| The goal is missing after compaction, only implementation/diff evidence remains, or requirements conflict | `ask`: show the missing decision and ask for confirmation before sealing or creating a PR; under `--unattended`, report the blocking question and stop. |

Name the conversation requirements each criterion covers when presenting the captured intent.
Capture user prohibitions as criteria for behavior that must remain absent; exclude only the rejected feature, not the prohibition itself.
Do not add features inferred from the implementation, claim retrospective red/green proof, or replace an unavailable requirement with what the code currently does.

```text
✓ user: "Export filtered rows"; later: "CSV only" → CSV contains only the filtered rows
✓ user: "Return data; do not send messages" → criterion requires returned data with no message sent
✗ user: "Do not send messages" → "delivery is out of scope, so no criterion covers it"
✗ diff exports every row → criterion says "CSV contains every row"
✓ sealed AC expects filtered rows, code exports all rows → preserve AC; verification finds the defect
✗ goal lost after compaction → seal a summary of the diff as the user's intent
```

## Adopt and continue

1. Run [Step 0](./step0.md) items 1–2 to resolve paths and GitHub access.
   Discover existing PR state before running preflight, which resets the journal for a new run.
2. Inspect the branch's changes against its target base and look up its PR with `gh pr view --json url,state,author,body,headRefName,headRefOid` (use the GitHub access path Step 0 resolved).
   No changes and no open PR → stop and report that there is no completed work to adopt.
   A merged or closed PR → stop and ask which work the user means.
   An open PR → apply Step 0's author guard and fetch its Atelier state before editing its body.
   An existing Build result → continue through ordinary Step 0 with that PR URL, including preflight `--pr <pr-url>`, then resume from its state instead of recapturing criteria or recreating the PR.
   This includes an `intake:` hold with Build flag `from-session`, which resumes Intake and keeps its source.
3. Read any intent in the open PR and local intent file, then apply [Capture intent](#capture-intent).
   Resolve differing sealed contracts through the `intent` skill; never pick whichever contract the implementation passes.
   When only the PR holds the sealed region, copy it verbatim, including its seal, to `.agent/<branch>/intent.md` for the local check; never reseal it as newly captured intent.
   Run `intent.mjs --check --body-file .agent/<branch>/intent.md --since <base>` and seal new criteria with `--seal --after-build`.
   Run Step 0 items 3–4 with the captured goal as the request and `preflight.mjs --from-session`, without `--pr`.
   Skip Before Build: no builder starts here.
   The normal preflight rules still stop on a gap that makes a stated criterion unprovable.
4. With no PR, run `Skill("create-pr", "--no-post-review")`.
   With an open PR and no prior Atelier Build, run `Skill("create-pr", "--existing <pr-url>")`.
   Before either call, follow the repo's branch and commit workflow to put the completed session changes on a PR branch; preserve unrelated edits and never push the target base branch.
   These calls publish the criteria and test evidence; Ready owns the review and runtime proof.
   Do not pass `--merge` to create-pr or run `aw-verify run` here.
5. Fetch the state, or initialize and upsert its placeholder when none exists, then record adoption through the normal [record/upsert sequence](./stages.md#record-every-decision):

   ```bash
   node "$A/atelier.mjs" state --record --stage build --decision skipped --from-session \
     --pr <pr-url> --head <live-head> --preflight "<PREFLIGHT line>" --reason "create-pr completed" --body-file state.md > next.md \
     && node "$A/atelier.mjs" state --upsert --pr <pr-url> --body-file next.md && mv next.md state.md
   ```

   The script requires this run's session-adoption journal, binds it to this PR, and records `adopted from session` with flag `from-session`.
   Never substitute `existing PR` or manufacture a builder hand-back.
   Link the ticket to the PR when one was selected.
6. Run [Intake](./intake.md) for risk classification, the contract-only gate, and the forecast, then continue with `atelier.mjs next` and normal Ready, Merge, and Deliver.
   Keep the adoption flag when Intake holds or re-records Build; on an Intake resume, record the skipped baseline with `--from-session`, not `existing PR`.
   Resume later with `/atelier <pr-url>`; no conversation is needed once the sealed criteria are published.
   Review, CI, configured proof, and the merge gate remain mandatory; `--from-session` waives none of them.

```text
✗ create-pr → Build skipped "existing PR" → merge
✓ capture conversation → seal --after-build → create-pr → record adoption → Intake → Ready → merge gate
```
