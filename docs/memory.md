# Memory

The skills here learn from their own runs through two lanes.
The **fast lane** is a short-lived lesson in [LoreKit](https://lorekit.io), written when a run fixes a failure and read on the next run that touches the same code.
The **slow lane** is your repo's own files: `AGENTS.md`, review lenses, intent profiles, and review filters.
A lesson that keeps proving itself moves from the fast lane into the slow lane by a PR a person reviews, and the repo files always win.

Memory is optional.
Without a LoreKit connection every read and write is skipped, and the runs behave as they do with an empty store.

## The two lanes

| | Fast lane | Slow lane |
| --- | --- | --- |
| Where | LoreKit, scope `repo::<owner>/<repo>` | `AGENTS.md`, `.agents/review/lenses/`, `.agents/intent/profiles/`, `.review.yaml` `filters:` |
| Written by | a skill, on one deterministic event | a person, or atelier's promotion PR |
| Lifetime | 60 days, refreshed each time the failure is seen again | until someone edits the file |
| Read | at the start of the next related run, at most 5 lessons and 1 KB | every run, by the agent reading the repo |
| Authority | advisory; the agent weighs it | the repo's rules |

The fast lane exists so a fix pays off on the next PR, before anyone has written it down.
The slow lane is where a rule belongs once it has proven itself, because a teammate can read it, review it, and change it.
A read drops every archived lesson and every key listed in `.agents/memory/promoted.txt`, so a lesson never lives in both lanes.

## What gets remembered

Every lesson has a key that says what failed and where.
Three kinds exist:

| Prefix | Key | Written when |
| --- | --- | --- |
| `reviewer::` | `reviewer::<finder>:<class>@<dir>/**` | a verified review finding is declined (`suppress`), or a human finds a defect the reviewer missed (`amplify`) |
| `aw-verify::` | `aw-verify::<profile>:<item>@<dir>/**` | an acceptance criterion failed, then passed after a fix commit |
| `ci::` | `ci::<job>:<error-code>`, plus `@<dir>/**` when written with `--path` | a red CI check went green on a fix that touched no test |

Each write is triggered by an event a script can check, never by the model deciding something felt worth remembering.
A lesson is at most 200 characters.

## Where each skill reads and writes

| Skill | Reads | Writes |
| --- | --- | --- |
| `branch-reviewer`, `pr-reviewer` | `reviewer::` lessons for the changed files, before the finders run | — |
| `implement-suggestion`, `review-loop` local mode | — | `reviewer::` `suppress` when a verified finding is declined |
| `record-comment-relevance.mjs --human-comment` | — | `reviewer::` `amplify` when a human catches a missed defect |
| `intent`, `aw` | `aw-verify::` lessons (and `ci::` in `aw`) for the files the change will touch, before sealing criteria | — |
| `aw-verify` | — | `aw-verify::` when a criterion failed and then passed |
| `ci-auto-fix`, `prepare`, atelier Build | `ci::` lessons, before the first edit | `ci::` after a red check went green |
| atelier Promote | proven lessons | the slow-lane PR, then archives the lessons it moved |

An `amplify` lesson briefs the review finders.
A `suppress` lesson goes only to the step that filters findings, so it can silence a class the repo declined but never steers what the finders look for.

## Keys in a monorepo

A path-keyed lesson folds to its **package root**: the nearest directory holding `package.json`, `project.json`, `go.mod`, `Cargo.toml`, or `pyproject.toml`.
The repo root's own manifest does not count, and a path in no package keeps its immediate directory.
So the same failure in `src/invoice/` and `src/tax/` of one package is one key, and its count grows instead of splitting in two.

A read sends the changed files to LoreKit's `memory_search` as `paths` (past 1000 files, their parent directories).
The server filters by key glob before applying the limit and ranks the most specific key first, so a relevant lesson does not drop out on a large PR.
A `ci::` key carrying a package glob promotes into that package's `AGENTS.md`.

## Promotion: fast lane to slow lane

Atelier runs the promotion step once per run, after Deliver.
A lesson is **proven** when either holds:

1. **Recurred:** seen at least 3 times, on at least 2 different PRs.
2. **Prevented:** applied on at least 2 different PRs, and the failure has not been seen since it was first applied.

Every other lesson stays where it is.

| Lesson | Moves into |
| --- | --- |
| `reviewer::` `suppress` | a `filters:` entry in the `.review.yaml` next to its code |
| `reviewer::` `amplify` | a lens in `.agents/review/lenses/` scoped to its glob |
| `aw-verify::` | a profile item in `.agents/intent/profiles/` |
| `ci::` | a bullet under `## CI lessons` in the package's `AGENTS.md`, or the root one |

All proven lessons go into one `chore/promote-lessons-<date>` PR that atelier never merges, because it changes the repo's instructions.
The lessons are protected while that PR is open, archived once it merges, and left live if it closes unmerged.

## Grooming

The store cleans itself without a separate job:

- Every write sets a 60-day TTL, and each new sighting refreshes it, so a lesson that stops recurring expires.
- A grooming policy, created once by `atelier setup`, archives lessons older than 30 days that were seen once and never opened.
- Promotion archives near-duplicate keys into the live one and archives any lesson that already lives in a repo file.

Protected lessons and lessons named by an open promotion PR are never archived.
The full decision table is in atelier's [`promote.md` § Grooming](../skills/workflow/atelier/rules/promote.md#grooming).

## Running with and without LoreKit

[`agents/shared/scripts/lessons.mjs`](../agents/shared/scripts/lessons.mjs) builds every key, value, and call; skills never build one by hand.
It runs in one of three arms:

| Arm | When | Behaviour |
| --- | --- | --- |
| `off` | `AW_MEMORY=off`, no LoreKit tools, or no `repo::` scope | prints `LESSONS: arm=off loaded=0`; the run continues |
| `file` | `EVAL_LOREKIT_STUB=<memories.jsonl>` | reads that file and appends writes to `ops.jsonl` beside it, for evals |
| `on` | otherwise | prints the LoreKit calls to make |

Every call is best-effort: a failed or missing call is skipped and never stops a run.
Set `AW_MEMORY=off` to opt out for one run.

## What a run reports

Atelier exports the fast lane on its Build record as `memory.arm`, `memory.loaded`, `memory.ids`, `memory.bytes`, `memory.applied`, and `memory.applied_count`.
`applied` is computed from the run's artifacts by `lessons.mjs applied`, never from the model's own account.
The run's terminal block prints `PROMOTE: <n> keys → <PR> | none proven | skipped: memory off`.

## How it is measured

Each `memory-*` eval case runs the same prompt against different stores, so only the memory differs:

| Arm | Store | Shows |
| --- | --- | --- |
| `on` | the lesson | lift over `off` |
| `off` | empty | the baseline |
| `noise` | unrelated lessons | that irrelevant memory does no harm |
| `migrated` | the lesson archived, with the rule in a repo file | that promotion loses nothing |

The cases cover review suppress and amplify, an intent criterion, a CI lint fix, promotion, and the monorepo key fold.
How to run them and read the arms: [`evals/README.md`](../evals/README.md) and [`evals/memory-fixtures/`](../evals/memory-fixtures/README.md).
One question is still open: whether folding a `suppress` lesson to the whole package hides real bugs; the `memory-monorepo-suppress-*` cases measure it and have not been run yet.

## Other memory in this repo

- [`/persistent-memory`](../skills/authoring/persistent-memory/SKILL.md) keeps plain-markdown notes across sessions; it is separate from the fast lane.
- `pr-reviewer` keeps one state record per PR (`pr-review-state`) so a re-review knows what it already reviewed; it expires 7 days after the PR goes quiet.
- `ci-auto-fix`, `ideate`, `improve`, and `deployment-verify` have their own LoreKit buckets.

Every bucket, its tag, scope, and lifetime is listed in [`memory-buckets.md`](../agents/shared/rules/memory-buckets.md).
