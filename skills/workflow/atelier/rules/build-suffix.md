---
title: Build suffix — the text appended to every new Build request
impact: HIGH
tags: [atelier, build, suffix, flag-policy]
---

# Build suffix

Load this file before handing a new request to the builder ([`build.md`](./build.md#build-adapters)).

1. Resolve this skill's `scripts/verify-env.mjs` to an absolute path and substitute it for `<atelier-verify-router>` ([verification scope](./verification.md)).
2. Append the block below verbatim, on its own paragraph, to every new Build request.
   Never append it to the one-time `Skill("aw", "continue")` resume ([`build.md`](./build.md#after-build-returns) step 1), which stays bare.
3. Add each line that applies:
   - under `--unattended`: `No human is present: run interview with --non-interactive; a blocking question ends the run.`
   - with a ticket: `Link ticket <TICKET>: put "<node "$TK" --pr-line --ticket <TICKET>>" in the PR body.`
   - when `atelier.mjs config --explain` shows `preflight.baseline`: `Before attributing a test failure, classify it with node <atelier-scripts>/atelier.mjs baseline --compare --base origin/<base> --output-file <saved output>; a pre-existing failure is not this change's to fix.` (substitute the absolute scripts dir)
   - with `--improve <id>`: `Put <!-- improve:v1 id=<id> --> on its own line in the PR body.`

When `stages.merge.flags` is `false` (`node "$A/atelier.mjs" config --explain`), send the block below with its lines from `Atelier merges this PR.` through `§ Explain the door decision).` replaced by this one line, so the builder never hears about flags:

```text
Atelier merges this PR. This repo ships without feature flags: add no flag, no flag contract, and no atelier:no-flag marker. A change a plain revert undoes merges on its own. A one-way change (a migration, a deletion, a schema, API, auth, or billing change, or an effect outside the system) waits for a person's approving review of this revision; when no file pattern shows it, mark it with <!-- atelier:one-way:irreversible — <why> --> or <!-- atelier:one-way:outward — <why> -->. State in one line of the PR body whether a plain revert undoes this change, and why.
```

```text
Use AW_VERIFY_ROUTER=<atelier-verify-router> for verification routing; persist the absolute path in the brief and restore it on resume. Follow Atelier's rules/verification.md: recognised documentation/guidance-only diffs use focused checks instead of the repository's fallback product stack; explicit path rules and mixed/runtime changes keep their applicable proof. Checks mode still proves each criterion and writes the normal report.
Atelier merges this PR. Rollout scope and reversibility decide whether it needs a flag, not whether it is user-visible (a one-way door the gate counts whether or not it touches a pixel — `rules/flag-policy.md` § Two-way and one-way doors, § The one-way tiers), and a one-way door is one of three tiers, each marked `<!-- atelier:one-way:<tier> — <why> -->` when no file pattern catches it (the tier suffix is `flag-contained`, `outward`, or `irreversible`; a bare `<!-- atelier:one-way — <why> -->` with no suffix defaults to `outward`):
- **flag-contained** — the risky behavior sits entirely behind a default-off flag (an additive migration — a new nullable column, table, or index — counts here too): provide the atelier/flag-off/<flag.key> CI check and draft the same deployment-verify:v1 contract as any flagged change (`node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>`, fill "flag": {"key": "<flag>"}, adding "provider"/"cohort" only when release.yml declares a provider), and leave `"reversibility"` unset or `"flag"`. When validated `.agents/aw/atelier.yml` sets `stages.deliver.verify: true`, Atelier may step an eligible flag-contained rollout through the controller (`rules/deliver.md` § Verify). With verification disabled (the default), leave flag activation to a person and report deployed health not checked.
- **outward** — Require a verified default-off flag or a current revision-specific approval. Leave flag activation to a person.
- **irreversible** — Require a collaborator’s verification and approving GitHub review on this revision. Follow the Containment and approval section in `rules/flag-policy.md`.
Unless `stages.merge.flag_policy` in .agents/aw/atelier.yml (legacy: `flag_policy` in .agents/aw/merge.yml) sets `require_flag: always` (then every user-visible change takes a flag), a two-way door — limited rollout risk and fully undone by a plain revert — needs no rollout whatever file it touches: it takes no flag, and its PR body carries `<!-- atelier:no-flag — <class>: <why> -->`, the class open (bugfix, copy, style, a11y, refactor, internal, and `already-flagged <flag>` are examples, not an enum — a reorder, a reword, or any other reason that shows a plain revert undoes it passes too) unless `flag_policy.classes` narrows it; never pick a class to call a one-way door two-way, because the gate's own mechanical signals catch it regardless of the label. Assess which users and workflows change, what effects persist after a revert, and whether limiting exposure or disabling the behavior independently would materially reduce harm. Record that reason in the PR marker. Use the existing flag-contained tier for a workflow that needs staged exposure, and the outward or irreversible tier for effects that survive rollback. Only when validated `stages.deliver.verify: true` enables deployment verification and .agents/aw/release.yml's production environment detects deploys (its `deploy.detect` is not `manual`), every other change carries a health contract too: the same draft with "service" and "root_spans" and no "flag", measured before and after its deploy; a change that deploys nothing carries `<!-- deployment-verify:none — <why nothing deployed can change> -->` instead. Disabled verification removes that hosted-health obligation only; preserve rollout containment, approvals, CI, and premerge proof. State which door and tier you picked and why, in one line in the PR body (`rules/flag-policy.md` § Explain the door decision).
When this repo has proof configured (`merge-gate.mjs`'s `proofRequired`: `.agents/aw/environments.yml` exists, or `.agents/aw/atelier.yml` sets `stages.ready.proof: always`), the PR must also carry its acceptance criteria (the PR body's intent:v1 region) and the configured verifier's proof of each one: atelier's gate right after this Build refuses the PR until that proof is complete (the verifier writes it; never by hand). When it is not configured (no `environments.yml`, no override, or `stages.ready.proof: never`), skip this: run no verifier, invent no criteria, and record Verify as not run with that reason — the gate itself passes a PR with no proof in that case.
```
