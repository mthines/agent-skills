---
title: Flag policy — rollout scope and reversibility decide which changes need a feature flag, and which may ship without one
impact: HIGH
tags: [atelier, merge, gate, flag, deployment-verify, ui, reversibility]
---

# Flag policy

A flag is a rollout tool.
Consider who experiences the change, how a failed rollout would affect them, and what a revert would undo.
**Why, full triggers, globs, and worked examples:** [`scripts/merge-gate.mjs`](../scripts/merge-gate.mjs) (own comments) and [`../references/design.md`](../references/design.md).

## The doors

**Two-way** — limited rollout risk and fully undone by a plain revert (copy, style, a reorder, a refactor with the same output). Ships with no flag: add `<!-- atelier:no-flag — <class>: <why> -->` to the PR body. The class is open — any word plus an honest reason passes (`bugfix`, `copy`, `style`, `a11y`, `refactor`, `internal`, `already-flagged <flag>` are examples, not an enum; a repo narrows it with `flag_policy.classes`).

A **one-way door** is one of three tiers. The gate decides it from the file list, a migration's own content, and the author's own marker — never from the no-flag marker's class alone, and a mechanical or author-declared hit always wins over a claim of two-way:

| Tier | What it is | Ships how |
| --- | --- | --- |
| **flag-contained** | The risky behavior sits entirely behind a default-off flag (an additive migration — a new column, table, or index — counts here too). | Merge flag-off with proven containment. With validated `stages.deliver.verify: true`, eligible rollouts verify, activate, verify again and auto-revert on failure. Otherwise a person authorizes activation; deployed health remains unchecked. |
| **outward** | Email, webhooks, or externally persisted effects. | Merge with proven flag-off containment or explicit approval of this revision. A person authorizes activation. |
| **irreversible** | Destructive migrations, deletion, or breaking public contracts. | A person verifies and approves this revision before Atelier can merge. |

Mechanical signals only ever raise the tier; when more than one fires, the strictest wins.

