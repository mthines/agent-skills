---
title: Rollback — the plan a destructive migration needs, where it lives, and how it is tested
impact: HIGH
tags: [atelier, rollback, migration, gate, deliver]
---

# Rollback

Load this file when the merge gate prints `needs a tested rollback`, when a diff has a destructive migration, or when Deliver reads a PR whose body has a `rollback:v1` region.
The plan lives in the PR body, never in the repo: it is needed only when something goes wrong, and reviewers read it beside the migration.
**Why:** [`../references/design.md` § Rollback plans](../references/design.md#rollback-plans).

## When a plan is required

The gate decides from the diff; the author never does.
A plan is required when a changed file under `flag_policy.migration_globs` classifies as destructive (`DROP`, `TRUNCATE`, `DELETE FROM`, `RENAME`, `SET NOT NULL`, `UPDATE … SET`) or unreadable, or when a path matches `stages.merge.rollback.require_globs`.
An additive migration (`CREATE TABLE`, `ADD COLUMN`, `CREATE INDEX`) needs none.
A plan the author published anyway is judged the same way.

```text
✗ 00133_swap_pk.sql drops a constraint, PR body has no plan → merge on a person's approval alone
✓ 00133_swap_pk.sql drops a constraint → refuse until the plan is published and tested at the head
✓ 00134_add_nickname.sql adds a column → no plan
```

## The plan

One region in the PR body, written only by `rollback.mjs`:

````text
<!-- rollback:v1 -->
<details><summary>↩️ Rollback plan: db/migrations/00133_swap_pk.sql (sql, lossless)</summary>

```json
{ "kind": "sql", "covers": ["db/migrations/00133_swap_pk.sql"], "order": "data-first",
  "lossless": true, "window": "until the first row is written with the new key",
  "apply": "manual", "sql": "alter table t drop constraint t_pkey; …" }
```

Plan: <sha256 of the plan>
Tested: <head> plan:<hash12> — run: <test command> exit 0
</details>
<!-- /rollback:v1 -->
````

| Field | Meaning |
| --- | --- |
| `kind` | `sql`, `command` (a shell command in `run`), or `none` (needs `reason`) |
| `covers` | the migration paths the plan undoes |
| `order` | `data-first` or `code-first`: which goes back first when the old code cannot read the new schema |
| `lossless` | `false` needs `loses`, a list of what the rollback cannot restore |
| `window` | how long the plan stays valid, for example until the first write with the new shape |
| `apply` | `manual` (default) or `forward-migration` (kind `sql` only) |

Draft it in `.agent/<branch>/rollback.md` (the JSON, bare or in one fence) before the first source edit, then:

```bash
node "$A/atelier.mjs" rollback --publish --pr <pr-url> --draft .agent/<branch>/rollback.md   # PUBLISHED: rollback plan (…)
```

A changed plan clears `Tested:`; a plan edited by hand after publishing no longer matches its `Plan:` hash, and the gate refuses it.
`kind: none` is for a change with no undo: it needs no test, and the risk-approval question says there is no rollback.

## How it is tested

1. The repo owns the command, `stages.merge.rollback.test` in `.agents/aw/atelier.yml`.
   It starts from the migrations before this PR, seeds, applies the PR's migration, applies the plan, compares schema and row checksums with the starting state, and applies the migration again.
2. `rollback.mjs --run` runs it from the repo root with `ROLLBACK_PLAN` (the plan's SQL or command as a file), `ROLLBACK_PR`, and `ROLLBACK_HEAD` set; exit 0 passes.

   ```bash
   node "$A/atelier.mjs" rollback --run --draft .agent/<branch>/rollback.md --head <sha>   # Build: try the draft, writes nothing
   node "$A/atelier.mjs" rollback --run --pr <pr-url> --head <sha>                         # writes Tested: for this head and plan
   ```

3. A push moves the head, so `Tested:` goes stale: Ready runs the second command again after `prepare` pushes ([`ready.md`](./ready.md#rollback)).
4. No test configured: the gate refuses naming `stages.merge.rollback.test`, and Merge records a `needs-decision` hold, as it does for no plan, an invalid plan, or an edited one; an untested or stale plan sends Ready back to run the test ([`merge.md`](./merge.md#decide)).
   `rollback.mjs --run` exits 2 on a missing test, an edited plan, an invalid plan (`no usable plan: …`), or a test killed by a signal, and Ready records the same `needs-decision` hold; it exits 2 on a checkout that is not at `--head` or is dirty, and Ready records `failed` ([`ready.md`](./ready.md#rollback)).
   A manual check never replaces the test, and no flag waives it: the repo configures the command, or the plan says `kind: none` with its reason.
   Say what data the test used (a seed fixture is not production); a green test is not proof against production volume.

## What the gate does with it

`MERGE_GATE: refuse — a destructive migration needs a tested rollback: <first problem>` (`refused_by: rollback`), on the early gate and the full gate.
It comes before the CI, threads, proof, and risk-approval refusals, so a person is never asked to accept a one-way change that has no undo; a malformed contract still refuses first.
A tested plan never lowers the tier: `door.tier` stays `one-way-irreversible` and `door.merge` stays `human-required`.
The plan only changes the question: `door.why` and the approval question quote its `lossless`, `window`, and test result, or say there is no rollback ([flag policy](./flag-policy.md#containment-and-approval)).

## After the merge

[Deliver](./deliver.md#rollback-plans) and the [revert lane](./revert.md#a-merged-migration) read the merged PR's region.
Atelier never runs the data plan: it goes under `Needs you:` with its apply command, and a person runs it.
The apply command for `kind: sql` is `node "$A/atelier.mjs" rollback --extract --pr <merged pr-url> --out <file>`, then the repo's own SQL runner on that file, in the plan's `order`; for `kind: command` it is the plan's `run` string.
deployment-verify reports the same plan when it ends `ESCALATE: rollback needs a human`.
