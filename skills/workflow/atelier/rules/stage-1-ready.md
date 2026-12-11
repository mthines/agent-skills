---
title: Ready — review, proof, CI evidence, no-CI repos, undrafting, waiting for CI
impact: HIGH
tags: [atelier, ready, review-loop, aw-verify, ci]
---

# Ready

## Review

Build's `review-loop` judged Build's head; every commit Ready pushes after it (`prepare`'s `ci-auto-fix` and `implement-suggestion` fixes) and every comment a reviewer posts once the PR leaves draft lands after that review.
When `stages.ready.review_sources` is configured, after `prepare` invoke `Skill("review-loop", "<pr-url> --external-ready [--cap <n>] --max-wait <minutes>")` with the tier cap below. Pass its review receipt to the Ready record via `--review-receipt`. Use this route even on an unchanged head. Build keeps its usual draft reviewer unless the repo sets `stages.ready.build_review: defer`.

With the default reviewer, after `prepare` returns, and before the [CI evidence](#ci-evidence) and the proof, run `Skill("review-loop", "<pr-url> [--cap <n>]")` at the top level of this session, never with `--force` or `--merge`.
Cap the iteration budget to the tier Build ran (`state.mjs --build-tier`, [§ Proof](#proof) below reads the same line): `TIER: Micro` or `TIER: Lite` → `--cap 2`; `TIER: Full` or `TIER: unknown` → the default 5, unchanged. A real tiny diff converges in one or two rounds or not at all; a third through fifth round on a Micro fix is rarely new findings, it is the loop re-reading the same small diff — so a Micro/Lite PR that still has open threads after two rounds surfaces to a person two rounds sooner, instead of spending three more dispatches to reach the same hold.
It reviews only the commits since its last review, resolves every open thread through `implement-suggestion --resolve-all`, and stops at once as `already-reviewed` when the head is unchanged and no thread is open.
For `EXTERNAL_REVIEW: pending`, record that line verbatim as a Ready hold and resume when the reviewer posts. Otherwise read its `Stop reason:` line: `all-threads-resolved` or `already-reviewed` → continue; `ci-red` → Ready `failed`, reason `review: <the line>`, so the next Ready's `prepare` fixes CI, as on every other red-CI path; `cap-reached` or `no-progress` → pass `review: <the line>` to [`atelier.mjs next --failure-line`](./loops.md#ask-the-driver): a loop runs Ready again, a stop records Ready `hold` with `Needs you: resolve the open threads on <pr-url>, then /atelier <pr-url> --retry`; `skipped (nested dispatch …)` → Ready `hold`, reason `review: <the line>`, `Needs you: run /atelier <pr-url> at the top level of a session`; anything else (`ci-error`, `reviewer-refused`, another `skipped …`) → Ready `hold`, reason `review: <the line>`, `Needs you: <the line>`.
Run it before the proof, never after: a fix it pushes after the verify report leaves the report on an older head.
`threads.mjs` still decides `THREADS: clear` afterwards; the review adds the agent pass over the new commits, not a second thread gate.
**Why:** atelier merges without a person reading the diff, so the last commits before the merge pass the same agent review as the first.

```text
✗ prepare (ci-auto-fix pushed a fix) → CI evidence → proof → merge       # the fix merges unreviewed
✓ prepare → review-loop: all-threads-resolved → CI evidence → proof → merge
✓ prepare (Already green, nothing pushed, no thread) → review-loop: already-reviewed (no reviewer dispatched) → CI evidence
✗ review-loop: cap-reached → Ready proceed                               # flags remain open
✓ review-loop: cap-reached → atelier.mjs next --failure-line "review: Stop reason: cap-reached" → loop (1/2) or hold
```

## Proof

First, `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" gate --pr <pr-url> --contract-only` (or read its JSON's `proof_required` from any gate run) tells you whether this repo has proof configured at all: `.agents/aw/environments.yml` exists (aw-verify is set up), `.agents/aw/atelier.yml` names a verifier other than `aw-verify` in `adapters.verify`, or it sets `stages.ready.proof: always` (legacy: `.agents/aw/merge.yml` `stage_requirements.proof`).
**Not configured** (`proof_required: false`) → skip this whole step: run no `aw-verify`, write no criteria, and record it in the report as not run, with that reason (never as `hold` or `failed` — nothing was required that the repo never asked for). Continue straight to [CI evidence](#ci-evidence).
**Configured** → the rest of this section applies, unconditionally, with no shortcuts: we no longer read every line of an autonomous PR; we read what it claims and the proof that the claim holds.
So a PR merges only when every acceptance criterion is proven on its head, none failed, by the repo's verifier (`node "$A/atelier.mjs" config --adapters` names it; [`verification.md` § Who verifies](./verification.md#who-verifies)).
One check judges every verifier, and the merge gate's proof half runs the same code:

```bash
P="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/prove.mjs"
node "$P" --check --pr <pr-url> --head "$SHA" [--ui] [--browser]   # --ui when the gate's user_visible is true; last line: PROOF: …
```

| Verifier | Run it, when the check is not `PROOF: ok` |
| --- | --- |
| `aw-verify` | size and route the run as below, then `Skill("aw-verify", "run <checks|local|preview> <pr-url>")`; it writes the verify report (`--proven` refuses its `❌ Not verified` or `⛔ Blocked`) |
| `command:<cmd>` | `node "$P" --run --pr <pr-url> --head "$SHA" [--only <ids>]`: it runs `<cmd>` once per criterion and writes each row; `--only` takes what `intent.mjs --affected` listed after a loop |
| `none` | nothing to run: every criterion waits for a person's word |

`PROOF: human — <ids>` means a person must verify those criteria: record Ready `hold`, reason = that line, and print under `Needs you:` what each one asks, then `node "$P" --human <AC-n> --by <who> --head <sha> --pr <pr-url>` once they confirm, then `/atelier <pr-url>`.
Run `--human` only on the user's own word in this conversation, naming them in `--by`; never for a criterion you checked yourself.

**Size the proof to the tier Build actually ran**, first: `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" state --build-tier --body-file state.md` prints `TIER: Micro|Lite|Full|unknown` — the tier aw's own hand-back named when Build recorded `proceed` ([`rules/state.md`](./state.md)).
`TIER: Micro` → the exit-1 run below is always `run checks <pr-url>`, never `run local` or `run preview`, whatever a repo's `verify:` path rule would otherwise route this diff to: a Micro change proves by recorded test runs, the same contract `verify-env.mjs --tier micro` already enforces when `aw` calls it during Build (aw-verify's `rules/config.md` § verify), so Ready never re-escalates a Micro PR into a local stack or a browser run it never needed.
This is proof sized to risk, not proof skipped: Micro still needs its criteria proven, just by the cheapest proof that actually proves them.
`TIER: Lite`, `TIER: Full`, or `TIER: unknown` (an older or backfilled run with no stored tier) → the rest of this section decides the run, exactly as before.

```text
✗ a one-line Micro fix under a monorepo path rule that routes to `local` → run local <pr-url> → a Mac/Xcode stack boots for a typo
✓ TIER: Micro → run checks <pr-url>, whatever the path rule says — the criteria still get proven, by the right-sized run
```

With `aw-verify`, when the tier is not Micro, compute `UI_DIFF` with the repository's surface and run Atelier's router from the PR's checkout ([verification scope](./verification.md)); Build uses the same classifier and router:

```bash
node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/verify-env.mjs" --base origin/<base> --ui-diff <yes|no>   # last line: VERIFY_ENV: …
```

`VERIFY_ENV: preview …` → add `--browser` to the check: a checks-only or local report, or a preview run on an older commit, is not a browser report for this head.
`PROOF: ok` → Ready continues.
Otherwise → run the proof the rule names, then check again: `preview` (or `--browser` refused) → `Skill("aw-verify", "run preview <pr-url>")`; `local` → `run local <pr-url>`; `checks`, or `none` on a non-UI diff → `run checks <pr-url>` (recorded test runs prove each criterion; no browser); `none` on a UI diff → `run preview <pr-url>`.
A stale preview session signs in through aw-verify's login hook, never by asking the user; `LOGIN: no-hook` or `LOGIN: failed` → Ready `hold`, reason `proof: sign-in — <its line>`, `Needs you:` the `!` command it prints.
Still not `PROOF: ok` after one run → pass the `PROOF:` line to [`atelier.mjs next --failure-line`](./loops.md#ask-the-driver): `PROOF: fail` loops to Build, `PROOF: incomplete` stops for a decision, `PROOF: human` stops for review.
Never write the report, a row, or a tick by hand to pass it: only `verify-comment.mjs` (aw-verify) or `prove.mjs` writes them, from a run or a person's word.
"Ship it" never waives this step, calls it disproportionate, or lets a manual check stand in for it — see [Hard rules](../SKILL.md#hard-rules); `gh pr merge` and the merge queue are never used ahead of a passing gate, queue slot or not.

```text
✗ Windows-only fix, tests green, no verify report → Ready proceed → merge
✓ prove.mjs --check → PROOF: incomplete — no intent region → aw-verify run checks <pr> → PROOF: ok → Ready proceed
✗ verify: command:pnpm ac → hand-write "- AC-2 pass @abc1234 — run: pnpm ac exit 0" → PROOF: ok   # a row no run wrote
✓ verify: command:pnpm ac → prove.mjs --run → AC-2 fail → PROOF: fail — AC-2 failed → atelier.mjs next → loop to Build
✗ merge gate refuses twice (no contract, then no proof) → "ship it" covers overriding this too → gh pr merge
✓ merge gate refuses → run the stages its how-to names (often aw-verify) → gate passes → only then prepare --merge
```

**A layout finding (overlap, clipped text, overflow) is proof the gate already refuses, with no logic of its own here.** `ui-verify`'s layout check (`rules/layout-check.md`) folds an overlap, a truncated label, or horizontal scroll at a configured width into `findings.jsonl` at `severity: high`, keeping the report at `❌ Not verified` — the `--proven` check above already refuses that, so the `aw-verify run` it dispatches on exit 1 runs its own fix loop (`rules/fix-loop.md`), fixes the finding, and re-verifies before the next check can pass. A run that never clears it stays `failed`/`hold`, never `proceed`, so it never reaches the merge gate — the exact case [dash0hq/dash0#30955](https://github.com/dash0hq/dash0/pull/30955)'s tag-over-name overlap slipped through before this check existed.


## Repo checks

Ready runs the repo's own checks twice ([`rules/repo-checks.md`](./repo-checks.md)): `config.mjs --run --at ready.after-review --pr <pr-url>` once the review converged and `THREADS: clear`, before the proof; and `--at ready.after-proof` once `prove.mjs --check` printed `PROOF: ok`, before the record.
Act on each `CHECKS:` line as that file's table says: only `pass` lets Ready go on.

## CI evidence

After `prepare` returns, re-read the head (`prepare` may have pushed a fix), read CI at that head with `prepare`'s own helper, and keep its output as the Ready evidence:

```bash
SHA=$(gh pr view <pr-url> --json headRefOid -q .headRefOid)
node "${PREPARE_DIR:-$HOME/.claude/skills/prepare}/scripts/ci-ran.mjs" --pr <pr-url> --head "$SHA" > ci.json; tail -1 ci.json
node "${PREPARE_DIR:-$HOME/.claude/skills/prepare}/scripts/threads.mjs" --pr <pr-url> --head "$SHA" > threads.json; tail -1 threads.json
```

`prepare` always runs, even when CI is already green: it is what applies and resolves review threads.
`THREADS: clear` is the only line that allows Ready `proceed`; a thread `prepare` left open needs a human, so Ready records `hold` with `Needs you: <thread links>`, never `proceed`.

```text
✗ CI green, 2 Cursor threads open → Ready proceed --ci-file ci.json
✓ threads.mjs → THREADS: open — 2 unresolved at 5c786a5: cursor card.tsx:45, … → Ready hold, Needs you: the 2 threads
```

`CI: pending` here goes to [Waiting for CI](#waiting-for-ci), which rewrites `ci.json` when the wait ends.

`CI: green` is the only CI line that allows Ready `proceed`, recorded with `--head "$SHA" --ci-file ci.json --threads-file threads.json`.
"CI ran" is the helper's rule, the same one `prepare` uses: a required check, or with none required a GitHub Actions check run, completed without being skipped; an external status (Vercel) counts only when the repo marks it required.

```text
✗ 16 checks SKIPPED, 2 Vercel statuses SUCCESS → prepare "Already green" → Ready proceed
✓ ci-ran.mjs → CI: not-run — CI not run at b56dfb5: every required check skipped (4) → Ready hold
```

## No CI

A repo with no workflow that runs on pull_request or push (a Homebrew tap, a docs repo) reports no checks on any PR, so "CI ran green" can never be shown and Ready would hold forever.
When preflight's `ci` row is a gap and `ci-ran.mjs` prints `CI: not-run — CI not run at <sha>: no checks reported`, skip the undraft wait and record Ready `proceed` with `--no-ci`:

```bash
node "$S" --record --stage ready --decision proceed --head "$SHA" --ci-file ci.json --threads-file threads.json --no-ci --reason "no CI in this repo" --pr <pr-url> --body-file state.md > next.md
```

`state.mjs` checks the claim itself: `--no-ci` exits 2 when the repo (cwd, or `--repo-dir`) has a workflow on pull_request or push, or is not a clone of the PR's repo, and it never turns skipped checks into evidence.
The merge gate applies the same rule on its own, so the proof half still decides the merge.

```text
✗ no workflow in the repo, ci-ran: no checks reported → Ready hold "CI not run: the tap has no CI" → stuck
✓ no workflow in the repo, ci-ran: no checks reported → Ready proceed --no-ci → merge gate: CI half passes, proof decides
✗ repo has ci.yml filtered to src/**, a docs-only PR reports no checks → --no-ci                     # exit 2: the repo has CI
```


## After undrafting

Run the [CI evidence](#ci-evidence) command before `gh pr ready`.
`CI: green`, `red`, or `pending` → CI already ran on the draft (and a workflow without a `ready_for_review` trigger will not run again): go straight to `prepare`.
`CI: not-run` → CI has not run on this head: the checks listed right after `gh pr ready` are none or the draft's skipped ones, which `prepare` would read as green.
Re-read `gh pr checks <pr-url> --json name,state,startedAt` until at least one check started after the undraft, then [wait for CI](#waiting-for-ci), then call `prepare`.
No new check within 5 minutes → Ready `hold`, reason `CI not run: no checks started after undraft`.

```text
✗ gh pr ready <pr-url>; Skill("prepare", …)                 # reads 2 passed + 16 skipped from the draft → Already green
✓ gh pr ready <pr-url>; a check started after the undraft; wait for CI; Skill("prepare", …)
```

## Waiting for CI

A run that stops at `CI: pending` leaves the user to resume it, so atelier gives the checks a short chance to settle itself, up to `--max-wait` minutes (default 5 — a settle-check, not a substitute for ending the turn), before it holds and lets a subscription bring the thread back instead of polling in it.
`ci-wait.mjs` polls `ci-ran.mjs` (the same "CI ran" rule as everywhere else) every 30 seconds; run it through the telemetry wrapper so the trace books the time as waiting:

```bash
T="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/telemetry.mjs"
W="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/ci-wait.mjs"
node "$T" wait ci -- node "$W" --pr <pr-url> --head "$SHA" --max-wait <minutes> --out ci.json; tail -1 ci.json
```

| Exit | Last line | Do |
| --- | --- | --- |
| 0 | `CI_WAIT: green` | carry on: Ready `proceed` with `--ci-file ci.json --threads-file threads.json`, or the gate again before a merge |
| 1 | `CI_WAIT: red` | Ready `failed`, reason = `ci.json`'s `CI: red — …` line, passed to [`atelier.mjs next --failure-line`](./loops.md#ask-the-driver): a loop runs Ready again now, whose `prepare` fixes it; a stop ends the run |
| 1 | `CI_WAIT: not-run` | no check started within 5 minutes: Ready `hold`, reason = its `CI not run …` text |
| 3 | `CI_WAIT: pending` | still running after `--max-wait`: Ready `hold`, reason = that line, `Needs you: re-run /atelier <pr-url> when CI finishes` ([Wake on CI instead of polling](#wake-on-ci-instead-of-polling)) |
| 4 | `CI_WAIT: moved` | the head changed while waiting: read it again, then re-run the stage on the new head |
| 2 | stderr | `failed`, reason = stderr |

`--head` is the sha the evidence is for, so a push during the wait is never mistaken for green.
Deliver has its own bounded wait (`pipeline.mjs --wait`); this one covers PR CI.

### Wake on CI instead of polling

`--max-wait`'s default is short on purpose: a wait that polls for the usual 10–20 minutes of a real CI run, with a telemetry-wrapped shell call every 30 seconds, re-reads the whole session's context on every poll for no new information — the exact pattern that left orbs up for hours across review rounds and CI waits.
So on an Amp host (a `create_github_subscription`-shaped tool is available), the moment `ci-wait.mjs` exits `CI_WAIT: pending` (exit 3), subscribe this thread to that exact head before recording the hold, then end the turn.
`automatic: true` with `filter_kind: "ci"` needs the exact pushed branch, not only the commit, so read it first:

```text
BRANCH=$(gh pr view <pr-url> --json headRefName -q .headRefName)
amp.create_github_subscription({ title: "CI for <sha>", repository: "<owner>/<name>", filter_kind: "ci", commit_sha: "<sha>", branch: "<BRANCH>", automatic: true })
```

The call succeeding (no thrown error) is what earns the lighter `Needs you:`: on success, the hold's `Needs you:` reads `nothing — this thread resumes itself once CI finishes at <sha>`; on a thrown error (bad sha, permissions, rate limit — not just the tool being absent) or on a host with no such tool at all, keep the old wording (`re-run /atelier <pr-url> when CI finishes`) instead — never write the lighter line without a subscription that actually exists, which would strand the PR with nothing to wake it.
Never raise `--max-wait` to cover a slow CI run instead of subscribing — a longer poll is strictly more expensive than a subscription and wakes the thread no sooner.

```text
✗ CI_WAIT: pending after 5 minutes → --max-wait 30 → keep polling in this turn          # 25 more minutes of re-read context for nothing new
✓ CI_WAIT: pending after 5 minutes → subscribe (commit_sha + branch), automatic → Ready hold, Needs you: nothing — resumes on its own
✗ create_github_subscription throws (bad sha) → Needs you: nothing anyway            # the PR is now stuck with no subscription and no re-run instruction
✓ create_github_subscription throws → Needs you: re-run /atelier <pr-url> when CI finishes   # the old, always-true fallback
```
