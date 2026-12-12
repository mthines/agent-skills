---
name: implement-suggestion
description: >
  Applies human and AI-bot review comments on one or more PRs, one commit each, pushes,
  and resolves each addressed thread — or one pasted suggestion in place. A pr-reviewer
  finding is re-read at its line and applied or declined; any other comment passes
  /critical + /confidence first. --watch repeats on one PR until reviewers go quiet;
  --resolve-all also closes every non-fix thread it honestly can; triggers on
  "implement suggestion", "apply review comments", "/implement-suggestion".
disable-model-invocation: false
argument-hint: '[<pr-url>|#<n>] [--critical] [--watch] [--resolve-all] [--worktree <path>]'
license: MIT
allowed-tools: Bash(gh *) Bash(git *) Bash(gw *) Bash(node *) Read Edit Write Glob Grep Skill
metadata:
  author: mthines
  version: '4.0.0'
  workflow_type: orchestrator
  architecture: parse/resolve/fetch/classify/judge/pack/apply(here for 1 PR, worker per PR for ≥ 2)/commit-per-comment/full-check/re-proof/push/resolve-thread/report
  composes:
    - critical
    - confidence
    - intent
  tags:
    - pr
    - review
    - comments
    - github
    - worktree
    - autonomous
---

# Implement Suggestion

Judge every review comment on one or more PRs once, then apply each PR's **suggestion-pack**: one commit per applied comment, push to the existing branch, and resolve the addressed threads.
One PR is applied in this context; two or more get one worker sub-agent per PR, in parallel.
Never open a new PR.
Load each `rules/*.md` file at the phase that names it.

## Mode detection

Parse `$ARGUMENTS` once, in this order; the first match wins ([`rules/input-parsing.md`](./rules/input-parsing.md)):

| # | Signal in `$ARGUMENTS` | Mode |
| - | --- | --- |
| 1 | One or more `github.com/<owner>/<repo>/pull/<n>` URLs (with or without `#discussion_r…`) | **multi-pr** |
| 2 | One bare PR number (`#123`) **and** the current directory is a PR worktree | **multi-pr** (n=1) |
| 3 | Free-text prose, a pasted comment body, or a non-PR URL | **free-text** |
| 4 | Empty **and** the current branch has an open PR (`gh pr view`) | **multi-pr** (active PR) |
| 5 | Empty **and** no active PR for the current branch | Ask the user |

Modifiers:

