---
title: PR description contract — the shared narrative + length rules
impact: HIGH
tags:
  - create-pr
  - review-loop
  - pr-description
  - single-source-of-truth
---

# PR description contract

The single source of truth for **what a good PR body looks like** and **how to
write it**. Two skills consume this contract:

- `create-pr` — writes the initial body when it opens the draft PR.
- `review-loop` — refreshes the body after the loop converges, so the
  description matches the code that actually shipped (fixes applied during the
  loop can drift the diff away from `create-pr`'s first draft).

Both apply the same body via `gh` (`gh pr create --body …` for the first write,
`gh pr edit --body …` for a refresh). This file owns the contract; neither skill
restates it.

## Length budget — the hard rule

A reviewer should read the entire description in **under 30 seconds**. Concretely:

- **Body target: ≤ 25 rendered lines.** Hard ceiling: 40. Tables, checklists, and blank lines all count toward this.
- **Why: 1–2 sentences.** Not paragraphs.
- **What changed: 2–4 bullets, one line each.** No sub-bullets, no code blocks inside bullets.
- **How to verify: ≤ 3 lines.** Prefer a single command over prose.
- **Notes for reviewers: optional. If present, ≤ 2 sentences.** Move implementation detail into code comments or PR review threads, not the body.

If you can't fit the change inside this budget, the PR is probably too big — stop and offer the user `/create-pr --split` instead of expanding the description.

**The media region is exempt.** Everything between `<!-- attach-media:v1 -->` and `<!-- /attach-media:v1 -->` (see [Media](#media-screenshots-and-recordings)) is uploaded screenshots and recordings, not prose.

**So is the verify report.** On the author's own PR, `aw-verify` keeps its report at the end of the body, between `<!-- verify:report -->` and `<!-- /verify:report -->`; only its script writes that region (the `aw-verify` skill's `rules/pr-comment.md`).

## Page order — what a reviewer sees

The body reads top to bottom as what, why, and then the proof; nothing is stated twice.

| # | Part | Shown | Written by |
| --- | --- | --- | --- |
| 1 | The narrative: the template's summary, or Why and What changed | open | you |
| 2 | One metadata table when the template has one: ticket, preview, flag | open | you |
| 3 | The verify report: verdict, open items, criteria rows, media, then a closed Details block | open, Details closed | `verify-comment.mjs` |
| 4 | The sealed criteria: the rendered criteria rows inside the verify report, and the raw `<!-- intent:v1 -->` and `<!-- intent-report:v1 -->` regions in one closed fold nested in Details, above its metadata line (last in the body while the report has no Details) | table open, raw regions closed inside Details | `aw-verify intent` (create-pr Step 6.3); `intent.mjs --publish` alone leaves bare text and is never the last write |

- **A repo PR template wins over the lean default, every run.** Check the template locations in Step 1 first; with one, the body is the template filled in, and you add no `Why`, `What changed`, `How to verify`, or `Notes for reviewers` headings the template lacks. The Summary carries the why in 1–2 sentences, then at most 3–4 one-line bullets for what changed and anything a reviewer must know; the proof comes from the verify report, not from a "How to verify" section.
- The metadata table keeps the template's header (`| Desc. | Value |`) and these rows, in this order, one per fact that exists: `Ticket`, `Preview link`, `Feature flagged`. Drop a row only when it has no value; never write `N/A` or a placeholder.
- `Feature flagged` holds the flag name in backticks and `(existing)` when the flag was already in the repo or `(new)` when this PR adds it. A change with no flag omits the row and carries the `<!-- atelier:no-flag — … -->` marker; a flagged change that needs no new contract carries the same marker with its reason.
- Put the ticket in the metadata table as a `Ticket` row, `Part of [AI-123](<url>)` (or `Closes …`), never as a loose line; the words stay, because the tracker reads them.
- Deep-link the preview row to the page the change touches, `[Open /<route>](<preview>/<route>)`, the route of the first `ui:` criterion.
- A note added after the PR opens goes in the narrative, above part 3; never between a `<details>` tag and a script-owned region, where it hides inside the fold.
- Never write a door, verify, or not-covered paragraph: the door lives in the sealed region, the verify steps and what was not checked in the report.

```markdown
<!-- ❌ WRONG — loose ticket line, bare preview, a door paragraph the sealed region already holds -->
Part of AI-3854
| Preview link | https://app-git-x.preview.com |
Door: two-way. One placement prop…

<!-- ✅ RIGHT — template header, fixed row names -->
### Overview

| Desc.           | Value                                                    |
| --------------- | -------------------------------------------------------- |
| Ticket          | Part of [AI-3854](https://linear.app/acme/issue/AI-3854) |
| Preview link    | [Open /agent0](https://app-git-x.preview.com/agent0)      |
| Feature flagged | `USE_AGENT0_PERSISTENT_SIDEBAR` (existing)               |
```

The preview link is the branch's Vercel preview, `https://<project>-git-<branch-slug>.<preview-domain>/<route>`: read it from the PR's Vercel check or comment, never guess it.

## Core principles

1. **Narrative over checklist.** Reads like prose explaining a decision, not a bullet-point manifest of every file touched.
2. **Why first, then what, then how to verify.** Motivation drives understanding. A reviewer should be able to predict the diff after reading the description.
3. **Group by concept, not by file.** Don't enumerate every changed file — describe the *ideas* the change introduces.
4. **No filler.** Skip empty checklists, stock "Code follows guidelines" boxes, and boilerplate that adds noise without information.
5. **One line per bullet.** If a bullet wants a follow-up clause, it's two changes — split or cut the second.

## Step 1: Gather information

Run these in parallel:

```bash
git branch --show-current
git log main..HEAD --oneline
git diff main...HEAD --name-status
git diff main...HEAD --stat
git diff main...HEAD              # full diff — needed to understand intent
```

Also check for a PR template:

```bash
# Common template locations (check all)
ls .github/pull_request_template.md \
   .github/PULL_REQUEST_TEMPLATE.md \
   .github/PULL_REQUEST_TEMPLATE/ \
   docs/pull_request_template.md \
   PULL_REQUEST_TEMPLATE.md 2>/dev/null
```

When **refreshing** an existing PR (the `review-loop` case), diff against the
PR's base branch and read the PR's current body first, so the refresh is a
minimal edit rather than a rewrite — keep the reviewer's mental model stable.

## Step 2: Understand the narrative

Before writing anything, answer these questions for yourself by reading the diff:

- **What problem or goal motivated this change?** (the *why*)
- **What is the core idea of the solution?** (one sentence — the *headline*)
- **What are the 2–4 conceptual moves the diff makes?** (not files — concepts)
- **What should a reviewer pay extra attention to?** (risk areas, judgment calls, follow-ups)
- **How was it verified?** (tests added, manual checks, scenarios covered)

If you can't answer these from the diff alone, ask the user — don't pad the description with guesses.

## Step 3: Choose output format

**Branch A — Repository has a PR template:** Use it. Fill each section with the *narrative* version (short, focused, no filler). Leave optional sections empty rather than padding with `N/A` boilerplate. A screenshots, recording, or demo section is filled only by `create-pr` Step 6.2 with real uploaded media; until then, leave it empty and never write a placeholder (see [Media](#media-screenshots-and-recordings)). Keep checkbox lists if the template has them, but only check what genuinely applies.

**Branch B — No PR template:** Use the lean default below. Do not invent extra sections.

One worked example of each branch — plus a bug fix and a **bad** verbose one to recognise — lives in [`description-examples.md`](./description-examples.md).

### Lean default (when no template exists)

```markdown
## Why

[1–2 sentences. The problem or user-visible outcome. Link the issue if there is one. Don't restate the title.]

## What changed

- [Conceptual change 1 — one line]
- [Conceptual change 2 — one line]
- [Conceptual change 3 — one line]

## How to verify

- [Single test command or one scenario, one line]

## Notes for reviewers

[Optional, ≤ 2 sentences. Skip this section entirely if there's nothing load-bearing to flag.]
```

Aim for **2–4 bullets** under "What changed". If you have 6+, the PR is too big or you're enumerating files instead of concepts.

## Media (screenshots and recordings)

Screenshots and recordings reach the body only through `Skill("attach-media", …)`, which uploads each file to GitHub and writes one owned region.

- **Never write a placeholder** for media: no `TODO: add screenshots`, no `<!-- screenshots -->`, no `N/A`, and no local `.agent/…` path a reviewer cannot open.
- **The region is a single owned block**, delimited by `<!-- attach-media:v1 -->` … `<!-- /attach-media:v1 -->`, and appears at most once per PR.
- **It is exempt from the length budget**, and **a refresh preserves it verbatim**, markers included, wherever it sits in the body.

```markdown
<!-- ❌ WRONG -->
## Screenshots
<!-- Add screenshots here -->

<!-- ✅ RIGHT — written by attach-media, kept verbatim on refresh -->
## Screenshots
<!-- attach-media:v1 -->
![Settings page with the new toggle](https://github.com/user-attachments/assets/1f0c…)
<!-- /attach-media:v1 -->
```

## Step 4: Write the title

- Imperative mood, specific, under ~70 chars.
- Follow Conventional Commits if the repo uses them: `type(scope): brief description`.
- Good: `fix(auth): refresh token when API returns 401`
- Bad: `Bug fix`, `Various improvements`, `feat: stuff`

## Step 5: Length self-check (before writing the body)

Count the rendered lines of the body, **skipping any `<!-- attach-media:v1 -->` region, any `<!-- verify:report -->` region, and any `<!-- intent:v1 -->` region** — each is written by a script and kept verbatim on refresh. If the remaining body is over 25, cut. Common cuts:

- **Collapse "Notes for reviewers"** unless it flags a real risk or judgment call. "We chose X because Y" usually belongs in a code comment.
- **Drop "internal narration"** — explanations of memo deps, useEffect timing, and other implementation detail that a reviewer will read in the diff anyway.
- **Merge bullets that share a verb.** "Added X. Added Y. Added Z." → one bullet listing the three.
- **Cut "How to verify" prose** — one command beats three sentences.
- **Drop sub-bullets entirely.** If a bullet needs a sub-bullet, split it into two top-level bullets or remove the detail.

If you've cut as much as you can and it's still over 40 lines, the PR is too big. Stop and offer the user `/create-pr --split` before pushing.
