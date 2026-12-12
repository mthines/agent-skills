---
mode: existing-pr
pr: <owner>/<repo>#<n>
prUrl: https://github.com/<owner>/<repo>/pull/<n>
branch: <branch-name>
headSha: <head-sha>
worktree: <absolute-path-to-worktree>
resolve-all: <true | false>   # true only when --resolve-all was passed; enables the worker's step-7 reply-only pass
intent: <present | none>      # present when the PR body holds an <!-- intent:v1 --> region; enables the worker's step-4 re-proof
generatedAt: <ISO-8601-timestamp>
---

# Suggestion Pack — <owner>/<repo>#<n>

The worker's only input: this context for one PR, a sub-agent per PR for two or more.
`apply` entries are in the order the worker applies them; it commits and pushes to the existing branch and never opens a PR.

## Summary

| Metric | Value |
|--------|-------|
| Comments fetched / filtered at fetch (resolved, self, noise) | <n> / <n> |
| Verified findings (pr-reviewer) / other comments | <n> / <n> |
| `apply` / `decline` / `surface` / `skip` | <n> / <n> / <n> / <n> |
| Files affected by `apply` | <n> |

## Applied Changes

One block per `apply` entry:

### Comment <#1234567890> — @<author>

- **URL**: <permalink>
- **Thread ID**: `<PRRT_… | null>` (null = no resolvable thread; the worker skips the resolve)
- **Path:Line**: `<path>:<line>`
- **Body**:
  > <verbatim comment body>
- **Judgment**: <`verified finding — re-read <path>:<lines> at <sha7>: still holds` | `/critical`: <none or severity + title each>; `/confidence`: <X%>>
- **Done when**: <one testable sentence: what the code does once this is applied>
- **Proposed edit**:

  ```diff
  --- a/<path>
  +++ b/<path>
  @@ -<line>,<n> +<line>,<n> @@
  -<before>
  +<after>
  ```

## Declined

- Comment <#…> by @<author> — <reason; `contradicts sealed AC-<n>: <statement>` or `no longer applies at <sha7>: …` or the gate rationale>

## Surfaced (needs a person)

- Comment <#…> by @<author> — <reason: Must-fix / score in band / ambiguous classification / gate failure / flagged against AC-<n>>

## Skipped

- Comment <#…> by @<author> — <reason>

## Reply-only

Present only when `resolve-all: true`; the worker's step 7 posts each reply and resolves the thread unless the disposition is `flag`.

- Comment <#…> by @<author> — **disposition**: `answer` | `discussion` | `decline` | `flag` (stays open) — **Thread ID**: `<PRRT_…>`
  - **Reply**: <the text to post>

## File Changes

Every file an `apply` entry touches; the worker touches nothing else.

| File | Line range | Comment ID(s) |
|------|------------|---------------|
| `<path>` | `<lines>` | `<id>` |

## Checks

- **Full check command**: <the repo's pre-push bar: lint, typecheck, unit tests — or "none wired up">
- **Rollback**: `git revert <sha>` reverts one comment's fix alone, because each comment is its own commit.
