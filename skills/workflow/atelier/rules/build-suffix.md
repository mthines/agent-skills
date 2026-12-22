---
title: Build suffix — the text appended to every new Build request
impact: HIGH
tags: [atelier, build, suffix, flag-policy]
---

# Build suffix

Load this file before handing a new request to the builder ([`build.md`](./build.md#build-adapters)).

1. Append the block below verbatim, on its own paragraph, to every new Build request.
   Never append it to the one-time `Skill("aw", "continue")` resume ([`build.md`](./build.md#after-build-returns) step 1), which stays bare.
2. Add each line that applies:
   - when the request changes a database schema or data (a migration, a backfill): `This change may need a rollback plan: before the first source edit, read atelier's rules/rollback.md. Draft it as JSON in .agent/<branch>/rollback.md, try it with node <atelier-scripts>/atelier.mjs rollback --run --draft .agent/<branch>/rollback.md --head <sha>, and once the PR exists run rollback --publish --pr <url> --draft <file>, push, then rollback --run --pr <url> --head <sha>. A destructive migration is refused without a tested plan; an additive-only one needs none.` (substitute the absolute scripts dir)
   - for new work: `Before edits in the builder checkout, compare df -Pk . with the install and proof space budget, and run git push --dry-run --porcelain origin HEAD:refs/heads/<feature-branch> against the actual push target. Resolve insufficient space or denied access first, or stop with the exact prerequisite. A dry run does not prove server hooks will accept the push.`
   - under `--unattended`: `No human is present: run interview with --non-interactive; a blocking question ends the run.`
   - with a ticket: `Link ticket <TICKET>: put "<node "$TK" --pr-line --ticket <TICKET> [--part]>" in the PR body.`, adding `--part` when the request is one item of the ticket's work (one reply of a feedback thread), so merging it does not close the ticket.
   - when `atelier.mjs config --explain` shows `preflight.baseline`: `Before attributing a test failure, classify it with node <atelier-scripts>/atelier.mjs baseline --compare --base origin/<base> --output-file <saved output>; a pre-existing failure is not this change's to fix.` (substitute the absolute scripts dir)
   - with `--improve <id>`: `Put <!-- improve:v1 id=<id> --> on its own line in the PR body.`
   - when `stages.merge.flag_policy.require_flag` is `always`: `Every user-visible change takes a flag: follow atelier's rules/flag-policy.md § Containment and approval.`
   - when `stages.deliver.verify` is `true` and `release.yml`'s production `deploy.detect` is not `manual`: `Draft a deployment-verify:v1 contract with "service" and "root_spans" and no "flag" (node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>), or, when nothing deployed can change, put <!-- deployment-verify:none — <why> --> in the PR body.`

When `stages.merge.flags` is `false` (`node "$A/atelier.mjs" config --explain`), replace the block's first three lines with this one, so the builder never hears about flags:

```text
Atelier merges this PR. This repo ships without feature flags: add no flag and no flag contract. State the door once: as the intent region's Door: line when the PR carries one, else as the PR-body marker <!-- atelier:no-flag — two-way: <why> --> or <!-- atelier:one-way:<irreversible|outward> — <why> -->. Two-way means a plain revert undoes it; one-way is for a migration, a deletion, a schema, API, auth, or billing change, or an effect outside the system, which waits for a person's approving review of this revision.
```

```text
Atelier merges this PR. Decide its door by reversibility, never by whether it is user-visible, and state it once, where the merge gate reads it: as the intent region's Door: line when the PR carries one (then write no marker beside it), else as the PR-body marker <!-- atelier:no-flag — two-way: <why> --> or <!-- atelier:one-way:<tier> — <why> -->:
- `Door: two-way — <why a plain revert undoes it>`: no flag and nothing else; never call a one-way change two-way, because the gate's file signals catch it anyway.
- `Door: one-way:<flag-contained|outward|irreversible> — <why>` for a migration, a deletion, a schema, API, auth, or billing change, or an effect outside the system: before the first source edit, read atelier's rules/flag-policy.md § The one-way tiers and § Containment and approval, and do what your tier requires.
When this repo has proof configured (`.agents/aw/environments.yml` exists, or `.agents/aw/atelier.yml` sets `stages.ready.proof: always`), the PR carries its acceptance criteria and their proof: follow the intent skill (Skill("intent")) — write and seal the criteria in .agent/<branch>/intent.md before building, covering every task profile intent.mjs --check --since origin/<base> names; build until intent.mjs --run passes; then intent.mjs --publish --pr <url> and intent.mjs --run --write --pr <url>. Atelier's gate after this Build refuses the PR until that proof is complete. When a sealed test row proves wrong for a small reason the code shows (its checker flags a path the repo already owns, its command needs a flag), fix the instrument with intent.mjs --amend --max-door <value of node atelier.mjs config --amend> per the intent skill's "Amend a sealed test row", not by stopping; past its limits, stop with Needs you: decide. When proof is not configured, run no verifier and invent no criteria.
```
