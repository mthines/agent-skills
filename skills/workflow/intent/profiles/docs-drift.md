---
applies-to: "CLAUDE.md, AGENTS.md, README.md, **/CLAUDE.md, **/AGENTS.md, docs/**, .claude/rules/**, package.json, Makefile"
---

# Docs drift

Applies when the change edits a doc surface (`CLAUDE.md`, `AGENTS.md`, `README.md`, `docs/`, `.claude/rules/`) or a file docs name by path or command (`package.json`, `Makefile`).
Each item below names what the region must establish; write it as a criterion on this change, with a base clause.

## Items

- `no-stale-refs` — the docs skill's `scripts/drift.mjs` prints `DRIFT: ok`: no backticked path, `pnpm`/`npm` script, `@import`, or relative link in a doc points at something that no longer exists (base: it lists the stale reference this change fixes or would introduce) — proof: test
- `placement` — each new rule sits in the innermost file that covers its paths (a nested `CLAUDE.md` or a `.claude/rules/*.md` with `paths:`), and root `CLAUDE.md` gains no rule that applies to one subtree — proof: human
- `budget` — root `CLAUDE.md` stays at or under the repo's line budget (200 unless `CLAUDE.md` states another), and no fact is written in two surfaces — proof: test|human
- `earned` — each added line would change what an agent does; a line the code, a linter, or an existing rule already enforces is deleted — proof: human

```text
✗ - AC-7 [lib:docs] Docs are up to date — proof: human
✓ - AC-7 [lib:docs]{CLAUDE.md,docs/**} drift.mjs prints DRIFT: ok after the rename of scripts/build.sh to scripts/bundle.sh (base: CLAUDE.md still names scripts/build.sh) — proof: test `node skills/authoring/docs/scripts/drift.mjs`
✗ - AC-8 [lib:docs] Adds the lint rule to root CLAUDE.md — proof: human    # applies to packages/web only
✓ - AC-8 [lib:docs]{packages/web/CLAUDE.md} The lint rule sits in packages/web/CLAUDE.md, not the root file — proof: human
```

Mark an item `n/a` only when this change cannot have it: `placement=n/a — no rule added`, `budget=n/a — no CLAUDE.md edit`.

```text
Covers docs-drift: no-stale-refs=AC-7; placement=AC-8; budget=AC-9; earned=AC-9
```
