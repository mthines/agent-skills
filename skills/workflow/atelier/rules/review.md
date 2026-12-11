---
title: Review — review and verify a PR, never merge it
impact: HIGH
tags: [atelier, review, read-only, pr-reviewer]
---

# Review

Load this file for `/atelier review <pr-url|#n>`: it reviews and verifies a PR someone else opened, and never merges it.
It changes nothing the author owns: no `gh pr ready`, `git push`, `gh pr merge`, PR-body edit, `prepare`, `review-loop`, or state comment.
**Why:** a review that finds something leaves threads open, and Ready `proceed` needs them clear, so review is not a variant of Ready.
Run Step 0 items 1–2 (paths, GitHub), preflight, and LoreKit; skip the ticket decision, the author guard, and the stage machine.

1. **Criteria.** Read `node "${INTENT_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs" --check --pr <pr-url>` and keep its `INTENT:` line.
   When the configured verifier drafts criteria in review mode ([verification.md](./verification.md#routing-by-environment)), let it; otherwise `INTENT: invalid` → `Criteria: none`, and the author publishes them.
2. **Contract.** `node "$A/atelier.mjs" gate --pr <pr-url> --contract-only` (read-only).
   Exit 1 → keep its `MERGE_GATE:` line for `Contract:` and `Needs you:`; exit 2 → `Contract: unknown — <stderr>`.
3. **Review.** One dispatch, `Task(subagent_type="pr-reviewer", prompt="<pr-url>")`, with no other flag.
4. **Proof.** Run the configured verifier per [`verification.md`](./verification.md#prove), report-only.
   A verifier that routes by environment routes from the PR's checkout with:

   ```bash
   node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/verify-env.mjs" --base origin/<base> --ui-diff <yes|no>   # last line: VERIFY_ENV: …
   ```

   A verifier that writes rows into the PR body (`command:<cmd>`) runs on a copy instead: `gh pr view <pr-url> --json body -q .body > body.md`, then `prove --run --body-file body.md --head <sha>` and `prove --check --body-file body.md --head <sha>`.
   Never run `prove --human` here.
5. **Stop.** Print this block, never the `ATELIER RUN` one:

```text
ATELIER REVIEW
- PR: [URL]
- Criteria: [<n> — INTENT source; each AC-n with its status]
- Review: [verdict — <n> findings; link to the pr-reviewer comment]
- Proof: [<PROOF: line> — link to the report, or "not required"]
- Contract: [present | missing: <MERGE_GATE line> | not required | unknown: <why>]
- Needs you: [what the author does next, or "nothing"]
```

```text
✗ /atelier review <pr> → prepare → implement-suggestion --resolve-all      # pushes to a branch you do not own
✗ /atelier review <pr> → prove --run --pr <pr>                              # edits the author's PR body
✓ /atelier review <pr> → intent → contract → pr-reviewer → proof, report-only → stop
```
