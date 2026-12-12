---
title: Post findings — turn a run's blocking results into PR review threads a convergence loop resolves
impact: HIGH
tags:
  - ui-verify
  - review-loop
  - pull-request
  - review-threads
---

# Post findings

On someone else's PR, `aw-verify` fixes nothing: it posts the run's blocking results as **file-level review threads**.
A thread is the one shape every fix loop in this repo already consumes: `implement-suggestion` applies it, replies, and resolves it, and the next `review-loop` counts it toward convergence.

## Contents

- [What is posted](#what-is-posted)
- [Anchor each thread to a file](#anchor-each-thread-to-a-file)
- [The finding body](#the-finding-body)
- [Dedupe by fingerprint](#dedupe-by-fingerprint)
- [Write calls by access path](#write-calls-by-access-path)
- [Report line](#report-line)

## What is posted

| Result | Posted as a thread |
| --- | --- |
| A criterion with `result: fail` | Yes, severity `high`: the outcome the PR promises is broken |
| A layout finding | Yes, at `high` |
| A `telemetry-verify` finding rated `critical` or `high` (`crash`, `telemetry-error`, `performance`, `missing-signal`, `unlinked`) | Yes, at its own severity |
| A telemetry finding rated `medium` or `low` | No, the verify report only |
| `skipped`, `inconclusive`, `NOT RUN`, `unconfirmed`, a probe error | No — none is a defect in the PR |

The bar matches the loop's: a thread is a request to change code, so only what a reviewer would block on becomes one.

## Anchor each thread to a file

A file-level thread needs a path from the PR's changed files.
Pick the first that resolves:

1. The file that defines the criterion's target, or a file matching the row's `{globs}` — search the PR's changed files for the component, route, or handler it names.
2. For a telemetry `missing-signal` finding, the file whose added line emits the signal (its `file:line` is in the finding's evidence).
3. The first changed file `scripts/is-ui-diff.mjs` classifies as UI.
4. The first changed file.

## The finding body

```markdown
<!-- ui-verify:finding id=<fingerprint> head=<head-sha> -->
**ui-verify · <criterion fail | layout <kind> | telemetry <kind>> · <severity>**

<one line: what is wrong, as an observable fact>

**Criterion:** <the sealed row, verbatim>
**Route:** <the verdict's route, numbered>
**Actual:** <what the run observed>
**Evidence:** <uploaded screenshot / recording lines, and the trace or event link>

Fix the code and resolve this thread. If this is not a defect, reply with why and resolve it.
```

The marker line is load-bearing: `implement-suggestion` includes any comment that carries `<!-- ui-verify:finding`, even when the current user posted it (`implement-suggestion/rules/comment-fetching.md` § Carve-out).
Upload a finding's before/after images and its recording before writing the thread, so a reviewer can see them: `Skill("attach-media", "<pr-url> <before.png>#Before <after.png>#After <clip.mp4> --to urls")`, then paste the lines it prints into **Evidence:**.
For a file it reports as `not attached`, keep the local path and add `(local to the ui-verify run)` after it.

## Dedupe by fingerprint

`fingerprint` = the first 8 hex characters of the SHA-1 of the key for its kind.
Every key part is a stable identifier; never hash `Actual` or any other prose the runner writes fresh each run, or the same failure stops matching its own thread.

| Kind | Key |
| --- | --- |
| criterion fail | `criterion\|<AC id>\|<the first failing outcome id>` |
| layout | `layout\|<AC id>\|<kind>\|<viewport>` |
| telemetry | `telemetry\|<kind>\|<service>\|<operation, signal name, or route>` |

Read the PR's review threads (resolved and open) before posting.
When several threads carry the fingerprint, judge only the **newest** one: an older fixed thread must not override a later decline.

| The newest thread with this fingerprint is… | Do |
| --- | --- |
| open | Skip — count it as `deduped` |
| resolved, and a reply in it starts with `Addressed in` (a fix landed) | Post again with the line `Recurred after a resolution — the previous fix did not hold.` after the heading |
| resolved with no `Addressed in` reply (declined or answered) | Skip — count it as `declined`; a decision someone already made is not re-litigated on every head |
| absent | Post |

## Write calls by access path

Resolve the path per [`agents/shared/rules/github-access.md`](../../../../agents/shared/rules/github-access.md).

| Path | Call per finding |
| --- | --- |
| `gh` | `gh api repos/<owner>/<repo>/pulls/<n>/comments -f body=<body> -f commit_id=<head-sha> -f path=<file> -f subject_type=file` |
| `mcp` | `mcp__github__pull_request_review_write` `method: "create"` once, then `mcp__github__add_comment_to_pending_review` with `subjectType: "FILE"` per finding, then `pull_request_review_write` `method: "submit_pending"` with `event: "COMMENT"` |
| neither | Post nothing; report `posted: failed (no GitHub access path)` |

A failed write is reported verbatim, never retried in a loop and never dropped silently.

## Report line

Print `posted: <N> threads, <D> deduped, <X> declined`, or `posted: failed (<reason>)`.
