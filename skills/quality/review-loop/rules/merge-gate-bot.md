---
title: Sub-step E — an external merge-gate bot as another bounded feedback source
impact: HIGH
tags:
  - review-loop
  - merge-gate
  - config
  - bounded-rounds
---

# Sub-step E — merge-gate bot

Read this file once per run, before iteration 1, when `.agents/aw/merge-gate-bot.yml` exists at the target repo's root.
Its absence means this sub-step never runs: no new read, no new post, and every other part of `review-loop` behaves exactly as [`SKILL.md`](../SKILL.md) describes.
Template: [`templates/merge-gate-bot.yml`](../templates/merge-gate-bot.yml); a filled-in example: [`merge-gate-bot.example.yml`](../merge-gate-bot.example.yml).
Schema: [`merge-gate-bot.schema.json`](../merge-gate-bot.schema.json) — every key, its type and its default.
A written config starts with `# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/quality/review-loop/merge-gate-bot.schema.json`.

A merge-gate bot is any external approver or review bot a repo trusts as a merge gate — it posts its own approve/decline verdict on a PR, separate from the ordinary review comments `pr-reviewer` and human teammates leave.
This file adds it to the loop as **one more feedback source**, the same way the `--ui` lane adds `ui-verify`'s findings ([`rules/ui-lane.md`](./ui-lane.md)): it never fixes code itself, and the fix always runs through the two-gate validation (`/critical` + `/confidence`) `implement-suggestion` already applies to every other comment — the one thing that keeps a fix "good on its own merits" rather than a change made only to satisfy the bot.

## Contents

