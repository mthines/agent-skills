---
title: Flag policy — reversibility decides which changes need a feature flag, and which may ship without one
impact: HIGH
tags: [atelier, merge, gate, flag, deployment-verify, ui, reversibility]
---

# Flag policy

A flag is a rollout tool.
A change that has nothing to roll out does not need one, and a registry full of flags nobody will ever flip is its own cost.
Whether a change needs one, and how much caution it needs beyond that, comes down to one question: how hard is this to undo, and what does undoing it leave behind?
**Why:** [`../references/design.md` § The merge gate](../references/design.md#the-merge-gate).

## Contents

- [Two-way and one-way doors](#two-way-and-one-way-doors)
- [The one-way tiers](#the-one-way-tiers)
- [Author-declared one-way doors](#author-declared-one-way-doors)
- [Large two-way doors](#large-two-way-doors)
- [Hard triggers](#hard-triggers)
- [Migrations, precisely](#migrations-precisely)
- [The no-flag marker](#the-no-flag-marker)
- [What a no-flag change still needs](#what-a-no-flag-change-still-needs)
- [`merge.yml`](#mergeyml)
- [Human-verified](#human-verified)
- [Explain the door decision](#explain-the-door-decision)
- [Never](#never)

## Two-way and one-way doors

A **two-way door** is undone by a plain revert with nothing left over: a dropdown's items go back to their old order, a label goes back to its old text, a refactor's output is unchanged either way.
It ships autonomously once tests and visual/UI verification pass, with no flag: the author marks it with the no-flag marker below.

A **one-way door** is hard to reverse, or has consequences on revert, whatever a plain `git revert` does to the source: the rows a migration already wrote stay written; a contract another service already read stays read; data already deleted, or an email, webhook, or other externally persisted effect already sent, cannot be called back by reverting a commit.
Not every one-way door carries the same risk, though, and treating a flag-gated backfill the same as a destructive migration either under-ships the safe ones or over-trusts the dangerous ones — so a one-way door is one of three tiers, below, each with its own rule for how (or whether) it may ship without a person watching every step.

The gate decides the door with three checks, and any one landing on a one-way tier is final — an author's word can only add caution, never remove it:

1. **The author's own one-way marker.** `<!-- atelier:one-way — <why> -->`, or `<!-- atelier:one-way:<tier> — <why> -->` to name the tier directly ([below](#author-declared-one-way-doors)), is the author's word that this is a one-way door even though no mechanical signal would have caught it — an external side effect a file list cannot see.
2. **Mechanical signals.** The gate counts these itself, from the PR's file list and, for a migration, the file's own content, and the author cannot override them ([below](#hard-triggers)). A migration, a schema or contract file, an auth/billing/permissions path, an always-flag path, or a removed route is a one-way door whether or not the author's marker says otherwise, and whether or not the diff touches a UI file at all — a backend-only migration is not "user-visible" by `is-ui-diff.mjs`'s pixel test, but it is still a one-way door by this one.
3. **The no-flag marker's absence.** The no-flag marker below is the author's claim that this is a two-way door; a flag or before/after contract is the claim (or the fact) that it is a one-way one.

```text
✗ a migration file, marked <!-- atelier:no-flag — refactor: … --> → the marker passes it            # the label is not the proof
✓ a migration file, marked <!-- atelier:no-flag — refactor: … --> → the mechanical signal still refuses it
✗ a dropdown reorder refused because "reorder" is not one of the six example classes                 # dash0hq/dash0#31239
✓ a dropdown reorder passes: the class documents a two-way door, it is not a closed enum
✗ a job marked <!-- atelier:one-way — writes billing emails --> AND <!-- atelier:no-flag — internal: … -->  → the no-flag class wins
✓ the one-way marker is a hard trigger too — it is checked first, so the no-flag class is never even read
```

Reversibility, not file type, decides the door: most everyday two-way-door changes happen to be UI (copy, style, a reorder), and most everyday one-way-door changes happen to touch a database, a contract file, or an auth/billing path, but either kind can show up anywhere in the diff.

## The one-way tiers

Reversibility is the decider at every tier, but what "reversible" buys you is not the same everywhere: a risky code path a flag can fully disable is a different problem from a migration that already ran.

| Tier | What it is | Ships how |
| --- | --- | --- |
| `one-way-flag-contained` | The risky behavior sits entirely behind a default-off flag; nothing happens until a person or Atelier flips it on. | **Autonomously.** Merge with the flag off, deploy, verify, flip the flag itself, verify again, and turn it back off automatically if the second verify fails — [`deliver.md` § Verify](./deliver.md#verify) runs this for a contract whose `reversibility` is `"flag"` (or omitted; that is the default). |
| `one-way-outward` | An effect that reaches outside this deploy: an email sent, a webhook fired, a row written to another service's own store. The merge (flag off) is as safe as any two-way door; only the flip can hurt, because once it fires, no revert calls it back. | Merge **flag-off** freely, same as a two-way door. The flip needs a human: Atelier's own stepping controller never runs for this tier ([`deliver.md` § Verify](./deliver.md#verify)), so nothing flips until a person runs `/deployment-verify` by hand — the same path every flagged change already had before this tier existed. |
| `one-way-irreversible` | Destructive migrations and data rewrites (an additive migration — a new nullable column, a new table, a new index — counts as `one-way-flag-contained` instead, [below](#migrations-precisely)), data deletion, a breaking public API or schema change, and auth/billing/permission changes. A flag can hide the code path, but it cannot undo a migration that already ran, a row that is already gone, or a permission already granted. | Needs a human's recorded approval before the merge, whatever flag the PR also carries ([`#human-verified`](#human-verified)) — a flag contract alone is never enough for this tier. |

`gate()`'s `door.tier` field reports exactly one of these, `"two-way"`, or `"n/a"` ([Explain the door decision](#explain-the-door-decision)).
Mechanical signals only ever raise the tier, never lower it: when more than one trigger fires on a diff, the gate reports the strictest tier among them, whatever order they were found in.

```text
✗ a migration file, flagged, "reversibility": "flag" in the contract → Atelier steps the flag itself        # it is a schema change, not an additive migration — ADD COLUMN only
✓ a destructive migration (DROP COLUMN), flagged → still refuses: a flag does not undo a dropped column, this needs a human's word
✗ an email-sending job with no flag → refused as one-way, same as a migration
✓ an email-sending job with no flag → passes flag-off; only the flip (a human, by hand) touches the real behavior
```

## Author-declared one-way doors

A mechanical signal only ever catches a *file pattern*; some one-way doors have no file pattern to catch at all — a job that writes to an external billing provider, a one-off backfill, a third-party API call with side effects, none of which show up as a migration or a route change in the PR's file list.
For these, the author declares the door directly, naming its tier:

```text
<!-- atelier:one-way:flag-contained — <why> -->
<!-- atelier:one-way:outward — <why> -->
<!-- atelier:one-way:irreversible — <why> -->
<!-- atelier:one-way — <why> -->                 # no :tier suffix: defaults to outward
```

The reason is required, same as the no-flag marker's; a marker with no reason still refuses, naming that as the problem rather than silently passing or silently refusing for an unrelated reason.
An unrecognized `:tier` (a typo, or a word from a different scheme) is `invalid`, and the gate reads it as the strictest tier (`irreversible`) rather than guessing something safer, naming the bad suffix in its refusal so the fix is visible.
A bare marker with no `:tier` at all defaults to `outward`, not `irreversible`: every documented example of this marker — a job that writes to another service, a backfill, a third-party call that cannot be recalled — is an outward effect, not a destructive migration, so the default matches what authors actually reach for it to mean.

It behaves like any other hard trigger in [Hard triggers](#hard-triggers) below, with one deliberate exception for the `outward` tier: an **author-declared** hit, at any tier, always still blocks the free flag-off pass a *mechanical* outward-glob match gets — the whole point of writing this marker is that nothing mechanical would have caught the effect on its own, so a person (or at least a flag) still has to look.
It runs on every diff (UI or not, before `is-ui-diff.mjs` is even asked), and a `<!-- atelier:no-flag -->` marker on the same PR is never read — the gate checks the hard-trigger list first, so the two-way class is not merely outvoted, it is never reached.

```text
✓ <!-- atelier:one-way:outward — writes invoice emails to the billing provider; cannot be recalled once sent -->
✗ <!-- atelier:one-way -->                                            # no reason: refuses, naming the missing reason
✗ <!-- atelier:one-way:redeployable — … -->                            # unknown tier: invalid, treated as irreversible, names the bad suffix
✓ <!-- atelier:one-way:flag-contained — a backfill gated by the new stats flag, flips and reverts with it -->
```

## Large two-way doors

A size trigger (below) is a blast-radius check, not a reversibility one: a diff that is honestly two-way but large still deserves more scrutiny than the author's word alone, by default.
Unlike every other hard trigger, a size-only hit (no migration, no removed route, no always-flag path, no marker — nothing else wrong) clears with real evidence instead of a flag:

| Evidence | Clears it when |
| --- | --- |
| A `deployment-verify:v1` contract with no `flag` (a before/after contract) | its `root_spans` name at least one span — the gate does not verify the span is actually exercised at runtime, only that the contract names one instead of being filled in empty just to pass this check |
| A fresh [human-verified](#human-verified) signal | the same signal that already bypasses every other trigger, since a person who tested the change directly already looked at its size |

Neither → the size trigger stands and forces the flag path, exactly as before this section existed.
A one-way-door trigger of any tier (a migration, a removed route, the author's own marker, `require_flag: always`) is never cleared this way: reversibility is not a question evidence about one deploy can answer, only size is.

```text
✗ a 300-line two-way reorder, no contract, no human-verified → still needs a flag              # unchanged
✓ a 300-line two-way reorder + a before/after contract naming the span it touches → no flag needed
✓ a 300-line two-way reorder + Mads's human-verified signal at the current head → no flag needed
✗ a 300-line two-way reorder + a before/after contract with an empty root_spans list           # names nothing touched
```

## Hard triggers

The gate counts these itself, from the PR's file list (`gh pr view --json files`) and, for a migration, the file's own content, on **every** diff — UI or not — and the author cannot override them.
When one hits, the change needs a flag and a flag contract (or a human's recorded approval for the `irreversible` tier), and a no-flag marker is ignored — except a **mechanical** `outward` hit with no author marker, which ships flag-off freely ([The one-way tiers](#the-one-way-tiers)).

| Trigger | Hits when | Tier | Default | `merge.yml` key |
| --- | --- | --- | --- | --- |
| New route | a file the PR adds, renames, or copies into a route glob (a moved page is a new URL) | `two-way` (forces a flag, no reversibility escalation of its own) | `**/app/**/page.{tsx,ts,jsx,js}`, `**/pages/**` | `route_globs` (replaces the list) |
| Removed route | precise cases below | `irreversible` | (same list as above) | `route_globs`, `redirect_globs` |
| API route removed | an API route handler is deleted or renamed | `irreversible` | `**/api/**/route.{ts,js,mjs,jsx,tsx}`, `**/pages/api/**`, `**/app/api/**` | `api_route_globs` (replaces the list) |
| Always-flag path | any changed file matches a glob | `two-way` (same as new route) | none | `always_flag` |
| Migration path | any changed file matches a migration/SQL glob — graded by content, [below](#migrations-precisely) | `flag-contained` (additive) or `irreversible` (destructive, or unreadable) | `**/migrations/**`, `**/migrate/**`, `**/*.sql` | `migration_globs` (replaces the list) |
| Schema or API-contract path | any changed file matches a schema/contract glob — another service may already have read it, so content is never read to look for a safe case | `irreversible` | `**/schema.prisma`, `**/*.proto`, `**/openapi*.yaml`, `**/openapi*.yml`, `**/openapi*.json`, `**/*.graphql`, `**/*.gql` | `one_way_globs` (replaces the list) |
| Auth, billing, or permissions path | any changed file matches the glob | `irreversible` | `**/payments/**`, `**/permissions/**`, `**/rbac/**`, `**/entitlements/**`, `**/auth/**` (deliberately no bare `**/billing/**` — too common an ordinary path segment, e.g. a `billing` *page*) | `billing_auth_globs` (replaces the list) |
| Outward side effect | any changed file matches an email/webhook/notification glob, **and no author marker is present** | `outward`, ships flag-off for free | `**/emails/**`, `**/mailers/**`, `**/webhooks/**`, `**/notifications/**` | `outward_globs` (replaces the list) |
| Author-declared one-way door | `<!-- atelier:one-way[:tier] — <why> -->` is in the PR body ([above](#author-declared-one-way-doors)) | whatever `:tier` names, `outward` by default | — | — |
| Large diff | added plus deleted lines in the diff's UI files exceed the limit — [bypassable](#large-two-way-doors) | `two-way` | 150 | `max_unflagged_lines` |
| Many new files | the PR adds more UI files than the limit — [bypassable](#large-two-way-doors) | `two-way` | 2 | `max_new_ui_files` |

### Removed route, precisely

A route change is a one-way door only in these mechanical cases; everything else is a normal two-way-door change, however the file moved:

| Case | Hits when | Does not hit when |
| --- | --- | --- |
| (a) Deleted or renamed, no redirect | a route-glob file is deleted, or renamed/moved, and the PR touches no file matching `redirect_globs` (`next.config.*`, `vercel.json`, `_redirects`, `redirects.json`, `netlify.toml` by default) | the PR adds a redirect for it — the gate reads only that a redirect-config file was touched, never what it says |
| (b) Dynamic segment reshaped | a renamed route-glob file's bracketed segments change (`/checks/[id]/page.tsx` → `/checks/[slug]/page.tsx`) — same segment count and names, different order, or vice versa, all count | the segment names and order are unchanged, even across an unrelated directory move |
| (c) API route removed | an `api_route_globs` file is deleted or renamed | its own row above, never folded into "removed route": an API route's callers are programs, not a browser that gets a 404 page |
| (d) Public URL param removed | **not mechanically detected.** A query or URL-state parameter change needs the diff's content, not its file list, so the gate cannot catch it; a repo names its public params in `flag_policy.public_url_params` so a human or Intake can check a removal against that list by hand | an internal URL-state param not on that list — the gate has no way to tell the two apart on its own, which is exactly why this case stays a documented limit rather than a guess |

A route that is only **added** never counts as removed, whatever else changed in the same diff; a route the PR renames or moves without a redirect is one-way under case (a) even though it was also, separately, counted as a new route above — the two triggers are independent and both can fire on one file.

```text
✗ a page deleted, no redirect anywhere in the diff → passes as "just cleanup"
✓ a page deleted, no redirect anywhere in the diff → refuse: removed route, no redirect added in this PR
✗ /checks/[id] renamed to /checks/[slug], with a redirect in next.config.js → passes because a redirect exists
✓ /checks/[id] renamed to /checks/[slug], with a redirect → still refuses: the segment NAME changed, which breaks anyone who built a link or saved search using [id], a redirect from the path alone does not fix that
✓ a page moved to a new directory, same file name, same segments → passes: no case above hits
```

The size triggers are the blast-radius check: a change this large still needs the flag path (or a human's recorded approval, or the evidence in [Large two-way doors](#large-two-way-doors)) even when it is honestly a two-way door, because at that size "a plain revert undoes it" deserves more scrutiny than the author's word alone.
The UI files the size triggers count are the ones `is-ui-diff.mjs` matches, so tests and the `exclude` globs in `.agents/aw/ui.yml` never count; every other trigger in this table looks at every changed file, UI or not.
When the gate cannot count (no file list, a file missing from it, or a file with no change type) it refuses a marker instead of guessing: an unknown size is never a small one.
A rename adds no code, so it does not count toward the new-file limit; a copy does.

## Migrations, precisely

Not every migration is the same kind of one-way door: the user's own carve-out is that an additive migration — a new nullable column, a new table, a new index — can ship as `flag-contained`, because a code path reading that column can be flagged off with nothing left half-done; a destructive one (a drop, a truncate, a delete, a rename, or adding `NOT NULL` to an existing column) cannot, because the data it already touched is gone or changed whether or not the flag that gated the code path is on.

The gate reads the migration file's own content, in the repo checkout at `--repo-dir` (or the live PR's own checkout), to tell the two apart:

| The file | Reads as | Why |
| --- | --- | --- |
| Contains `CREATE TABLE`, `ADD COLUMN`, or `CREATE [UNIQUE] INDEX`, and nothing destructive | `one-way-flag-contained` | adds something new; a flagged-off code path leaves it unused, not broken |
| Contains `DROP TABLE/COLUMN/INDEX/CONSTRAINT/DATABASE/SCHEMA`, `TRUNCATE`, `DELETE FROM`, a `RENAME`, or `ALTER COLUMN … SET NOT NULL` | `one-way-irreversible` | removes or locks down something existing; the flag does not bring it back |
| Could not be read (no checkout, the file was deleted, an offline `--files` run with no `--repo-dir`), or matched neither pattern (a stored procedure, a raw `UPDATE`, vendor-specific DDL) | `one-way-irreversible` | **never guessed safe** — a migration the gate cannot explain is treated exactly like a destructive one |

This check is deliberately narrow and conservative: it recognizes only the handful of statement shapes above, and anything it does not recognize reads as the strict tier, never the lenient one.

```text
✗ ALTER TABLE users ADD COLUMN nickname text; → refused as irreversible because the gate "couldn't be sure"   # wrong: this is additive, flag-contained
✓ ALTER TABLE users ADD COLUMN nickname text; → flag-contained: a flag alone can pass it
✗ ALTER TABLE users DROP COLUMN legacy_flag; behind a flag → passes on the flag alone                          # wrong: the column is gone regardless
✓ ALTER TABLE users DROP COLUMN legacy_flag; behind a flag → still refuses: needs a human's recorded word
✗ a migration file the CLI could not read (no --repo-dir) → assumed additive, passes behind a flag
✓ a migration file the CLI could not read → treated as irreversible, same as a destructive one
```

## The no-flag marker

Below the triggers, the author may ship a two-way door without a flag by putting this in the PR body:

```text
<!-- atelier:no-flag — <class>: <why> -->
<!-- atelier:no-flag — already-flagged <flag>: <why> -->
```

The reason is required, one line, and says why this is a two-way door: a plain revert undoes it completely, with nothing left over.
The class is **open, not a closed list** — it documents the reason, it does not grant the pass: the mechanical signals above are what actually catch a change that is not what its class claims.
These six are the everyday examples, not an enum to match:

| Class | Use it when | Not when |
| --- | --- | --- |
| `bugfix` | the change restores behaviour that was meant to be there | it changes behaviour on purpose, even a little |
| `copy` | only text changes: a label, a message, a translation | the text change reorders or hides something |
| `style` | spacing, colour, or alignment, with no change to what a control does | it changes layout enough that a user must relearn it |
| `a11y` | the change adds a label, a role, focus handling, or contrast | it changes what a keyboard or screen-reader user can do |
| `refactor` | the rendered output and behaviour are the same | any pixel or interaction differs |
| `internal` | a surface only staff or tests see | customers can reach it |
| `already-flagged <flag>` | the change sits inside a flag that already exists and is off for users | the flag is already on for users |

A class outside these six — `reorder`, `ordering`, `wording`, `docs`, anything else — passes exactly the same way, as long as the reason shows a plain revert undoes it completely.
A repo that wants the old closed-list discipline back narrows it with `flag_policy.classes` in `.agents/aw/merge.yml` (below); without that key, the class is open by default.

```text
✗ <!-- atelier:no-flag — bugfix: new empty state for the dashboards list -->   # a new state is a new surface
✓ <!-- atelier:no-flag — bugfix: the dashboards list lost its sort order after the last refactor -->
✗ <!-- atelier:no-flag — copy -->                                                # no reason
✓ <!-- atelier:no-flag — copy: "Dataset" is now "Data set" in the settings page title -->
✓ <!-- atelier:no-flag — reorder: reorder and reword the settings dropdown's items, a plain revert undoes it -->
```

A mechanical `one-way-outward` trigger with no author marker needs no no-flag marker either: it already ships flag-off for free ([The one-way tiers](#the-one-way-tiers)).
Every stricter hard trigger (`flag-contained`, `irreversible`, or any author-declared hit) still blocks the no-flag path exactly as before.

## What a no-flag change still needs

| Repo | Needs | Gate decision |
| --- | --- | --- |
| hosted (`release.yml` detects production deploys) | the marker, and the same `deployment-verify:v1` contract a non-UI change carries: `service` and `root_spans`, no `flag` | `pass`; Deliver then watches the deploy and opens a revert PR when it regresses |
| hosted | the marker without that contract | `refuse`, asking for the before/after contract |
| not hosted | the marker | `pass` with `warning: no deploy verify runs here: nothing watches this change after the merge` |

A flag contract always wins: with one, the gate passes the diff as it always did and ignores the marker — except when the diff's own hard triggers are `one-way-irreversible`, where a flag is never enough on its own ([The one-way tiers](#the-one-way-tiers)).

## `merge.yml`

```yaml
# .agents/aw/merge.yml — every key optional; a missing block means the defaults above.
flag_policy:
  max_unflagged_lines: 150
  max_new_ui_files: 2
  route_globs: ["components/ui/src/app/**/page.tsx"]   # replaces the default list
  always_flag: ["components/ui/src/**/navigation/**", "components/ui/src/**/onboarding/**"]
  migration_globs: ["db/migrations/**", "**/*.sql"]   # replaces the default migration/SQL list — graded by content (§ Migrations, precisely)
  one_way_globs: ["schemas/**", "**/*.proto"]   # replaces the default schema/API-contract list — always irreversible
  billing_auth_globs: ["services/billing/**", "services/auth/**"]   # replaces the default auth/billing/permissions list — always irreversible
  outward_globs: ["services/notifications/**", "services/webhooks/**"]   # replaces the default outward-effect list — ships flag-off, flip needs a human
  redirect_globs: ["next.config.ts", "config/redirects.yml"]   # replaces the default redirect-config file list
  api_route_globs: ["services/api/src/routes/**"]   # replaces the default API-route-handler list
  public_url_params: ["sort", "filter", "page"]   # query/URL-state params a human or Intake checks a removal against (rules/flag-policy.md § Removed route, case d) — read by nothing mechanically, a declared answer only
  classes: [bugfix, copy, style, a11y, refactor, internal, already-flagged]   # restores the closed list; omit this key to leave the class open
  require_flag: always                                  # every user-visible diff needs a flag, as before this policy
```

A value the gate cannot read (a negative limit, an unknown class, `require_flag` set to anything but `always`) stops it with exit 2, and it never merges on a policy it misread.

## Human-verified

A flag, a hard trigger, and `require_flag: always` all exist for the same reason: nobody looked at this change before it shipped.
Once a person explicitly has, by testing it themselves on a preview or local stack, the gate's flag requirement does not apply, whatever the trigger or its tier: `merge-gate.mjs` reads the signal before it counts a single trigger, and a valid one short-circuits the whole table above, `require_flag: always` included — this is also the only path an `irreversible` trigger can clear without the flip-level approval a hosted repo still asks for separately.
This is the "and/or" in a one-way door's rule: a one-way-door diff ships behind a flag, or with this signal, or both — a migration a human reviewed and ran on staging clears the same one-way-door trigger a flag contract would, even though the diff never touches a UI file.
The signal is never inferred: a bot's approval, a reviewer's `LGTM`, an unresolved thread going quiet, or silence of any kind changes nothing.
It exists only when a person records it by name, with `state.mjs --human-verified`, on the PR's own atelier state comment.

```bash
S="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/state.mjs"
node "$S" --human-verified --by "<your name>" --head <sha> [--note "<what you checked>"] --body-file state.md > next.md
node "$S" --upsert --pr <pr-url> --body-file next.md
```

`--head` is the commit the person actually tested, almost always the PR's current head; `--note` is optional, free text ("tested the checkout flow on the preview deploy").
The signal is recorded at the top level of the state, next to `preflight`, not under any one stage: it is a person's fact about the change, not a stage outcome, and it carries from Build through Merge until it is used or cleared.
It shows in the PR's Run details as `**Human-verified at \`<sha>\`:** 🟢 by <name> — <note>`, so anyone reading the PR sees who looked and at which commit, the same way CI and review-thread evidence show there.

| The diff | With a valid signal | Without one, or a stale one |
| --- | --- | --- |
| needs no rollout already (no contract) | passes, with the `no deploy verify runs here` warning | the normal flag rule above applies: trigger, marker, or `require_flag` decide it |
| already carries a flag contract | passes, and the gate adds a warning offering to remove the flag (and its contract) now that a human verified the change directly | passes as it always did, no offer |
| is in a hosted repo (`release.yml` detects production deploys) | needs the same before/after `deployment-verify:v1` contract a `atelier:no-flag` change carries — a human's review is not Deliver's post-deploy watch | the hosted-repo rule above applies |

```text
✗ a reviewer approves the PR → the gate reads that as human-verified and skips the flag        # an approval is not this signal
✓ the reviewer tests it on the preview, then runs state.mjs --human-verified --by "<name>" --head <sha>
```

### Going stale

The signal names the commit it was checked at.
When the head moves and the diff since then touches a UI file (`is-ui-diff.mjs`, the same classifier and the same staleness test `media:unchanged-since` applies to a screenshot in the verify report), the gate reads it as stale: the normal flag rule applies again, and the refusal says so, naming the sha and why.
A head that only moved over non-UI files (a rebase, a comment-only commit, a CI config fix) stays fresh — nothing a user could see changed since the person looked.

```text
✗ Mads verifies at a1b2c3d → a later push restyles the header → the flag is still skipped   # nobody looked at the new pixels
✓ Mads verifies at a1b2c3d → a later push restyles the header → stale: re-verify at the new head, or ship behind a flag
✓ Mads verifies at a1b2c3d → a later push only fixes a typo in a comment → still fresh
```

Clear a signal that no longer applies (the diff changed enough that the old note does not describe it, or it was recorded by mistake) with `--clear`:

```bash
node "$S" --human-verified --clear --body-file state.md > next.md && node "$S" --upsert --pr <pr-url> --body-file next.md
```

## Explain the door decision

`gate()`'s JSON carries a `door` field — `{ tier: "two-way" | "one-way-flag-contained" | "one-way-outward" | "one-way-irreversible" | "n/a", why: "<the gate's own reason>" }` — read off the contract half's own verdict before CI, threads, or proof can touch it, so it names the actual deciding rule, not a guess:

```text
two-way: no flag (reorder): reorder and reword the settings dropdown, a plain revert undoes it; no deploy verify runs here: nothing watches this change after the merge
one-way-flag-contained: user-visible, behind flag newBackfillStep; deployment-verify cannot step this flag here: no provider; a human flips it
one-way-outward: not user-visible, ships flag-off (outward side effect): src/emails/sendWelcome.ts is an outward side effect
one-way-irreversible: user-visible diff, behind flag deleteOldRows, but an irreversible one-way door needs a human's recorded approval whatever flag it carries
n/a: not user-visible — no UI file in the diff
```

Put this line in the PR description and the atelier state comment so a reader sees why a change shipped the way it did, not only that it did ([`intake.md`](./intake.md) writes it for an existing PR).

```text
✗ "Verified, merge next"                                                                              # says nothing about the door
✓ "two-way: no migration, no removed route, under size limit" — the deciding rule, in the gate's own words
✓ "one-way-flag-contained: an additive migration behind a flag — Atelier steps it and verifies" — names the tier and what happens next
✓ "one-way-irreversible: atelier:one-way:irreversible marker — deletes every session row" — names the marker, its tier, and its reason
```

## Never

```text
✗ pick a class so a flag is not needed, on a diff the triggers already flagged   # the gate ignores the marker; the author's word never lowers a trigger
✗ edit the PR body to add a marker after the gate refused on a trigger          # same refusal, and a second one is a human's call
✗ assume a non-UI diff is free of scrutiny — a migration or always-flag path is a one-way door whether or not it touches a pixel
✗ assume a flag makes any tier safe to auto-step — only flag-contained gets Atelier's own stepping controller; outward and irreversible flips stay with a human
✗ read an unrecognized :tier suffix, or a migration the gate could not classify, as safe — both default to the strictest tier, never a guessed-safe one
✓ trigger hit → add the flag and the flag contract, or ask a human to change flag_policy
✓ not sure which door, or which tier, a diff is → say so and ask a human, rather than guessing a lenient one to avoid the flag path
```
