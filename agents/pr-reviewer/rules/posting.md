---
title: pr-reviewer — posting (Step 4) when the script cannot
impact: HIGH
tags:
  - pr-reviewer
  - posting
  - write-path
---

# pr-reviewer — posting (Step 4) when the script cannot

**Read this file only when** `execute-write-plan.mjs` exits 3 (no `gh` access path, so you post over MCP), when a step in its result has `ok: false`, or when `context.impactImage.eligible` is true.
On the ordinary `gh` path, `finish-review.mjs` posts everything and this file is not needed.

## The three writes

| Object | Lifetime | Carries |
| --- | --- | --- |
| **Sticky report** — one PR issue comment with `<!-- PR_REVIEWER_REPORT -->` | rewritten in place every run | the whole report |
| **Review** — `POST /pulls/{n}/reviews`, `event: "COMMENT"` | append-only, at most one per run, only when there are new inline comments | the inline comments; the body is `<!-- PR_REVIEWER_POINTER -->` only |
| **PR-state record** — one LoreKit record | overwritten every run | what the next run needs to compute a delta ([`run-writes.md` § 4c](./run-writes.md#4c-record-the-run-state)) |

Order them threads → sticky → review → state.
They fail independently: a failed sticky still records state, and a failed state write still posts the review.
Report each outcome in Step 5.

## Never compose a body by hand

`finalize.mjs` writes `report-body.md`, `inline/*.md`, and `write-plan.json` into its out-dir.
Post those files' exact bytes.
When `finalize.mjs` cannot run or fails, report its error verbatim, post nothing, and print the reason in Step 5: a missing report is recoverable next run, and a hand-written one breaks every consumer that parses it.

Seven assertions guard `REPORT_BODY` immediately before the write: the report marker, the `Review details` accordion (not pre-expanded), no terminal-only `**Verdict**` line, a `### ` headline, the attribution footer, and `comment-spine.mjs`'s check that no inline HTML was escaped in transit.
`execute-write-plan.mjs` runs them on the gh path; on the MCP path, run them yourself first:

```bash
abort() { printf 'ABORT: %s\n' "$*"; exit 3; }
node "$AGENT_SUPPORT/pr-reviewer/scripts/execute-write-plan.mjs" --check-report /tmp/finalize/report-body.md \
  || abort "report body failed its pre-write check (see stderr)"
```

On any `abort`: post no report object, name the failing assertion in Step 5, and stop.

Run `comment-spine.mjs --check <file>` on each inline body before posting it; a body that fails is dropped and logged, never repaired, because inline comments are append-only.

## Write-plan op → MCP tool map

| `write-plan.json` op | `mcp__*` tool |
| --- | --- |
| `sticky.upsert`, `comment_id: null` | `mcp__github__add_issue_comment` with `body_path`'s bytes |
| `sticky.upsert`, `comment_id` set | no update-comment tool is granted: post `pointer_body_path` with `mcp__github__add_issue_comment` and state `Sticky exists but this access path cannot edit an issue comment — report not updated in place.` Never post a second full report. |
| `review.create` | `mcp__github__add_comment_to_pending_review` once per inline comment, then `mcp__github__pull_request_review_write` with `event: COMMENT` |
| `thread.reply` | no threaded-reply tool is granted: skip it and name the skip in Step 5 |
| `thread.resolve` | `mcp__github__resolve_review_thread` |
| `lorekit.write` | `mcp__lorekit__memory_write`, one call per op |

Pass each body as a tool-call argument byte-for-byte: never wrap it in backticks, escape `<` or `>`, re-wrap a line, or re-indent.
After the sticky write, read the comment back and compare it with the file; a sticky is editable, so fix a mismatch once.

## When the sticky cannot be written

| Situation | Do this |
| --- | --- |
| The caller's instructions forbid writing to `/issues/{n}/comments` | do not attempt the write; post the review (if any) and state `Sticky writes disabled by caller policy — report not persisted in place.` |
| The PR's comments could not be read, so a sticky may already exist | post no report object; print the report in Step 5 with `Sticky not updated — could not read the PR's comments (<error>).` |
| No GitHub access path at all | post nothing and say so precisely ([`github-access.md` § No path](../../shared/rules/github-access.md)) |

Nothing else defers the sticky write.
The author's login, an unchanged verdict, zero new findings, another bot on the PR, and the self relation are not reasons: the sticky's footer SHA is the next run's fallback baseline, so it is rewritten every run.

The report has exactly one host: the sticky.
Never put `<!-- PR_REVIEWER_REPORT -->` in a review body or a thread reply.

## Before posting a review: same-head siblings

Two runs can overlap on one PR. Immediately before `review.create`, re-read the reviews:

```bash
SIBLING=$(gh api repos/$RESOLVED_REPO/pulls/$PR_NUMBER/reviews --paginate \
  --jq '[.[] | select(.commit_id == "'"$HEAD_SHA"'" and ((.body // "") | contains("<!-- PR_REVIEWER_POINTER -->")))] | last // empty')
```

When a sibling exists, drop each inline comment the sibling already posted at the same `(path, line ± 2)` with the same prefix, post the rest, and say in Step 5 how many it absorbed.
Never retry a failed `review.create` blind: re-read the reviews for one at `HEAD_SHA` with the pointer marker first, or a transient failure becomes a double post.

## The impact image

Add the impact-map diagram only when `context.impactImage.eligible` is true; `prepare-review.mjs` decides.

1. Number the findings with a dry run: `node "$AGENT_SUPPORT/pr-reviewer/scripts/finalize.mjs" --context <ctx.json> --judgments <judgments.json> --out-dir /tmp/finalize-dry --dry-run --no-telemetry`.
2. Draw it: `Skill("impact-map", "<pr-url> --findings /tmp/finalize-dry/report-body.md")` returns the light PNG, the dark PNG, and the alt text.
3. Upload both: `Skill("attach-media", "<pr-url> <light.png>#<alt> <dark.png>#<alt> --to urls")`.
4. Set `.render.IMPACT_IMAGE = {light, dark, alt}` on the context, then run `finish-review.mjs` as Step 4 says.

Change no judgment between the dry run and the real run, or the badges point at the wrong rows.
When a step fails, post the report without the image and report `impact image failed (<step>: <error>)` in Step 5.