- `--watch` — loop the single pass on exactly one PR until the reviewers go quiet; read [`rules/watch-mode.md`](./rules/watch-mode.md).
- `--resolve-all` — also reply to and resolve every non-fix thread that can honestly be closed; read [`rules/resolve-all.md`](./rules/resolve-all.md). It changes Phases 3, 5, 6, and 7.
- `--worktree <path>` — one PR only: the caller already holds a worktree at the PR head (`review-loop`'s apply worker passes it), so Phase 1 skips `gw checkout`.

State the mode in one line before continuing: `Mode: multi-pr  PRs: acme/web#1234, acme/web#1278`.

## Phases

```text
Phase 0  Parse     → PR tuples (or a free-text string)
Phase 1  Worktree  → one clean worktree per PR at the PR head
Phase 2  Fetch     → per-PR comment ledger + the sealed intent criteria
Phase 3  Classify  → actionable / nit / discussion / question / praise
Phase 4  Judge     → apply / surface / skip / decline, once per comment
Phase 5  Pack      → .agent/<branch>/suggestion-pack.md per PR
Phase 6  Apply     → commit per comment, full check, re-proof, push, resolve
Phase 7  Report    → per-PR table
```

Phases 1–6 run in parallel across PRs; Phase 4 runs sequentially within a PR, so a later comment sees the earlier decisions.

### Phase 0 — Parse

Follow [`rules/input-parsing.md`](./rules/input-parsing.md): a deduplicated list of `{owner, repo, prNumber, commentFilter}` tuples; refuse a `MERGED` or `CLOSED` PR.

### Phase 1 — Worktree

With `--worktree <path>`: `cd <path>`, then verify `git status --porcelain` is empty and `HEAD == headRefOid` (on a mismatch, `git pull --ff-only` once; a diverged branch stops this PR).
Otherwise follow [`rules/worktree-resolution.md`](./rules/worktree-resolution.md): `gw checkout <pr>` per PR, the same two checks, and the absolute path recorded.
Never auto-stash, auto-rebase, or check a PR out in the user's main worktree.

### Phase 2 — Fetch

Follow [`rules/comment-fetching.md`](./rules/comment-fetching.md): reviews, inline comments, and issue comments, from human teammates and AI review bots; resolved threads and noise bots are filtered out.
A `<!-- PR_REVIEWER_REPORT -->` body expands into one ledger entry per finding.

Read the sealed criteria once per PR: `gh pr view <n> --repo <owner>/<repo> --json body -q .body`, and keep the `- AC-<n> …` rows between `<!-- intent:v1 -->` and `<!-- /intent -->` for Phase 4.
No region → no criteria, and Phase 6 skips the re-proof.

### Phase 3 — Classify

Tag every comment per [`rules/comment-classification.md`](./rules/comment-classification.md): `actionable` and `nit` go to Phase 4; `discussion` and `question` are surfaced (reply-only under `--resolve-all`); `praise` is dropped.

### Phase 4 — Judge, once per comment

Each comment gets exactly one judgment, chosen by where it came from:

| Source | Judgment |
| --- | --- |
| A **verified finding**: an inline comment carrying the `` <sup>`pr-reviewer` · commit `` footer, or a `report-finding` entry expanded from a `<!-- PR_REVIEWER_REPORT -->` body | It already passed the reviewer's verifier. Re-read the code at its `path:line` now and take the first matching row of the decision table below. Never run `/critical` or `/confidence` on it |
| Any other comment: a human, a third-party bot (`coderabbitai[bot]`, a merge-gate bot, a `ui-verify` finding) | Run `Skill("critical", "code")` when it proposes a specific edit (a `suggestion` block or a `path:line`), `Skill("critical", "analysis")` otherwise; then `Skill("confidence", "analysis")` with the comment, the code, and `/critical`'s findings. Map the score with the gate table below, then take the first matching row of the decision table |

Gate table (other comments only):

| `/confidence` | `nit` | `actionable` |
| --- | --- | --- |
| ≥ 90% | `apply` | `apply` |
| 80–89% | `surface` | `apply` |
| 70–79% | `surface` | `surface` |
| < 70% | `skip` | `skip` |

Decision table (every comment; the first matching row wins):

| # | Condition | Decision |
| --- | --- | --- |
| 1 | The fix would contradict a sealed `AC-<n>` (it removes, weakens, or reverses what that row states) | `decline` with reply `Declined: contradicts sealed AC-<n> — <the row's statement>`. When the comment argues the criterion itself is wrong, `surface` (flag) with the same AC id instead: only a person changes a sealed row. Never apply it, and never edit the intent region |
| 2 | `/critical` returned a **Must-fix** finding | `surface`, whatever the score |
| 3 | `/critical` or `/confidence` errored | `surface`, reason `gate failure: <error>` |
| 4 | Verified finding, and the claim no longer holds at the current code (the line moved and the defect is gone, or a later commit fixed it) | `decline`, reply `No longer applies at <sha7>: <what the code does now>` |
| 5 | Verified finding whose fix needs a public API change, a test or type weakened, or edits outside the files it names | `surface` with that reason |
| 6 | Verified finding that still holds | `apply` |
| 7 | Other comment | the gate table's decision |

`Should-fix` and `Nice-to-have` findings from `/critical` are recorded in the pack and change nothing.
A `report-gate` or `report-optimality` entry is never auto-applied: it is classified `discussion` in Phase 3.
A `decline` without `--resolve-all` is reported and its thread stays open.

```text
# correct — a verified pr-reviewer finding: one read of the code, then apply
finding issue@src/jobs/sync.ts:88 (fp:v2:…) → reads sync.ts:80-95 → `=== null` still there → apply

# incorrect — re-scoring a finding the verifier already confirmed
finding issue@src/jobs/sync.ts:88 → Skill("critical", "code") → Skill("confidence", "analysis") → 87% → apply
```

### Phase 5 — Pack

Write `.agent/<branch>/suggestion-pack.md` per PR from [`templates/suggestion-pack.md`](./templates/suggestion-pack.md): every `apply` entry with `path:line`, the proposed edit, the author and comment ID, and its judgment evidence.
Order it: when B builds on A, A goes first; when two `apply` entries contradict each other, move both to `surface` with the contradiction named.
When an `apply` comment flags one row of a table in an agent prompt doc, widen that entry to the whole contract per [`rules/contract-sweep.md`](./rules/contract-sweep.md).

### Phase 6 — Apply

| PRs in this run | Applier |
| --- | --- |
| 1 (always under `--watch` and inside `review-loop`) | **This context.** Run the [worker template](./rules/handoff.md#worker-prompt-template)'s *What to do* steps against the pack. |
| ≥ 2 | **One generic sub-agent per PR, all in one message**, each given the filled template; this context does not edit, commit, push, or resolve. Spell the type as the dispatch tool lists it (`general-purpose` or `general`), per [`review-loop`'s dispatch rule](../../quality/review-loop/rules/apply-worker.md#dispatch). |

**Why:** this context already read every comment and judged it, so a lone worker would only re-read the same context ([`references/apply-context.md`](./references/apply-context.md)).

The worker template owns the apply contract: one commit per applied comment, one full check before the push, the intent re-proof, one push, then reply `Addressed in <sha>` and resolve each addressed thread.
Applying never re-judges a pack entry and never touches a file the pack does not list.

### Phase 7 — Report

```markdown
## Implement-Suggestion Results

| PR | Branch | Applied | Declined | Surfaced | Skipped | Commits | Pushed | Resolved | Re-proof |
|----|--------|---------|----------|----------|---------|---------|--------|----------|----------|
| acme/web#1234 | fix/foo | 3 | 1 | 1 | 2 | abc1234, def5678, 9a0bcde | ✓ | 3/3 | AC-2 pass |
| acme/web#1278 | feat/bar | 0 | 0 | 2 | 1 | — | — | 0/0 | no region |
```

`Commits` lists one SHA per applied comment.
`Resolved` is `<threads-resolved>/<applied-with-a-thread>`; `issues`, `review`-summary, and `report-*` entries have no thread and are excluded.
`Re-proof` is the worker's last `RUN:` line, `none affected`, `no region`, or `blocked: <failing ids>`.
Then per PR list **Applied** (comment, author, one-line summary, SHA, thread status), **Declined** (comment, reason, AC id when row 1 decided), **Surfaced** (comment, reason; thread left open), and **Skipped** (comment, reason).

Then write the fast-lane lessons, one per event, with `R="$(cd -P "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/implement-suggestion}/../../.." && pwd)"`; make each `CALL` it prints, and skip on `skip` or a missing tool:

- A verified finding declined by row 1, or whose thread a person declined (a won't-fix or by-design reply, or the PR author's 👎): `node "$R/agents/shared/scripts/lessons.mjs" write --fp <its fp:v2 fingerprint> --direction suppress --pr <n> --trigger declined --lesson "<≤ 200 chars: why this is not a defect here>"`.
- A person's comment you applied that names a defect: `node "$R/scripts/record-comment-relevance.mjs" --human-comment --repo <owner/repo> --pr <n> --path <path> --line <line> --finder <finder> --class <defect class> --lesson "<≤ 200 chars: what to check>"`, finder and class from `fingerprint.mjs`'s lists; it writes only when the reviewer did not flag that spot.

## Free-text mode

When `$ARGUMENTS` is prose, a pasted comment, or a comment permalink without a PR worktree:

1. Judge it once with the Phase 4 gates.
2. Apply it in the **current** working directory when the decision is `apply`; otherwise report it.
3. Do **not** commit or push.

## Hard rules

- **One commit per applied comment.** Each message cites its comment, so `git log` maps one-to-one to the resolved threads.
- **Resolve every addressed thread, and only those.** Never resolve a thread whose fix is not on the remote; a thread is closed without a fix only under `--resolve-all`, with an honest reply.
- **Never green-wash.** A comment leaves the open set only through a fix that landed or a written reason; a real issue that can be neither applied nor honestly declined stays open and is surfaced.
- **Never edit a sealed intent row, and never apply a fix that contradicts one.**
- **Never push with `--force`, `--force-with-lease`, or `--no-verify`, and never auto-rebase** — surface and stop.
- **Never delete or weaken a test or a type** to make a suggestion fit.
- **No new PRs.** Push to existing branches only; never run `gh pr create`.
- **Never fix CI.** Red CI belongs to `ci-auto-fix`; applying comments and getting CI green together is `review-loop`. Under `--watch`, check state is only a stop reason.

## Prerequisites

| Dependency | Required? |
| --- | --- |
| `gh` CLI (authenticated) | **Yes** in multi-pr mode — stop and ask the user to install it |
| `git`, `/critical`, `/confidence` | **Yes** |
| `gw` CLI | Strongly recommended; required for two or more PRs |
| `intent` skill (`scripts/intent.mjs`) | Only when a PR body holds an `<!-- intent:v1 -->` region |

## Rules

| Rule | When it loads |
| --- | --- |
| [`input-parsing`](./rules/input-parsing.md) | Phase 0 |
| [`worktree-resolution`](./rules/worktree-resolution.md) | Phase 1, without `--worktree` |
| [`comment-fetching`](./rules/comment-fetching.md) | Phase 2 |
| [`comment-classification`](./rules/comment-classification.md) | Phase 3 |
| [`contract-sweep`](./rules/contract-sweep.md) | Phase 5, when an `apply` comment flags one row of a table in an agent prompt doc |
| [`handoff`](./rules/handoff.md) | Phase 6 — the worker template |
| [`watch-mode`](./rules/watch-mode.md) | `--watch` |
| [`resolve-all`](./rules/resolve-all.md) | `--resolve-all` |