- [Config](#config)
- [State](#state)
- [Step 0 — load the config once](#step-0--load-the-config-once)
- [Each iteration — read, classify, act](#each-iteration--read-classify-act)
- [Reading the verdict](#reading-the-verdict)
- [A fixable decline](#a-fixable-decline)
- [A human-required decline](#a-human-required-decline)
- [A decline with nothing to apply](#a-decline-with-nothing-to-apply)
- [Re-requesting the review](#re-requesting-the-review)
- [Convergence and `--merge`](#convergence-and---merge)
- [Report line](#report-line)

## Config

Read [`templates/merge-gate-bot.yml`](../templates/merge-gate-bot.yml) for the full field reference; the committed file at `.agents/aw/merge-gate-bot.yml` is read as-is, with no personal override layer (unlike `tracker.yml` or `release.yml`) — a merge gate is a repo-wide policy, never a per-user preference.
A config missing `login`, or whose `max_rounds` is not `2` or `3`, is a config error: report `merge-gate bot: config error (<field>) — not read` once and treat the rest of the run as unconfigured (never guess a default for `login`, and never clamp an out-of-range `max_rounds` silently).

## State

```text
GATE_BOT_CONFIG  = none | { login, approve, decline, human_required, re_request, max_rounds }   # Step 0, once
GATE_BOT_ROUND   = 0        # fixable-decline rounds spent this run; capped at config.max_rounds
GATE_BOT_STATE   = unknown  # unknown | approved | declined-fixed | declined-no-fix | needs-human
GATE_BOT_REASON  = ""       # the quoted decline text behind the current GATE_BOT_STATE
GATE_BOT_DONE    = false    # true once needs-human or the round cap is reached — no further attempt this run
```

## Step 0 — load the config once

Before iteration 1, alongside Step 0's other preconditions:

```bash
test -f .agents/aw/merge-gate-bot.yml && echo GATE_BOT_CONFIGURED
```

No output → `GATE_BOT_CONFIG = none`; skip every section below for the rest of this run.
Present → read it per [Config](#config); a config error also sets `GATE_BOT_CONFIG = none`, reported once.

## Each iteration — read, classify, act

Place this sub-step **after sub-step D** (CI), in the same position `ci-auto-fix` occupies: it reads the state of the **current remote head**, and when it pushes a fix, that push is picked up by the next iteration's sub-step A exactly as a `ci-auto-fix` push is — never inline-converged in the same iteration it ran in.
Skip the whole sub-step when `GATE_BOT_CONFIG == none` or `GATE_BOT_DONE == true`.

```text
if GATE_BOT_CONFIG != none and GATE_BOT_DONE == false:
    verdict = read_gate_bot_verdict(current remote head)   # Reading the verdict, below

    if verdict == "none yet":
        pass   # the bot has not posted for this head; nothing to react to this iteration

    elif verdict == "approved":
        GATE_BOT_STATE = "approved"

    elif verdict.decline matches any GATE_BOT_CONFIG.human_required pattern:
        GATE_BOT_STATE  = "needs-human"
        GATE_BOT_REASON = verdict.quoted_text
        GATE_BOT_DONE   = true    # stop this sub-step for the rest of the run — never another round

    else:   # a decline that is, in principle, something a diff could address
        if GATE_BOT_ROUND >= GATE_BOT_CONFIG.max_rounds:
            GATE_BOT_STATE  = "needs-human"   # the cap, not a human-required match, but the same hand-off
            GATE_BOT_REASON = "round cap (" + GATE_BOT_CONFIG.max_rounds + ") reached; last decline: " + verdict.quoted_text
            GATE_BOT_DONE   = true
        else:
            applied = run_fixable_decline(verdict)   # A fixable decline, below
            GATE_BOT_ROUND += 1
            if applied > 0:
                GATE_BOT_STATE = "declined-fixed"
                re_request_review()                  # Re-requesting the review, below
                NEW_FINDINGS = true                   # a push happened; never converge this iteration
            else:
                GATE_BOT_STATE  = "declined-no-fix"
                GATE_BOT_REASON = verdict.quoted_text
                GATE_BOT_DONE   = true                # nothing this bot's feedback gave was gate-cleared; looping again would not change that
```

`GATE_BOT_DONE` stops only this sub-step. The rest of the loop — ordinary review threads, CI, `--ui` — converges on its own schedule; a bot that needs a human for one protected path does not block fixing an unrelated typo a reviewer flagged.

## Reading the verdict

Resolve each of `approve` and `decline` by its own `source`, independently — a repo may approve via a review and decline via a comment, which is why they are configured separately rather than as one `signal`.

**Normalize `config.login` before comparing, every time.** The same bot account can read with or without a trailing `[bot]` depending on which API answers: `comment`'s REST endpoint (`.user.login`) and `check`'s REST endpoint keep it, while `review`'s GraphQL `author.login` (what `gh pr view --json reviews` returns) strips it — the exact split [`comment-fetching.md`](../../../workflow/implement-suggestion/rules/comment-fetching.md#author-filter) already documents for `implement-suggestion`'s own self-filter. Compare both sides lowercase with one trailing `[bot]` stripped (`comment-fetching.md`'s own `norm` filter), never the raw strings — a config saved with the `[bot]` suffix (as this file's own examples show) would otherwise silently never match the `review` row.

```text
✗ Wrong — config.login == "dash0-app[bot]" matched raw against gh pr view --json reviews's
  author.login == "dash0-app": never equal, so an approving review is read as "none yet" forever
✓ Right — norm(config.login) == norm(author.login): "dash0-app[bot]" and "dash0-app" both become "dash0-app"
```

| `source` | Read | Match |
| --- | --- | --- |
| `review` | `gh api graphql` reviews on the PR, filtered to `norm(author.login) == norm(config.login)`, latest by submission time whose commit is the current head | `state == config.review_state` |
| `comment` | `gh api repos/<owner>/<repo>/issues/<n>/comments`, filtered to `norm(user.login) == norm(config.login)`, latest after the current head's push time | the body contains (or matches, for a `/regex/` value) `config.contains` |
| `check` | `gh api repos/<owner>/<repo>/commits/<head-sha>/check-runs`, the run named `config.check_name` | `conclusion` in `success`, `neutral` (approve) or `failure`, `action_required` (decline) |

Try `approve`'s row first; a match sets `verdict = "approved"`.
Otherwise try `decline`'s row; a match sets `verdict = { decline: true, quoted_text: <the matched comment or review body, or the check run's summary field> }`.
Neither matches (the bot has not posted anything recognizable for this head yet) → `verdict = "none yet"`.
`decline.source == "check"` with no comment or review configured to carry the reasoning → `quoted_text` is the check run's `summary` field verbatim; when that field is also empty, `quoted_text = "(no reasoning text available — source: check)"` and the human-required path below treats this the same as an unmatched pattern (there is nothing to match against, so [A decline with nothing to apply](#a-decline-with-nothing-to-apply) applies at once — never invent a reason to call it human-required).

## A fixable decline

Route the decline's reasoning text through the exact machinery that already validates every other comment, scoped to this one comment so nothing else on the PR is touched:

```text
Skill("implement-suggestion", "<PR-URL>#issuecomment-<id>|#pullrequestreview-<id> --resolve-all")
```

Use whichever anchor the matched `source` produced (`#issuecomment-<id>` for `comment`, `#pullrequestreview-<id>` for `review`).
This is the **same** `commentFilter` mechanism [`comment-fetching.md`](../../../workflow/implement-suggestion/rules/comment-fetching.md) already documents for scoping a run to one comment "regardless of author" — nothing here is new to `implement-suggestion`.
Its own Phase 3 classification and Phase 4 two-gate validation (`/critical` + `/confidence`) decide, exactly as for a human or `pr-reviewer` comment, which of the bot's asks are `actionable`/`nit` and clear the confidence bar; everything else is `surface`d or `skip`ped, never applied.
**This is the mechanism that keeps every applied change "good on its own merits."** A decline whose reasoning is pure risk-scoring prose with no imperative ask (a track-record or blast-radius narrative, say) classifies as `discussion` under [`comment-classification.md`](../../../workflow/implement-suggestion/rules/comment-classification.md) and clears nothing — `applied` comes back `0`, which is exactly [A decline with nothing to apply](#a-decline-with-nothing-to-apply), not a reason to force a change.

Read its Phase 7 report for `Applied` (the count of comments this call committed and pushed); `run_fixable_decline` returns that count.
This call commits and pushes on its own — sub-step E spends no separate push.

```text
✗ Wrong — paraphrasing the bot's decline into a hand-written patch so the round "does something"
✓ Right — the decline's own text is the only input; implement-suggestion's gates decide what, if anything, is worth applying
```

## A human-required decline

`GATE_BOT_DONE = true` with no call to `implement-suggestion` and no push: the first match on `GATE_BOT_CONFIG.human_required` is reported at once, in the iteration it is seen — never after an attempted round first.
The report's `Needs you:` line quotes the matched text so the human reading it does not have to open the PR to learn why:

```text
Needs you: merge-gate bot — <login> declined: "<GATE_BOT_REASON, trimmed to ~200 chars>"
```

## A decline with nothing to apply

`run_fixable_decline` returning `0` (nothing classified `actionable`/`nit`, or everything that did fell below the confidence bar) ends the sub-step for the rest of the run exactly like a human-required match — `GATE_BOT_DONE = true`, `GATE_BOT_STATE = "declined-no-fix"` — because nothing about trying the same unmatched-text decline again would change on a later round.
The report line differs only in wording from [A human-required decline](#a-human-required-decline), naming the state as `declined-no-fix` rather than `needs-human`, since the config's `human_required` list did not match — the decline may still need a human, just not for a reason this repo's config could predict.

A round that *did* apply something (`run_fixable_decline > 0`) but the bot still declines on the next read is not "no fix" — it consumed a round and tries again up to `max_rounds`, per [Each iteration](#each-iteration--read-classify-act).

## Re-requesting the review

Only after `run_fixable_decline` applied at least one change, per `GATE_BOT_CONFIG.re_request.method`:

| `method` | Action |
| --- | --- |
| `comment` | `gh pr comment "$PR_NUMBER" --repo "$RESOLVED_REPO" --body "<re_request.body>"` |
| `review-request` | `gh api repos/<owner>/<repo>/pulls/<n>/requested_reviewers -f "reviewers[]=<config.login>"` |
| `workflow-dispatch` | `gh workflow run "<re_request.workflow>" --repo "$RESOLVED_REPO" -f "pr=$PR_NUMBER"` |

A failed re-request is not a round failure — the push already happened and the fix stands regardless of whether the bot is nudged to look again — but note it once in the report (`re-request failed: <verbatim gh error>`); the bot may simply re-run on the new push on its own schedule.

## Convergence and `--merge`

Sub-step E never participates in the clean-convergence check directly — `GATE_BOT_STATE` is read only for the report and for `--merge`, never folded into `unresolved_thread_count()` or `NEW_FINDINGS` beyond what [Each iteration](#each-iteration--read-classify-act) already sets on a push.
A round that pushed sets `NEW_FINDINGS = true` for that iteration, which is what keeps the loop from converging over an unvalidated push — identical in spirit to a `ci-auto-fix` handoff.
A `needs-human`, `declined-no-fix`, or round-cap halt sets `GATE_BOT_DONE`, never `STOP_REASON` — unlike sub-step D's dedicated `ci-red`/`ci-error` values, deliberately: the bot needing a human for one protected path must not stop the loop from still resolving an unrelated reviewer thread. The report's own `Merge-gate bot:` line is the one place this state is surfaced; `--merge` is the one place it blocks.

**The no-progress guard** ([`SKILL.md`](../SKILL.md#step-1-loop--review--applyresolve--simplify)) must also treat a round that applied something as progress: add "dispatched a gate-bot fixable-decline round that applied ≥ 1 change" to its progress conditions, the same way a `ci-auto-fix` handoff already counts.

**`--merge`** ([`rules/merge.md`](./merge.md)) refuses to merge while `GATE_BOT_STATE` is `needs-human` or `declined-no-fix`, independent of CI and the approval gate: `not merged (merge-gate bot needs a human: <GATE_BOT_REASON>)`.
`approved`, `declined-fixed` (mid-run; a later read may still move it to `approved`), and `unknown` (the bot never posted) do not block `--merge` on their own — a repo whose branch protection makes the bot's check required still blocks the merge through the ordinary CI-green gate.

## Report line

Add one line to Step 3's report, after `UI lane:`:

```text
Merge-gate bot: <not configured | configured, no verdict yet | approved at <sha7> | <N> round(s) of <max_rounds>: fixed (<M> applied, re-requested) | needs you: "<reason, trimmed>" | declined, nothing to fix: "<reason, trimmed>">
```
