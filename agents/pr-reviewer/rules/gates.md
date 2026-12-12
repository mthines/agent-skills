---
title: pr-reviewer — gate criteria and Step 1.8
impact: HIGH
tags:
  - pr-reviewer
  - gates
---

# pr-reviewer — gate criteria and Step 1.8

**Read at Step 1.8 by every run that evaluates gates** (under `--skip-gates`, read *Gate states* only, for the `⏭️` cell rule).
Owns the three graded gates, CI's informational note, and the Step 1.8 procedure.
`finalize/gates.mjs` computes every gate and the verdict from `judgments.json`; this file says what the model judges and records.
Rationale: [`../references/gate-rationale.md`](../references/gate-rationale.md).

## Contents

- [Gate criteria](#gate-criteria)
  - [Gate states](#gate-states)
- [Gate 3 thread fields](#gate-3-thread-fields)
- [Step 1.8: Run pre-merge gate checks](#step-18-run-pre-merge-gate-checks)

---

## Gate criteria

The gates keep their historical numbers, because `finalize.mjs` and the report key on them (`g3`, `g4`, `g6`).

- **Gate 3 — Prior review feedback.** Every prior review thread, from a bot or a human, is resolved, answered, or non-blocking.
- **Gate 4 — Self-review signals.** No debug leftovers, commented-out code, unfinished markers, conflict residue, test focus, unjustified suppressions, placeholder output, or committed secrets on new lines.
- **Gate 6 — Code review.** The finder and verifier pass (Phases D–E) leaves no blocking finding.
- **CI (informational).** Reported in `CI_NOTE`, never a gate row, never in the verdict.

The description-versus-code check is the intent finder's job ([`finders.md`](./finders.md#the-intent-finder-reads-the-sealed-criteria)), and it reports through Gate 6 like every other finding.

### Gate states

- Gate 4 is **hard**: ✅ or ❌, and ❌ fails the PR.
- Gates 3 and 6 are **tri-state**: ✅, ⚠️ (open but not blocking, which passes), or ❌ (a blocking item, which fails).
- The verdict is **FAIL** when any gate is ❌, **WARN** when none is ❌ and Gate 3 or 6 is ⚠️, and **PASS** otherwise.
- CI never moves the verdict. A red check the diff demonstrably causes is a Gate 6 finding on this reviewer's own evidence.

**Gate 3:**

| Status | Condition |
|---|---|
| ✅ | `OPEN_BOT_COMMENTS[]` is empty. |
| ⚠️ | Threads are open, but none is both **blocking** and **unanswered**. |
| ❌ | At least one open thread carries a **blocking** ask that nobody has answered. |

An open thread is **answered** when it has at least one reply after its root comment — a fix
announcement, a rationale for declining, a counter-argument — or when this run's Step 2.9c
classified it `declined` / `acknowledged` but the `resolveReviewThread` mutation failed. An
answered thread is bookkeeping: the ask has been engaged with and only the Resolve click is
missing, which is not a defect in the PR. A reply by the thread's **own** author is not
engagement and does not count — see Step 1.0's `answered` field for why that case needs no
carve-out. The open-threads checklist renders on ⚠️ exactly as it does
on ❌, so no open thread disappears from the report — only the verdict changes.

**Gate 6:**

| Status | Condition |
|---|---|
| ✅ | No finding survived the pipeline. |
| ⚠️ | Findings survived, but none is blocking. |
| ❌ | At least one **blocking** finding survived. |

A finding is **blocking** only if it is broken behaviour, security (auth bypass / injection / secret leak / CSRF), data loss/corruption, or misimplemented intent — the same bar as the Step 3 verdict table, applied to the findings decorated `(blocking)` at Step 2.9 (`conventional-comments.md`). Everything else — `suggestion`, `question`, `nitpick`, and any non-blocking `issue` — is non-blocking and yields ⚠️ at most.

**Gate 3 applies that same bar to the other bot's own decoration** — and only to a decoration on this closed list, matched on the raw root comment by `BLOCKING_DECORATION_RE` in [`finalize/gates.mjs`](../scripts/finalize/gates.mjs) — never to a fresh adjudication of the finding by this reviewer:

| Decoration on the thread's root comment | Example | Blocking |
|---|---|---|
| a `(blocking)` marker | `issue (blocking): token is never refreshed` | yes |
| a bare `issue:` conventional-comment prefix at a line start | `issue: token is never refreshed` | yes |
| `Severity: Critical` or `Severity: High` | `Severity: high` | yes |
| Cursor Bugbot's label line `Critical Severity` or `High Severity`, alone on its line, bold or not, also inside `<!-- … -->` | `**High Severity**` | yes |
| Cursor Bugbot's `Medium Severity` / `Low Severity`, or `Severity: Medium` / `Low` | `**Medium Severity**` | no |
| anything else, including "high severity" inside a sentence | `this looks high severity to me` | no |

**Why:** Bugbot's `High Severity` makes the same claim as `Severity: High`, so the two grade the same; a reply from anyone but the bot answers the thread and drops ❌ to ⚠️. Reading another bot's comment and deciding for it how serious it *really* is puts words in its mouth, which Step 1.0 already forbids for the `ask` text. An undecorated or unparseable ask is read as **non-blocking**, the same way an unreadable thread state is read as not-open: the reviewer never manufactures a severity it cannot evidence. If that ask is in fact serious, this run's own review pass finds it and files it under Gate 6, where it blocks on this reviewer's own evidence.

`--skip-gates` bypasses Gates 3 and 4 and runs only the review pass (Gate 6).
Those gates then render `⏭️` in the gate strip, with the Details cell holding the carried prior text plus its `(carried from …)` suffix when Step 2.5c dispositioned the row `CARRY`, and `not evaluated this run` otherwise.
`⏭️` never counts as a failure and never changes the verdict.

## Gate 3 thread fields

Captured at Step 1.0 for each open root comment in `OPEN_BOT_COMMENTS[]`; `finalize/gates.mjs` grades Gate 3 from them.

- For each stored entry, capture seven fields — three so Gate 3 can render an actionable, linkable
  checklist (see *Gate 3* and `OPEN_THREADS_LIST`), two so it can label the thread's author, and two
  so it can grade the gate. The label fields are `author` (the thread root's `user_login`) and
  `is_bot` (from `user_type == "Bot"`, per the fetch above), passed straight into each
  `OPEN_THREADS[]` payload item so the renderer tags the bullet `(bot · \`login\`)` or
  `(human · \`login\`)`. The three checklist fields are:
  `path:line` (the anchor), `url`
  (the comment's `html_url` permalink from `/tmp/prior-comments.json`), and `ask` — the comment's
  own lead line, **truncated, not paraphrased**: take its first sentence (or its `suggestion:` /
  `issue:` conventional-comment line), strip noise like `(non-blocking)`, and cut to ~12 words with
  a trailing `…` if longer. Only the root comment of each thread needs an
  entry; skip reply comments (`in_reply_to_id` set) — but see `answered` below, which is read
  from their existence.
- Also capture the two grading fields Gate 3's tri-state consumes (*Gate states*):
  - `blocking` — true only when the comment carries an explicit blocking decoration of its own: a
    `(blocking)` marker, an `issue:` conventional-comment prefix, or an equivalent severity label
    the authoring bot supplied. **Read this off the raw comment body before the `ask` truncation
    runs** — that truncation strips conventional-comment severity decorations as cosmetic noise
    (`(non-blocking)` and `(blocking)` alike, since both are metadata rather than the ask), so
    reading it afterwards would grade on a string the renderer has already emptied of the signal.
    Anything undecorated or unparseable is `false`; never infer severity by
    reading the code the comment points at (*Gate states*).
  - `answered` — true when the thread has at least one comment with `in_reply_to_id` pointing at
    the root **whose author is not the root comment's own author**, or when Step 2.9c classified
    the thread `declined` / `acknowledged` and its resolve mutation failed (that classification's
    evidence is the PR author's words, so it is someone else's engagement too). The reply's
    *wording* is never parsed: a reply is engagement
    whatever it says, and the prose test this gate already rejects for resolution
    (`prior-comment-awareness.md § Thread state`) is no better at judging engagement.
    **Self-replies do not count**: a bot restating its own open finding is not engagement.

## Step 1.8: Run pre-merge gate checks

Skip this step under `--skip-gates`.
Collect every gate finding before moving on; never stop at the first failure.

**Gate 2 — CI status** (reported, informational — excluded from the gate strip and the verdict)
Read the CI checks output (Step 1.1 command C). List every failing or still-pending
check by name, and — where the output makes it readable — say what each failure is on.
Result: PASS (✅, all green) or WARN (⚠️) with the failing check names, for reporting purposes only —
it never feeds `FAILING_GATE_COUNT` or `WARN_GATE_COUNT`. **Never ❌** — see
*Gate states*. Report the detail in `CI_NOTE`; a red check the diff demonstrably causes is filed
under Gate 6 instead, on this reviewer's own evidence.

**Gate 3 — Unresolved prior review feedback**
Use `OPEN_BOT_COMMENTS[]` from Step 1.0, which already restricts admission to comments whose thread
state was read and is `isResolved == false` — an unknown or unpaged thread is excluded there, not
here, so it can never fail this gate.
Finding format: one line per unresolved item, rendered as a **clickable entry with the thread's own
lead line** `- [\`<path>:<line>\`](<url>) — <ask> (<bot|human> · \`<author>\`)` using the Step 1.0
fields — the author clicks straight through to each thread instead of hunting for a bare `path:line`.
Whenever any thread is open — ⚠️ as well as ❌ — this list renders **inside** the `Review details`
accordion as `OPEN_THREADS_LIST`, and the accordion's own `<summary>` carries `OPEN_THREADS_SUFFIX`
(the open count, plus the blocking subset on ❌), so the collapsed report still shows *that* threads
are open and *how many block*; the accordion's Gate 3 Details cell stays terse — `<N> unresolved
review thread(s) — see the thread list below`.

Result: PASS (✅), WARN (⚠️), or FAIL (❌) — the same tri-state `gate3()` implements
(`agents/pr-reviewer/scripts/finalize/gates.mjs`, self-tested), graded on the `blocking` and
`answered` fields Step 1.0 captures (*Gate states*):

- ✅ — `OPEN_BOT_COMMENTS[]` is empty.
- ❌ — at least one entry has `blocking == true` **and** `answered == false`.
- ⚠️ — otherwise: threads are open, but every one of them is non-blocking, already answered, or
  both.

Rationale for grading by severity, and where the severity itself comes from (the other bot's own decoration, never this reviewer's re-adjudication): see *Gate states* above.

**Gate 4 — Self-review signals**
This is a coarse safety net for the residue a careful author strips out before pushing — not a style or design review (Gate 6 owns those). It scans **only `+`-prefixed additions** for a fixed set of unambiguous "this was never self-reviewed" tells, which is exactly why it is green on almost every PR: a clean diff simply does not contain these artifacts, so the gate stays quiet and only trips when genuinely unfinished or debug material was committed. Treat a green result as "no smoking guns", not "the code is good".
In `full` mode: read the full PR diff (Step 1.1 command B).
In `incremental` or `incremental-quick` mode: read `REVIEW_DIFF` (the delta from Step 1.2b) — only new additions since the prior review can introduce new debug logs or stubs.
Flag any of the following when it appears on a `+`-prefixed line:
- **Debugging leftovers** — `console.log` / `console.debug`, `print` / `pp`, `debugger`, `breakpoint()`, `binding.pry`, `fmt.Println`, `dbg!`, `System.out.println`, and similar trace calls added for local debugging.
- **Commented-out code** — a block of real code disabled with comment syntax instead of deleted (distinct from explanatory prose comments).
- **Unfinished markers** — `TODO`, `FIXME`, `HACK`, `XXX`, `WIP`, `TEMP`, or a `TODO(owner)` that this PR does not resolve.
- **Merge-conflict / rebase residue** — `<<<<<<<`, `=======`, `>>>>>>>` markers left in a file.
- **Test focus / silent skips** — `.only` / `fdescribe` / `fit` (which quietly drop the rest of the suite) and newly added `.skip` / `xit` / `@pytest.mark.skip` with no reason given.
- **Newly added suppressions without justification** — `eslint-disable`, `// @ts-ignore` / `// @ts-nocheck`, `# noqa`, `# type: ignore`, `#nosec`, `//nolint` introduced on a new line with no explanatory comment.
- **Obvious unreviewed AI / placeholder output** — narrator comments ("Here's the function that…", "This code does…"), `lorem ipsum`, `foo`/`bar`/`baz` stand-ins shipped as real values, uncustomised scaffold text, or a body that plainly contradicts its surroundings.
- **Committed secrets or local noise** — apparent hardcoded credentials/tokens/API keys on a new line, inlined `.env` values, or stray absolute local paths.
Scope discipline: flag only what is on new (`+`) lines and unambiguous. Do not moralise about naming, structure, or approach here — a borderline judgement call belongs in Gate 6 as a finding, never in this gate. One clear signal is enough to fail it.
Prose-vs-code carve-out: a `+` line that **names or enumerates** one of the patterns above as its subject matter — documentation, a rule file, a checklist, a test fixture, or a review agent's own marker list — is not a hit; only a line that **is** the artifact (an actual unfinished marker, an actual suppression, actual conflict residue, an actual debug call) counts. Concrete test: would deleting the pattern from this line remove leftover work, or remove the sentence's meaning? Removes leftover work → flag it. Removes the meaning → skip it. Apply the same test to every bullet above except the credentials half of **Committed secrets or local noise** — that is, apparent hardcoded credentials, tokens, API keys, and inlined `.env` values — not just the unfinished markers. Those are exempt from the carve-out because a credential is harmful by its mere presence, whatever the surrounding sentence is doing: flag one on a `+` line even when it is the subject matter of documentation or a fixture. Concrete test for the exempt half: is the value an explicit placeholder (`<YOUR_API_KEY>`, `sk-xxxxx`, `changeme`, a documented vendor example key) or visibly redacted? Placeholder or redacted → skip it. Real-looking secret → flag it, in prose as much as in code. The other half of that bullet — stray absolute local paths — is **not** exempt: a path is leftover work rather than a live hazard, so it takes the general test above (a doc, rule file, or fixture line that names an example path as its subject matter is skipped; a path baked into code or config as a real value is flagged).
Finding format: `file:line — description`.
Result: PASS or FAIL with finding text.
