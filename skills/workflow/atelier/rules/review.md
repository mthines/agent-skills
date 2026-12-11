---
title: Review — review and verify a PR, never merge it
impact: HIGH
tags: [atelier, review, read-only, aw-verify, pr-reviewer]
---

# Review

`/atelier review <pr-url|#n>` reviews and verifies a PR and never merges it.
It is for a PR someone else opened, so it changes nothing the author owns: no `gh pr ready`, no `git push`, no `gh pr merge`, no PR-body edit, no `prepare`, no `review-loop` (its `implement-suggestion` pushes commits), and no state comment (a stage record needs a card per outcome, and this run has no stages).
**Why:** Ready `proceed` needs green CI and clear threads, and a review that finds something leaves threads open, so review cannot be a variant of Ready.
Run Step 0 items 1–2 (paths, GitHub), preflight, and LoreKit; skip the ticket decision, the author guard, and the stage machine.

1. **Criteria.** `Skill("aw-verify", "intent <pr-url>")`, and keep its `INTENT:` line.
   On someone else's PR aw-verify normally asks once before it posts; this invocation is that yes.
   `INTENT: diff only` → the rows it publishes carry the note `derived from the diff — author please confirm`, and the run continues, since the author confirms, not you.
2. **Contract.** `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" gate --pr <pr-url> --contract-only` (read-only).
   Exit 1 → keep its `MERGE_GATE:` line for the `Contract:` line and `Needs you:` below; exit 2 → `Contract: unknown — <stderr>`.
   It edits nothing: the author adds the contract.
3. **Review.** One `pr-reviewer` dispatch, `Task(subagent_type="pr-reviewer", prompt="<pr-url>")`, what `/pr-review` does, with no other flag.
   It takes no caller context beyond `--context <ctx.json>`, so it does not see the criteria; aw-verify's `spec-drift` and `criterion-quality` findings (step 4) cover the diff against them.
4. **Proof.** Compute `UI_DIFF` with the repository's surface using the same classifier as Build ([verification scope](./verification.md)), then `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/verify-env.mjs" --base origin/<base> --ui-diff <yes|no>` picks the environment, then `Skill("aw-verify", "run <env> <pr-url> --no-fix")`.
   On someone else's PR aw-verify already reports only, and sends its blocking findings to review threads.
5. **Stop.** Print this block, never the `ATELIER RUN` one:

```text
ATELIER REVIEW
- PR: [URL]
- Criteria: [<n> — INTENT source; each AC-n with its status]
- Review: [verdict — <n> findings; link to the pr-reviewer comment]
- Proof: [verified | not verified | blocked — link to the verify report]
- Contract: [present | missing: <MERGE_GATE line> | not required | unknown: <why>]
- Needs you: [what the author does next, or "nothing"]
```

```text
✗ /atelier review <pr> → prepare → implement-suggestion --resolve-all           # pushes fixes to a branch you do not own
✓ /atelier review <pr> → intent → pr-reviewer → aw-verify run --no-fix → stop
✗ /atelier review <pr> → verdict approve → gh pr merge                          # review never merges
```
