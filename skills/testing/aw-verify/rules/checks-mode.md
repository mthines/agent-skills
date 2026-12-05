---
title: Checks mode — prove a non-UI diff's criteria with recorded test runs
impact: HIGH
tags:
  - checks-only
  - acceptance-criteria
  - proof
  - autonomous-workflow
---

# Checks mode

Read when the caller passed `run checks`, or a bare `run` on a diff with no UI file (`ui-verify`'s `is-ui-diff.mjs` prints `UI_DIFF: no`); `run local` on such a diff runs the local stack instead.
Also read when a committed path rule names `env: checks` for a diff that **does** touch a UI file (`ui.yml`'s `verify:` block, [`config.md § verify`](./config.md#verify--path-scoped-environments)): that is the repo's own, explicit, committed opt-out, so render with `--ui-diff yes --reason "the path rule says checks"` ([Required means verify or fail](#required-means-verify-or-fail)) — never reach this mode on a UI diff for any other reason.
A non-UI diff still needs proof: the criteria it claims, and a run showing each one holds.
Checks mode supplies that run without a browser, a stack, or `.agents/aw/environments.yml`, and writes it in the same format as every other run: the PR's `intent` region and an `aggregate` region in [`report.md.template`](../templates/report.md.template)'s shape.
The same `--check` gate then judges it.

## Required means verify or fail

Checks mode is correct, truthful proof only when the diff has no UI file — `ui-verify`'s `is-ui-diff.mjs` already decided `UI_DIFF: no`, so there was never a browser promise to keep.
It is never a silent stand-in for a browser run that was supposed to happen but did not: a repo or run that has opted in to UI verification (`.agents/aw/environments.yml` exists, or a path rule names `preview`/`local` for this diff) must verify in the browser or end the run `⛔ blocked`, naming the reason (`blocked (auth: <state_file> expired)`, `blocked (browser: Chromium not installed)`, `blocked (preview: never deployed)`).
Missing `TESTING_USERNAME`/`TESTING_PASSWORD`, a failed login, or a missing Chromium are never read as "no sign-in configured" or "no UI to check" — each is its own named blocker, never a quiet reroute to this mode.

The one way to render this mode's report on a diff that **does** touch a UI file is an explicit opt-out, recorded and visible: pass `--ui-diff yes --reason "<why browser verification did not run>"` to `verify-comment.mjs --checks` ([Step 3, below](#steps)).
The script refuses to render without a reason, the rendered report says the reason in place of the untrue "No UI file in the diff" line, and the verdict is capped at `⚠️ Verified with open items`, never a clean `✅`: a human reviewing the PR sees exactly what was skipped and why, every time.

```text
✗ Wrong — login-hook.mjs can't find .agents/aw/.env.test-user, decides there is no sign-in, silently runs checks mode
✓ Right — no file and no TESTING_USERNAME/TESTING_PASSWORD in the environment → LOGIN: failed — no credentials; the run ends ⛔ blocked (auth: …), never checks mode
✗ Wrong — a UI diff renders through checksReport() with no uiDiff/skipReason, same template text as a non-UI diff
✓ Right — checksReport(plan, runs, { uiDiff: true, skipReason: "…" }) refuses with no skipReason; with one, the report names it and caps at ⚠️
```

## Contents

- [Required means verify or fail](#required-means-verify-or-fail)
- [Steps](#steps)
- [The report it writes](#the-report-it-writes)
- [`runs.json`](#runsjson)
- [Rules](#rules)

## Steps

Everything goes under `.agent/{branch}/verify/`.

1. **Criteria.** Use `.agent/{branch}/plan.md`'s `## Acceptance Criteria` (the `/aw` brief).
   No brief → derive the criteria per [`intent.md` § Step 3](./intent.md#step-3--write-acceptance-criteria-sources-2-and-3-only) and write a minimal `plan.md` holding just `## Guardrails` and `## Acceptance Criteria` with `- [ ] AC-n — <criterion>` lines.
   An untagged AC's proof kind is `check`.
2. **One command per AC.** Pick the narrowest command that exercises the behaviour, such as a test filtered by name (`pnpm vitest run render-lib -t 'TEMP'`, `pytest -k utf8`).
   An AC with no test that reaches it gets one written first, as its own commit: on your own PR or before one exists, never on someone else's PR.
3. **Run them.** Write `.agent/{branch}/verify/commands.json`, one command per AC (`{"AC-1": "pnpm vitest run render-lib -t 'TEMP'"}`), and let the script run them:

   ```bash
   VC="${CLAUDE_SKILL_DIR}/scripts/verify-comment.mjs"; D=.agent/<branch>
   node "$VC" --checks $D/verify/commands.json --run --base origin/<base> --from-plan $D/plan.md --local $D/verify [--headline "<what the change does>"]
   ```

   It runs each command at the head (`after`), then again in a temporary worktree at the merge base with the branch's changed test files laid over it (`before`), with the checkout's `node_modules` linked in. Exit 0 is `pass`, anything else `fail`; `evidence` is the last output line that names no local path. It writes `$D/verify/runs.json` (every run `by: "run"`), `intent.md`, and `report.md`, and removes the worktree.
   A `before` that fails because the base cannot build the test (it imports a new export) still reads `fail`: read its evidence, and when it is a build error rather than the assertion, note it in the PR.
   Pass `--test-files a,b` when the branch's tests are not named like tests (`*.test.*`, `*_test.*`, `test_*.py`, or under `test/`, `tests/`, `__tests__/`, `spec/`).
   The diff has a UI file (`ui-verify`'s `is-ui-diff.mjs` printed `UI_DIFF: yes`), and checks mode is running anyway, only on the explicit opt-out [above](#required-means-verify-or-fail) → also pass `--ui-diff yes --reason "<why>"`; omit both on a diff with no UI file, which is the ordinary case this mode exists for.
4. **Only when a command cannot run here** (a Windows-only path with no mock), record that AC by hand in `runs.json` as `unsatisfiable`, with `evidence` saying what ran instead, and render without `--run` (`--checks $D/verify/runs.json`). The report adds a `Recorded by` column, labels the run `hand`, and lists it in the attention alert.
5. **Gate.**

   | When | Render | Gate, until it prints |
   | --- | --- | --- |
   | no PR yet (`/aw` before `create-pr`) | step 3 (`--local $D/verify`) | `node "$VC" --check --local $D/verify` → `local report complete` |
   | a PR | `node "$VC" --checks $D/verify/runs.json --from-plan $D/plan.md --pr <pr-url> --head <sha> [--headline "<what the change does>"]` (the recorded runs, posted) | `node "$VC" --pr <pr-url> --check` → `report complete` |

   The render writes both regions ([The report it writes](#the-report-it-writes)): the criteria table ticked from `after` (✅ pass, ❌ fail, ⏭️ unsatisfiable, ⬜ no run), and the aggregate.
   Verdict: any `fail` → `❌ Not verified`; an AC with no run → `⛔ Blocked`; an `unsatisfiable` run, a `pass` that also passed on the base, or `--ui-diff yes` (browser verification skipped on a diff that has one) → `⚠️ Verified with open items`; otherwise `✅ Verified`.
6. **Head moved?** Run step 3 again: the merge gate refuses a report recorded on another commit than the PR head.
7. **Fix loop.** On your own PR, a `fail` re-enters the fix loop ([`fix-loop.md`](./fix-loop.md)): fix, commit, run step 3 again.

## The report it writes

The script writes every part; never edit the rendered regions by hand.

| Part | Holds |
| --- | --- |
| Headline | `--headline`'s text under `✅ Verified`; under every other verdict, the count (`1 of 8 criteria failed their recorded run`) |
| Summary | How many criteria pass on the branch and how many a failing base run backs; under a clean ✅, `**Nothing needs your attention.**` |
| Attention alert | One bullet per failed, missing, unrunnable, base-passing, or hand-typed run, and the UI-diff skip reason ([`pr-comment.md § Attention line`](./pr-comment.md#attention-line)) |
| Promise table | One row per brief requirement ([`pr-comment.md § Promise table`](./pr-comment.md#promise-table)) |
| Details | How the runs were made; the words every command shares, once, in a code line; then `AC`, the rest of the command, `Base (should fail)`, `Branch (should pass)`, `Evidence`, and `Recorded by` only when a run is not `run` |
| Criteria table | Each `Proven by` cell ends with the run's result: `test: fails → passes`, `test: passes` (no base run), `⚠️ passes on the base too`, `❌ fails on the branch`, or `⏭️ not run here` |

A glyph in a **Details** cell marks a deviation only: `⚠️ passes` on the base, `❌ fails`, `⏭️ not run`, or `⬜ no run` on the branch.

```text
✗ --headline "8 of 8 criteria proven by recorded test runs"      (the count is already the summary sentence)
✓ --headline "every hold names one of eight kinds"               (what the change does, under 60 characters)
```

## `runs.json`

```json
{
  "AC-1": { "command": "pnpm vitest run render-lib -t 'TEMP'", "before": "fail", "after": "pass", "evidence": "1 failed → 1 passed" },
  "AC-2": { "command": "pytest -k utf8", "before": "n/a", "after": "pass", "evidence": "1 passed; base has no configure_stdio to import" },
  "AC-3": "pass"
}
```

That is the file `--run` writes (with `"by": "run"` on each entry). `after` is required: `pass`, `fail`, or `unsatisfiable`.
`before` is `fail`, `pass`, or `n/a`.
With `--run` the input maps each AC to its command; without it, a bare string is `after` alone, which is the shape `run-checks.mjs --statuses` prints, so a Full run's sealed checks can be rendered as they are; its `pending` is no run (⬜).
A run for an `AC` ID the brief lacks, or an unknown `after`, is refused; an `EC-n` id (a sealed edge-case check, [`edge-cases.md`](./edge-cases.md)) is never a criterion row, but its `fail` makes the verdict `❌` and counts as a finding, and its `unsatisfiable` or `pending` caps it at `⚠️`, each named in the attention line.

## Rules

- **Let the script run it.** `--run` reads the exit code itself, so a `pass` cannot be typed. Record by hand only what cannot run here, and only as `unsatisfiable`. A suite exit code is never spread across criteria it did not test.
- **One format.** Only `verify-comment.mjs` writes the regions. Never hand-write an evidence section in the PR body: nothing reads it, and the gate refuses a PR that has only that.
- **A pass that also passes on the base proves nothing about the change.** Keep it, but expect `⚠️`. Tighten the test when you can.
- **Quote the result, not where it ran.** A local path in `command` or `evidence` (`/tmp/…`, `C:\…`) is refused before anything is posted: a reviewer cannot open it.
- **Mocked platforms are named.** A Windows-only fix proven by a test that mocks `win32` is `pass` with `evidence` saying `mocked win32`, and the report's open items say what a real machine still has to confirm.
- **Required means verify or fail.** Never reach this mode on a UI diff because a credential, a login, or a browser was missing: that is `⛔ blocked (<reason>)`, not checks mode. The only legitimate way here on a UI diff is a named, visible opt-out ([above](#required-means-verify-or-fail)).