A flag system is optional: `adapters.rollout` is `none` unless the repo sets it or sets `stages.deliver.verify: true` (then `deployment-verify`).
With `none`, a two-way change ships with its no-flag marker, and a one-way change holds for the person the table names; atelier never asks a repo to add flags.
A changed auth/billing/permissions *code path* behind a declared flag reads as flag-contained instead; a migration/data file on the same path, or any match with no declared flag, still reads as irreversible (`scripts/merge-gate.mjs`'s own comments, [`../references/design.md`](../references/design.md)).

## Containment and approval

For an autonomous flagged merge, the repository supplies a GitHub Actions job named `atelier/flag-off/<flag.key>`. Its test must check the intended production configuration (including overrides), exercise the changed entry points with that default, and fail if the new behavior runs. For an outward effect, assert that the receiving test double recorded zero sends or writes. The full merge gate requires a unique successful run for that flag at the current PR head. Early and contract-only checks only assess readiness for verification.

For an uncontained outward effect or an irreversible change, an owner, member, or collaborator verifies the exact revision and submits an **Approve** review with `atelier:verified-and-approved` on its own line. The gate reads the reviewer's latest opinion and reviewed commit from GitHub. A new commit requires fresh approval. Opted-in deployment verification, CI, and other merge requirements still apply. Approving an uncontained effect authorizes what will happen on deploy. A separate flag flip for an outward effect requires a person's decision.

## Rollout scope

Assess which users and workflows change, what effects persist after a revert, and whether limiting exposure or disabling the behavior independently would materially reduce harm. Record that reason in the PR marker. Use the existing flag-contained tier for a workflow that needs staged exposure, and the outward or irreversible tier for effects that survive rollback.

A layout-only refactor can span hundreds of lines and several components and still ship with a reasoned no-flag marker. A one-line change enabling notifications for every workspace needs an outward declaration because recipients keep messages already sent. The gate reports production UI lines and new UI files as review context.

## The markers

```text
<!-- atelier:no-flag — <class>: <why> -->                    # claims two-way
<!-- atelier:no-flag — already-flagged <flag>: <why> -->
<!-- atelier:one-way:flag-contained — <why> -->               # declares a tier no file pattern would catch
<!-- atelier:one-way:outward — <why> -->
<!-- atelier:one-way:irreversible — <why> -->
<!-- atelier:one-way — <why> -->                              # no :tier: defaults to outward
```

Both need a reason; a marker with none refuses, naming that as the problem.
An unrecognized `:tier` is invalid and reads as the strictest tier (`irreversible`), naming the bad suffix.
Declared and mechanically detected effects follow the same tier rules.
A removed/reshaped route is always `irreversible`; check `flag_policy.public_url_params` (`.agents/aw/atelier.yml` `stages.merge`, legacy `.agents/aw/merge.yml`) before calling a diff that drops a query or URL-state param two-way — a listed one is public API, an unlisted one is read as internal.

## What a no-flag change still needs

The hosted requirements in this table apply only with `stages.deliver.verify: true` in `.agents/aw/atelier.yml`.
Without that opt-in, the marker suffices for a reversible change with no rollout trigger; deployed health remains unchecked.

| Repo | Needs | Gate decision |
| --- | --- | --- |
| hosted (`release.yml` detects production deploys) | the marker, plus the same before/after `deployment-verify:v1` contract (no `flag`) a non-UI change carries | `pass`; Deliver watches the deploy |
| hosted | the marker without that contract | `refuse`, asking for it |
| not hosted | the marker | `pass` + a warning that nothing watches the change |

A flag contract always wins over the marker — except when the diff's hard triggers are `irreversible`, where a flag alone is never enough.

## `flag_policy`

The gate reads `stages.merge.flag_policy` from `.agents/aw/atelier.yml` ([`../atelier.schema.json`](../atelier.schema.json) describes every key); while `atelier.yml` is missing or sets no `stages.merge.flag_policy`, the same keys under `flag_policy:` in the legacy `.agents/aw/merge.yml`.

```yaml
# .agents/aw/atelier.yml — every key optional; a missing key means the defaults in merge-gate.mjs.
stages:
  merge:
    flag_policy:
      route_globs: [...]
      always_flag: [...]
      migration_globs: [...]        # graded by content (classifyMigration() in merge-gate.mjs)
      one_way_globs: [...]          # schema/API-contract paths, always irreversible
      billing_auth_globs: [...]     # irreversible, unless a declared flag gates a code path (not a migration/data file)
      outward_globs: [...]          # containment or explicit approval; human activation
      redirect_globs: [...]
      api_route_globs: [...]
      public_url_params: [...]      # human/Intake-only check — nothing mechanical reads it
      classes: [...]                # restores the closed no-flag class list
      require_flag: always          # every user-visible diff needs a flag
```

A value the gate cannot read (an unknown class, `require_flag` set to anything but `always`) stops it with exit 2, and it never merges on a policy it misread.

## Human-verified

A person who tested the change directly, recorded with:

```bash
S="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/state.mjs"
node "$S" --human-verified --by "<name>" --head <sha> [--note "<what you checked>"] --body-file state.md > next.md
node "$S" --upsert --pr <pr-url> --body-file next.md
```

records direct testing for an ordinary reversible change. Flag-contained, outward and irreversible changes follow the containment and approval rules above.
A hosted repo that opted into deployment verification still needs the before/after `deployment-verify:v1` contract: a human's review is not Deliver's deploy watch.
Never inferred — a bot's approval, an `LGTM`, or a quiet thread changes nothing.
It goes **stale** when the head moves and the diff since then touches a UI file (`is-ui-diff.mjs`); the refusal then names the sha and why. Clear a signal that no longer applies with `--human-verified --clear`.

## Explain the door decision

`gate()`'s JSON carries a `door` field — `{ tier: "two-way" | "one-way-flag-contained" | "one-way-outward" | "one-way-irreversible" | "n/a", merge, activation, why: "<the gate's own reason>" }` — read off the contract half's own verdict, so it names the actual deciding rule, not a guess.
Quote it (never re-derive your own) in the PR description and the atelier state comment, so a reader sees why a change shipped the way it did ([`intake.md`](./intake.md) writes it for an existing PR).

## Never

```text
✗ pick a class so a flag is not needed, on a diff the triggers already flagged   # the gate ignores the marker
✗ assume a non-UI diff is free of scrutiny — a migration or always-flag path is one-way whether or not it touches a pixel
✗ assume a flag makes any tier safe to auto-step — only flag-contained gets Atelier's own stepping controller
✗ read an unrecognized :tier, or a migration the gate could not classify, as safe — both default to the strictest tier
✓ trigger hit → add the flag and the flag contract, or ask a human to change flag_policy
✓ not sure which door or tier → say so and ask a human, rather than guessing a lenient one
```
