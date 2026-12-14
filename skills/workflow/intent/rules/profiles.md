---
title: Task profiles and guidance files — the criteria a kind of task always needs
impact: HIGH
tags: [intent, profiles, acceptance-criteria, agents-md]
---

# Task profiles and guidance files

The intent says what this task must do.
A profile says what every task of its kind must also prove, so a UI component is held to UX, accessibility, and design-token criteria, and a new endpoint to the repo's patterns and performance, without anyone asking.
`intent.mjs --check` decides which profiles apply and fails until the region covers them.

## Where profiles live

| Source | Path | Wins |
| --- | --- | --- |
| built-in | `skills/workflow/intent/profiles/<name>.md` (`ui-component`, `api-endpoint`, `tests`, `docs-drift`) | — |
| the repo | `.agents/intent/profiles/<name>.md` | a repo file of a built-in's name replaces it |

```markdown
---
surfaces: ui                      # applies when any criterion has one of these surface kinds
targets: ^api:(POST|PUT|PATCH|DELETE) , ^data:   # or when a criterion's <kind>:<target> matches one of these regexes
applies-to: **/*.tsx, **/*.css    # or when a changed file matches (only with --since or --changed-file)
---
- `states` — loading, empty, error, and overlong states render without clipping — proof: ui
```

Each item is one line: `` - `<id>` — <what the region must establish> — proof: <method>[|<method>] ``.
Write a team's profile for a recurring kind of task the built-ins miss: a migration, a CLI command, a background job, an email template.
[`profiles/examples/agent-tools.md`](../profiles/examples/agent-tools.md) is one to copy: every new write operation also ships the agent tool that performs it.

## A witness's own profile

A repo-defined verify witness (`.agents/aw/verify/<name>/`, the `aw-verify` skill's `rules/custom-verify.md`) may ship `profile.md` in its folder, in the same item format.
It applies as `custom-<name>` when a criterion has `proof: custom <name>`, is covered with `Covers custom-<name>: <item>=AC-<n>; …`, and replaces the other profiles for those criteria: the witness knows what its kind of proof needs, so its `[api:…]` criteria are not also held to `api-endpoint`.

```text
✗ Covers api-endpoint: … for AC-2 [api:render-vs-live] — proof: custom reaper   # the witness's checklist decides
✓ Covers custom-reaper: render=AC-2; state=AC-3; focus=n/a — headless instance
```

## Choose the trigger

| The kind of task shows up as | Trigger | Fires |
| --- | --- | --- |
| a surface kind every such task has (`ui`, `api`) | `surfaces:` | before Build, from the criteria |
| a kind of operation, not a kind of surface (writes, CRUD, a queue consumer) | `targets:` regexes over `<kind>:<target>` | before Build, from the criteria |
| files in known places (routes, migrations, templates) | `applies-to:` globs | after Build, from the diff |

Pair a `targets:` trigger with `applies-to:` globs: the criteria catch a task described well, the diff catches one that was not.
An empty file named after a built-in turns that built-in off for the repository, because a profile with no trigger never applies.

## Cover a profile

1. Run `intent.mjs --check --body-file .agent/<branch>/intent.md --since <base>`.
2. On `profile <name> applies …; add criteria for <items>`, read that profile file, then the code it names (the design tokens, the nearest existing component or endpoint).
3. Write one criterion per item, specific to this task, with a base clause, as the profile's own examples show.
4. Add one line inside the region: `Covers <name>: <item>=AC-<n>; <item>=AC-<n> AC-<m>; <item>=n/a — <reason>`; items that share one `n/a` reason are grouped as `<item>,<item>=n/a — <reason>`.
5. Mark an item `n/a` only when this task cannot have it; "later" or "out of scope" is not a reason.
6. Waive a whole profile with `Covers <name>: n/a — <reason>` only when the change alters no behavior, layout, or style: a copy or typo fix, a renamed variable.

```text
✗ Covers ui-component: states=n/a — out of scope        # the component has states; write the criterion
✗ Covers ui-component: a11y=AC-1                        # AC-1 is the primary task; it does not prove a11y
✓ Covers ui-component: a11y=AC-3; motion=n/a — no animation
✓ Covers ui-component: layout=AC-1; tokens,disclosure,repeat,retry,motion=n/a — only moves where the tooltip opens
✓ Covers ui-component: n/a — copy-only fix of the submit label
✗ Covers ui-component: n/a — small component                  # small still has states and keyboard
```

`--check` prints `· profiles: <names>` on success, a repo-defined one marked `(repo)`, so a reader sees which standing criteria the change met; atelier records the same names on its run as `atelier.intent.profiles`.
A sealed region is judged by the profile items it sealed: items a profile gained or dropped since print as `· note:`, never as invalid.
A profile that newly applies to a sealed region (Build touched a `.tsx`) still needs its criteria appended.

## Read the guidance files

Before writing the region, and again each time Build first edits a file in a new directory, read every `AGENTS.md` and `CLAUDE.md` from that file's directory up to the repo root.
The most specific file wins on a conflict; a deeper file adds to a shallower one, never erases it.

## Add criteria during Build

Build may add a criterion; changing or removing a sealed one requires an amendment or a human-approved reseal.

1. A guidance file or the code reveals a checkable requirement the region misses ("every endpoint validates with zod", "this folder's components ship a story") → append a row with the next `AC-<n>`, after the sealed rows.
2. Run `intent.mjs --seal`: it extends the seal over appended rows and refuses anything else.
3. A sealed test criterion whose command or wording is slightly off → `intent.mjs --amend` ([SKILL.md § Amend a sealed test row](../SKILL.md#amend-a-sealed-test-row)); any other wrong criterion → request a [human-approved reseal](../SKILL.md#human-approved-reseal).

```text
✓ AC-1..AC-4 sealed; Build reads apps/api/AGENTS.md ("validate with zod") → appends AC-5, --seal prints SEALED: <new hash>
✗ AC-2 fails, so Build rewords AC-2 and reseals       # --seal refuses: only new rows may be added
```

**Why:** a profile raises the floor for every task of its kind without a second review step, and an append-only seal lets Build learn from the repo while it can never lower the bar it is graded against.
