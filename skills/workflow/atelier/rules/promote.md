---
title: Promote — move proven fast-lane lessons into repo files, once per run
impact: MEDIUM
tags: [atelier, memory, lorekit, promotion, grooming]
---

# Promote

Load this file after Deliver records its decision, once per run, and also when a request asks for the promotion step alone.
It moves each proven LoreKit fast-lane lesson into the repo file that owns its kind, through one PR that is never auto-merged, and archives the memory once that PR merges, so a lesson lives in memory or in the repo and never in both.
The fast lane's contract (keys, arms, best-effort calls) is `agents/shared/rules/memory-buckets.md` § Fast lane; `L` is `$(cd -P "$A/../../../.." && pwd)/agents/shared/scripts/lessons.mjs`.

## Proven

A key is proven when either holds; every other key is unproven, and promotion never touches it:

1. **Recurred:** `seen_count ≥ 3` and `prs` holds ≥ 2 distinct PRs.
2. **Prevented:** `applied_prs` holds ≥ 2 distinct PRs and the failure was not seen again after it was first applied (`seen_after_apply` is 0: `seen_count` has not grown past `seen_at_first_apply`).

```text
✓ seen 3 on #12, #19                       → recurred
✗ seen 3, all on #41                       → one PR: unproven
✓ seen 1, applied on #33 and #36, not seen since → prevented
✗ applied on #31 and #35, then seen again  → unproven
✗ applied on #44 only                      → unproven
```

## Run it

1. `node "$L" proven` prints `PROVEN: <key> <recurred|prevented> -> <target>` per key, or `PROVEN: none` (stop); on the live arm make its `memory_list` call and rerun with `--result <saved result>`.
2. On `chore/promote-lessons-<date>`, make each key's edit below, append each key to `.agents/memory/promoted.txt` (one per line), and commit once.
3. Open one PR with `Skill("create-pr", "--no-pre-review")`, then `mcp__lorekit__memory_protect` each key with `protected: true`. Never merge it: it changes repo instructions, so a person reviews it.
4. Once that PR is merged, in this run or a later one, run `node "$L" archive --key <key>` for each key and make each `CALL` it prints; a PR closed unmerged unprotects its keys and leaves them live.
5. Print `PROMOTE: <n> keys → <PR url> | none proven | skipped: memory off` on its own line before the terminal block.

| Key | Target | Edit |
| --- | --- | --- |
| `reviewer::` `suppress` | `<glob dir>/.review.yaml` | append `  - <finder>:<class>` under `filters:`, after a `# Promoted from the fast lane: <key> (#<prs>)` comment |
| `reviewer::` `amplify` | `.agents/review/lenses/lesson-<finder>-<class>.md` | a lens: frontmatter `applies-to: "<glob>"`, then `## Trigger` naming the key and `## Checklist` with the lesson as one `- [ ]` line |
| `aw-verify::` | `.agents/intent/profiles/lesson-<profile>-<item>.md` | a profile, never named after a built-in: the built-in's `surfaces:`, `applies-to: <glob>`, and one item ``- `<item>` — <the lesson> — proof: <the built-in item's method>`` |
| `ci::` | the package's `AGENTS.md` (`<glob dir>/AGENTS.md`) when the key ends in `@<dir>/**`, else `AGENTS.md` at the repo root; `## CI lessons` in it | one bullet: the job, its command, the error signature from the key (`MD040`), and the rule |

## Grooming

Pick one action per lesson record, by the first row that holds:

| # | The record | Action |
| --- | --- | --- |
| 1 | `protected: true`, or an open promotion PR names its key | `keep` |
| 2 | `in_repo_file: true`: its lesson already lives in a repo file | `archive` |
| 3 | proven ([Proven](#proven)) | `promote` |
| 4 | `near_duplicate_of` names a live key: the same key after normalising (a file folded to its package-root glob, `/*` to `/**`, a rule id's letter case, whitespace), or a glob under the live key's glob | `merge`: fold its `prs` into the live key with `edit: true`, then archive it |
| 5 | the grooming policy matches: `age_days ≥ 30`, `opened_count` 0, and `seen_count ≤ 1`; `read_count` and the glob's width do not count | `archive` |
| 6 | `ttl_days_left` is null: written without an expiry | `ttl`: rewrite it with `ttl_days: 60` and `edit: true` |
| 7 | anything else, including a near-expiry live key | `keep`: its 60-day TTL, refreshed on each sighting, retires it |

A protected or open-PR key is never archived, and a proven key only when row 2 holds.

## Grooming policy

`atelier setup` creates the grooming policy once per repo, which archives row 5 records on its own: `node "$L" policy` prints the `policy_create` call; make it only after one `groom_preview` with the same fields lists no key `node "$L" proven` prints.
