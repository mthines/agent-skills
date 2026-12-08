---
title: Flag policy — reversibility decides which changes need a feature flag, and which may ship without one
impact: HIGH
tags: [atelier, merge, gate, flag, deployment-verify, ui, reversibility]
---

# Flag policy

A flag is a rollout tool.
Whether a change needs one, and how much caution it needs beyond that, comes down to one question: how hard is this to undo, and what does undoing it leave behind?
**Why, full triggers, globs, and worked examples:** [`scripts/merge-gate.mjs`](../scripts/merge-gate.mjs) (own comments) and [`../references/design.md`](../references/design.md).

## The doors

**Two-way** — undone by a plain revert, nothing left over (copy, style, a reorder, a refactor with the same output). Ships with no flag: add `<!-- atelier:no-flag — <class>: <why> -->` to the PR body. The class is open — any word plus an honest reason passes (`bugfix`, `copy`, `style`, `a11y`, `refactor`, `internal`, `already-flagged <flag>` are examples, not an enum; a repo narrows it with `flag_policy.classes`).

A **one-way door** is one of three tiers. The gate decides it from the file list, a migration's own content, and the author's own marker — never from the no-flag marker's class alone, and a mechanical or author-declared hit always wins over a claim of two-way:

| Tier | What it is | Ships how |
| --- | --- | --- |
| **flag-contained** | The risky behavior sits entirely behind a default-off flag (an additive migration — a new column, table, or index — counts here too). | Autonomously: merge flag-off, deploy, verify, flip the flag, verify again, auto-revert on a failed verify. |
| **outward** | An email, webhook, or other externally persisted effect; the merge is as safe as a two-way door, only the flip can't be undone. | Merges flag-off freely (a mechanical path match needs no marker); the flip needs a human (`/deployment-verify`). |
| **irreversible** | A destructive migration or data rewrite, data deletion, a breaking public API/schema change, an auth/billing/permissions change, or a removed/reshaped route. | Needs a human's recorded [`--human-verified`](#human-verified) approval before the merge, whatever flag it also carries — a flag alone is never enough. |

Mechanical signals only ever raise the tier; when more than one fires, the strictest wins.
A changed auth/billing/permissions *code path* behind a declared flag reads as flag-contained instead; a migration/data file on the same path, or any match with no declared flag, still reads as irreversible (`scripts/merge-gate.mjs`'s own comments, [`../references/design.md`](../references/design.md)).

## Large two-way doors

A diff that is honestly two-way but large (over `max_unflagged_lines`/`max_new_ui_files`) still needs the flag path, unless it carries a before/after `deployment-verify:v1` contract naming a touched span, or a fresh [human-verified](#human-verified) signal — size is a blast-radius check, not a reversibility one, so no one-way trigger of any tier is ever cleared this way.
Both limits count production UI only: a Storybook file (`*.stories.*`, or one under `.storybook/`) ships to no user, so neither its lines nor the file itself counts.

```text
✗ 200 changed lines in Header.stories.tsx + 10 in Header.tsx → "210 changed UI lines, over the limit of 150"
✓ same diff → 10 changed UI lines → no size trigger; 200 changed lines in Header.tsx alone → the trigger fires
```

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
An author-declared `atelier:one-way` hit, at any tier, always blocks the free flag-off pass a *mechanical* `outward` match alone would get — the marker exists because nothing mechanical caught it, so it still needs a flag or a human.
A removed/reshaped route is always `irreversible`; check `flag_policy.public_url_params` (`.agents/aw/atelier.yml` `stages.merge`, legacy `.agents/aw/merge.yml`) before calling a diff that drops a query or URL-state param two-way — a listed one is public API, an unlisted one is read as internal.

## What a no-flag or free-outward change still needs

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
      max_unflagged_lines: 150
      max_new_ui_files: 2
      route_globs: [...]
      always_flag: [...]
      migration_globs: [...]        # graded by content (classifyMigration() in merge-gate.mjs)
      one_way_globs: [...]          # schema/API-contract paths, always irreversible
      billing_auth_globs: [...]     # irreversible, unless a declared flag gates a code path (not a migration/data file)
      outward_globs: [...]          # ships flag-off for free, flip needs a human
      redirect_globs: [...]
      api_route_globs: [...]
      public_url_params: [...]      # human/Intake-only check — nothing mechanical reads it
      classes: [...]                # restores the closed no-flag class list
      require_flag: always          # every user-visible diff needs a flag
```

A value the gate cannot read (a negative limit, an unknown class, `require_flag` set to anything but `always`) stops it with exit 2, and it never merges on a policy it misread.

## Human-verified

A person who tested the change directly, recorded with:

```bash
S="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/state.mjs"
node "$S" --human-verified --by "<name>" --head <sha> [--note "<what you checked>"] --body-file state.md > next.md
node "$S" --upsert --pr <pr-url> --body-file next.md
```

clears every trigger and `require_flag: always`, whatever the tier — the only path an `irreversible` trigger can clear without a flag.
A hosted repo still needs the before/after `deployment-verify:v1` contract: a human's review is not Deliver's deploy watch.
Never inferred — a bot's approval, an `LGTM`, or a quiet thread changes nothing.
It goes **stale** when the head moves and the diff since then touches a UI file (`is-ui-diff.mjs`); the refusal then names the sha and why. Clear a signal that no longer applies with `--human-verified --clear`.

## Explain the door decision

`gate()`'s JSON carries a `door` field — `{ tier: "two-way" | "one-way-flag-contained" | "one-way-outward" | "one-way-irreversible" | "n/a", why: "<the gate's own reason>" }` — read off the contract half's own verdict, so it names the actual deciding rule, not a guess.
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
