---
applies-to: **/migrations/**
---

# Migration

Applies when the change adds or edits a file under a `migrations/` folder.
Each item below names what the region must establish; write it as a criterion on this change, with a base clause.
Atelier's merge gate holds a destructive migration until its PR body carries a tested rollback plan (atelier's `rules/rollback.md`); these items put the same plan under a sealed criterion, so Build cannot drop it.

## Items

- `rollback` — applying the plan in the PR's `rollback:v1` region after the migration restores the previous schema and every row that existed before it, checked by the repo's `stages.merge.rollback.test` command (base: no plan exists) — proof: test
- `reapply` — after the plan has run, the migration applies again and reaches the schema it reached the first time — proof: test

## Write the criteria

1. Draft the plan in `.agent/<branch>/rollback.md` before the first source edit: its fields are in atelier's `rules/rollback.md` § The plan.
2. Seal `rollback --run` as the command of both rows, never the repo's bare test command: `intent.mjs` runs a sealed command with no `ROLLBACK_PLAN`, and `rollback --run` extracts the draft, sets it, and runs the configured `stages.merge.rollback.test`.
   Write it with the absolute scripts directory: `node <atelier-scripts>/atelier.mjs rollback --run --draft .agent/<branch>/rollback.md --head "$(git rev-parse HEAD)"`.
3. Additive-only migrations (`CREATE TABLE`, `ADD COLUMN`, `CREATE INDEX`) need no plan: mark both items `n/a — additive only`.

```text
✗ - AC-4 [data:db/migrations] The rollback is tested — proof: human
✓ - AC-4 [data:db/migrations/00133_swap_pk.sql]{db/migrations/00133_swap_pk.sql} Applying the published plan after 00133 restores the old primary key and every row (base: no plan exists) — proof: test `node /abs/atelier/scripts/atelier.mjs rollback --run --draft .agent/feat/swap-pk/rollback.md --head "$(git rev-parse HEAD)"`
✗ Covers migration: rollback=n/a — small change          # a DROP or RENAME is never small
✓ Covers migration: rollback=n/a — additive only; reapply=n/a — additive only
```

```text
Covers migration: rollback=AC-4; reapply=AC-5
```
