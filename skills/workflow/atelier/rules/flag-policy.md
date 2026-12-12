---
title: Flag policy — which changes need a flag, a marker, or a person, as the merge gate decides
impact: HIGH
tags: [atelier, merge, gate, flag, reversibility]
---

# Flag policy

Load this file when the gate names a flag, a marker, a one-way door, or human verification in a `MERGE_GATE:` line.
A repo with `stages.merge.flags: false` reads only [No flags](#no-flags); every other section is about flags.
Flags are optional: the flag rules apply only when the PR carries a `deployment-verify:v1` flag contract or a [one-way tier](#the-one-way-tiers) needs one; `flag_policy` only tunes the defaults.
Without either, `merge-gate.mjs` asks a user-visible change for the classed no-flag marker and a non-UI change with no trigger for nothing.
A hosted repo (`release.yml` detects deploys) that also sets `stages.deliver.verify: true` adds the before/after contract to both ([What a no-flag change still needs](#what-a-no-flag-change-still-needs)).

## No flags

`stages.merge.flags: false` (set by `/atelier setup --flags no`) means the repo ships without feature flags.

- Never write a no-flag marker, a flag contract, or the word flag in the PR, the comment, or `Needs you:`.
- A change a plain revert undoes merges on its own.
- A one-way change (the gate's migration, schema, route, auth, billing, or outward triggers, or an `atelier:one-way:<tier>` marker) refuses with `MERGE_GATE: refuse — a one-way change needs a person's approval: …`.
  Record Merge `hold` (kind `policy`) with `Needs you: approve: a collaborator tests this revision and submits an approving review with atelier:verified-and-approved on its own line — then /atelier <pr-url>`.
- An opted-in hosted repo still needs the before/after contract, which names no flag.

## Two-way and one-way doors

1. **Two-way:** limited rollout risk, fully undone by a plain revert (copy, style, a reorder, a same-output refactor).
   Add `<!-- atelier:no-flag — <class>: <why> -->` to the PR body, unless its sealed intent region already says `Door: two-way — <why>`, which the gate reads as that marker.
   The class is open (`bugfix`, `copy`, `style`, `a11y`, `refactor`, `internal`, `already-flagged <flag>` are examples); `flag_policy.classes` closes it.
2. **One-way:** one of the [tiers](#the-one-way-tiers), decided from the file list, a migration's content, and the author's marker.
   A mechanical or declared hit always beats a no-flag class; the gate never reads the class then.
3. **Hard two-way triggers:** a new route or an `always_flag` path needs a flag contract, or a live [human-verified](#human-verified) signal.

## The one-way tiers

| Tier | Mechanical signal | Merge | Activation |
| --- | --- | --- | --- |
| **flag-contained** | an additive migration; an auth/billing/permissions code path behind a declared flag; `:flag-contained` marker | a flag contract plus the passing flag-off check | automatic only when verification is opted in and the contract is eligible; else a person |
| **outward** | `**/emails/**`, `**/mailers/**`, `**/webhooks/**`, `**/notifications/**`; `:outward` or bare marker | flag contract plus flag-off check, or an approval of this revision | always a person |
| **irreversible** | a destructive or unreadable migration; schema/API-contract files (`*.proto`, `openapi*`, `*.graphql`, `schema.prisma`); auth/billing data or any match with no declared flag; a removed route; `:irreversible` or an invalid marker | an approval of this revision, whatever flag it carries | a person |

Signals only raise the tier; the strictest one wins.

### Migrations, precisely

- **Additive** (`CREATE TABLE`, `ADD COLUMN`, `CREATE INDEX`, nothing destructive): flag-contained.
- **Destructive** (`DROP`, `TRUNCATE`, `DELETE FROM`, `RENAME`, `SET NOT NULL`, `UPDATE … SET`): irreversible.
- **Unknown** (unreadable, removed, or unrecognized content): irreversible, never guessed safe.
- A `.sql`, `.yml`, `.json`, or other non-code file under an auth/billing path is irreversible even behind a flag.

### Removed route

1. (a) A route file deleted or renamed with no redirect file (`next.config.*`, `vercel.json`, `_redirects`, …) touched in the PR.
2. (b) A renamed route whose dynamic segment changes shape (`[id]` → `[slug]`), even with a redirect.
3. (c) A removed or moved API route handler, named for its callers.
4. (d) A removed or renamed public URL parameter: not detected; check `flag_policy.public_url_params` yourself before calling it two-way.

## Author-declared one-way doors

```text
<!-- atelier:one-way:flag-contained — <why> -->
<!-- atelier:one-way:outward — <why> -->
<!-- atelier:one-way:irreversible — <why> -->
<!-- atelier:one-way — <why> -->        # no tier: outward
```

Every marker, no-flag included, needs a reason; one without refuses.
An unknown `:tier` refuses as irreversible, naming the suffix.

## Containment and approval

A **flag-contained** change also drafts its flag contract: `node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>`, fill `"flag": {"key": "<flag>"}` (add `"provider"`/`"cohort"` only when `release.yml` declares a provider), and leave `"reversibility"` unset.
Leave flag activation to a person unless `stages.deliver.verify: true` lets atelier step it ([`deliver.md` § Verify](./deliver.md#verify)).

1. **Flag-off check:** a GitHub Actions job `atelier/flag-off/<flag.key>` that runs the changed entry points with the production default and fails if the new behavior runs (for outward effects, the test double records zero sends).
   The full gate needs its successful run at the PR head.
2. **Approval:** an owner, member, or collaborator submits an **Approve** review on this commit with `atelier:verified-and-approved` on its own line.
   A new commit needs a fresh approval; CI, proof, and opted-in deploy verification still apply.

## Human-verified

For a two-way or hard-trigger change only; one-way tiers use [Containment and approval](#containment-and-approval).

```bash
node "$A/atelier.mjs" state --human-verified --by "<name>" --head <sha> [--note "<what you checked>"] --body-file state.md > next.md
node "$A/atelier.mjs" state --upsert --pr <pr-url> --body-file next.md
```

- Record it only when a person says by name they tested it; a bot approval, `LGTM`, or a quiet thread is not it.
- It goes stale when the head moves over a UI file; clear it with `--human-verified --clear`.
- A hosted, opted-in repo still needs the before/after contract.

## What a no-flag change still needs

| Repo | Needs | Gate |
| --- | --- | --- |
| hosted, verification opted in | the marker plus a `deployment-verify:v1` contract with no `flag` | `pass`; without the contract `refuse` |
| any other | the marker | `pass` + warning `no deploy verify runs here` |

## `flag_policy`

`stages.merge.flag_policy` in `.agents/aw/atelier.yml` (legacy: `flag_policy` in `.agents/aw/merge.yml`); keys in [`atelier.schema.json`](../atelier.schema.json): `route_globs`, `always_flag`, `migration_globs`, `one_way_globs`, `billing_auth_globs`, `outward_globs`, `redirect_globs`, `api_route_globs`, `public_url_params`, `classes`, and `require_flag: always` (every user-visible diff needs a flag).
An unreadable value exits 2.

## Explain the door decision

Quote the gate's `door` JSON (`{ tier, merge, activation, why }`) in the PR description and the state comment; never re-derive it ([intake.md](./intake.md)).

```text
✗ pick a no-flag class for a diff with a one-way trigger
✗ read an unknown :tier or unreadable migration as safe
✓ trigger hit → add the flag contract and flag-off check, or ask for an approval of this revision
✓ unsure of the tier → say so and ask a person
```
