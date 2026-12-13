---
name: docs
description: >
  Keeps CLAUDE.md, .claude/rules/, AGENTS.md, and docs/ accurate and small — routes each fact to the surface that owns it, places each rule in the innermost file that covers it, and finds drift with a deterministic script. Modes update and audit. Triggers on "update docs", "docs drift", "audit the docs", "/docs".
argument-hint: '[update|audit] [--auto|--dry-run] [--nested <dir>|--pattern <glob>]'
license: MIT
metadata:
  author: mthines
  version: '2.0.0'
  workflow_type: command
  tags:
    - documentation
    - claude-md
    - drift-detection
    - placement-resolver
    - audit
---

# Documentation

Keep the agent hot path (`CLAUDE.md`, `AGENTS.md`, `.claude/rules/`) accurate, small, and placed where it loads least often.
Writing prose, READMEs, and Diátaxis trees is not this skill's job: the model does that unaided.
This skill owns three things it cannot guess: **where a fact goes**, **what has drifted**, and **what an autonomous run may write**.

## Mode detection

Parse the first token of `$ARGUMENTS`.

| Mode | Trigger | Writes |
| --- | --- | --- |
| `update` (default) | "update", "sync", "refresh", "drift", or no token | yes, behind the rules below |
| `audit` | "audit", "review the docs", "health check" | never |

`--auto` after the mode token is the non-interactive caller's flag (`Skill("docs", "update --auto")`): also load [`rules/auto-update-loop.md`](./rules/auto-update-loop.md) before the mode's steps.
State the detected mode in one line before continuing: `Mode: update`.

## Rules to load

| File | Load when |
| --- | --- |
| [`rules/content-routing.md`](./rules/content-routing.md) | every run: which surface owns which kind of content |
| [`rules/placement-resolver.md`](./rules/placement-resolver.md) | every run: which specific file inside that surface (innermost wins) |
| [`rules/drift-detection.md`](./rules/drift-detection.md) | `update` and `audit` |
| [`rules/claude-md.md`](./rules/claude-md.md) | any edit to `CLAUDE.md`, `AGENTS.md`, or `.claude/rules/`, and every `audit` |
| [`rules/auto-update-loop.md`](./rules/auto-update-loop.md) | `--auto` only |

## Mode: `update`

1. **Detect drift.** Run `node ${CLAUDE_SKILL_DIR}/scripts/drift.mjs --root .`; every `STALE` line is a P0 fix. Then diff the branch against the default branch and classify changed files by area ([`drift-detection.md`](./rules/drift-detection.md) §2).
2. **Route each proposed change** by content kind ([`content-routing.md`](./rules/content-routing.md)), then place it ([`placement-resolver.md`](./rules/placement-resolver.md)).
3. **Apply by priority.** P0 (stale or wrong) applies at once; P1 (a new pattern) asks first; P2 (polish) is skipped unless asked.
4. **Summarise** one row per changed file, plus the areas skipped because the agent can infer them.

| Argument | Effect |
| --- | --- |
| `nested <dir>` | route every update for changes under `<dir>` to `<dir>/CLAUDE.md` (scaffold if missing) |
| `pattern <glob>` | scan files matching `<glob>` for shared structure and emit one rule, placed by the resolver |
| `dry-run` | print the proposed changes; write nothing |

```text
✗ Add "use zod for validation" to root CLAUDE.md                 # applies to apps/api only
✓ Add it to apps/api/CLAUDE.md, or .claude/rules/api.md with paths: ["apps/api/**"]
```

## Mode: `audit`

Read-only. Never mutate a file.

1. Inventory every `CLAUDE.md`, `AGENTS.md`, `.claude/rules/*.md`, and `docs/**/*.md`.
2. Run `scripts/drift.mjs` and the audit checklist in [`claude-md.md`](./rules/claude-md.md).
3. Report one PASS / WARN / FAIL row per file with one line of evidence, then the top three fixes by tokens saved or errors prevented.

## Principles

1. **Right surface, right cost.** `CLAUDE.md` loads every turn; a nested file loads in its subtree; `docs/` loads on demand. Route by that cost.
2. **Innermost wins.** A rule about `packages/foo/**` placed in `packages/foo/CLAUDE.md` costs nobody else a token.
3. **Test by removal.** Keep a line only if deleting it would make an agent err.
4. **One owner per fact.** Write it once and link from the rest; duplicates drift.
5. **Prescribe, never describe.** Each rule says what to do, with a correct and an incorrect example.

## Cross-tool note: `AGENTS.md`

Claude Code reads `CLAUDE.md`, not `AGENTS.md`.
For a mixed-tool team, symlink: `ln -s CLAUDE.md AGENTS.md`.
For a Claude-first team, start `CLAUDE.md` with `@AGENTS.md` and keep the shared content there.
Trade-offs: [`claude-md.md`](./rules/claude-md.md) §6.
