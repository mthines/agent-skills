---
title: Merge — waiting for an approval check, the go before a merge, and when a person is needed
impact: HIGH
tags: [atelier, merge, approval, human]
---

# Merge

## Waiting for approval

A repo can block the merge on a required review that something other than a person gives: an auto-approval app, a policy check.
Which one is the repo's choice, so it is configuration, not something atelier knows.
After the merge gate passes, atelier waits for the named checks to approve, up to `--max-wait` minutes, and merges only on an approval; otherwise the merge is a person's job and the run says so.

The repo names them in `.agents/aw/atelier.yml` (committed, no secrets; written by `/atelier setup`; every key but `version` optional), or a run passes `--check <regex>` (repeatable), which wins:

```yaml
version: 1
autonomy: auto                            # auto (default): merge once approved; ask: stop before the merge for a person's go
stages:
  merge:
    approval:
      wait_for: ["Darkplane auto-approval"]   # regexes, case-insensitive, on check-run or status names; all must pass
      max_wait_minutes: 30                    # overrides --max-wait's own default of 5
      start_grace_minutes: 5                  # how long a named check may take to show up
human:                                    # conditions under which a person acts before the merge (rules/repo-checks.md § Human rules)
  - name: infra
    when: { paths: ["infra/**", "**/*.pem", ".github/workflows/"] }
    need: approve
```

With no `atelier.yml`, `approval-wait.mjs` reads the legacy `.agents/aw/merge.yml` (`approval:`, `autonomy:`) instead; `/atelier setup` moves those keys into `atelier.yml`.
While `atelier.yml` sets no `autonomy`, a `merge.yml` `autonomy:` still applies; one set in `atelier.yml` wins.
`manual_merge_paths:` stays in `merge.yml` and is read whether or not `atelier.yml` exists: no human rule leaves the merge to a person's hands, so setup does not migrate it.
Schema: [`merge.schema.json`](../merge.schema.json) — every key, its type and its default.
Pass the merge stage's own gate output as `--gate-file gate.json` (the merge row of [`stages.md`](./stages.md) writes it on `GATED`) so a human rule that reads `door`, `user_visible` or `flagged` reads the gate's own answer.
A gate file whose `ci.head` is not the PR's head, such as Build's `--early` one, is an error (exit 2), never another head's facts.

A `merge.yml` `manual_merge_paths` is checked first, before any review or approval: a PR whose changed files match (`**` crosses folders, `*` and `?` stay in one; a pattern with no `/` matches at any depth; a trailing `/` is a folder) ends `APPROVAL_WAIT: manual`, even with the review decision `APPROVED`, so a person merges it.
`gh` lists at most the first 100 changed files of a PR.

No `wait_for` and no `--check` → a required review is a person's job at once (`manual`), with no wait; nothing about the repo is assumed.
A named check that passes is not yet the review: the wait ends `approved` only when the review decision itself is `APPROVED` (a person's review counts too), because `prepare --merge` is refused until then.
Pass `--max-wait` only when the user gave it, so `approval.max_wait_minutes` applies otherwise.
`approval-wait.mjs` reads the live PR every 30 seconds; run it through the telemetry wrapper so the trace books the time as waiting:

```bash
T="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/telemetry.mjs"
W="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/approval-wait.mjs"
node "$T" wait review -- node "$W" --pr <pr-url> --head "$GATED" --gate-file gate.json [--max-wait <minutes>] [--check <regex>]... [--stop-before merge] [--merge]
```

| Exit | Last line | Do |
| --- | --- | --- |
| 0 | `APPROVAL_WAIT: approved` | the review decision is `APPROVED`, or no review is required: run `Skill("prepare", "<pr-url> --merge --single")` right away, passing the gated SHA as the required merge head |
| 5 | `APPROVAL_WAIT: ask` | approved, and `autonomy: ask`, `--stop-before merge`, or a `need: approve` human rule wants a person's go: Merge `ask`, reason = that line, `Needs you: /atelier <pr-url> --merge`; never merge ([The go before a merge](#the-go-before-a-merge)) |
| 0 | `APPROVAL_WAIT: merged` | already merged: carry on with [After the merge](./stage-3-deliver.md#after-the-merge) |
| 1 | `APPROVAL_WAIT: manual` | a named check finished without approving or did not appear, its review never landed, changes were requested, a review is required and none is configured, or a `need: review` / `need: verify` human rule is still open: Merge `hold`, reason = that line, `Needs you: review and approve <pr-url>` (for `verify`: `test it and record state.mjs --human-verified --by "<name>" --head <sha>`); never use `--admin` or `--force` |
| 3 | `APPROVAL_WAIT: pending` | a named check was still running or had not started: subscribe first, as CI does ([`rules/stage-1-ready.md` § Wake on CI instead of polling](./stage-1-ready.md#wake-on-ci-instead-of-polling), same `commit_sha`, same branch, same thread), then Merge `hold`, reason = that line, `Needs you:` the subscription's success text or, when it threw or none exists, `re-run /atelier <pr-url> once the approval check has finished, or review and approve it`. Its review had not landed → that is a person's review, which a CI subscription never reports: skip the subscription, Merge `hold` with the same reason and the plain `Needs you:` text above |
| 4 | `APPROVAL_WAIT: moved` | the head changed while waiting: run the merge gate again on the new head |
| 2 | stderr | `failed`, reason = stderr |

`--max-wait` defaults to 5 minutes here too (`stages.merge.approval.max_wait_minutes` overrides it), the same settle-check-then-subscribe reasoning as CI, but only for the named-check case: `wait_for` entries are check-run or status names (not review events), so a `commit_sha` CI subscription wakes the thread once one resolves. A pending review has no check to subscribe to — poll it on the next `/atelier <pr-url>` call instead of inventing a subscription for it.
Only an approval of the head the gate judged counts (`--head`), so a push during the wait is never mistaken for an approval.
Atelier never approves a PR itself and never asks a bot to; it only waits for the repo's own automatic approval; merging after the approval is `prepare`'s job, which enqueues on a repo with a merge queue.
`/atelier setup` writes `atelier.yml` with `wait_for: []` and carries over a `merge.yml` it finds; add the check name by hand when the repo has an auto-approval to wait for.

## Repo checks before the merge

Once `approval-wait.mjs` printed `approved` (exit 0), run `config.mjs --run --at merge.before --pr <pr-url> --gate-file gate.json` and act on its `CHECKS:` line ([`rules/repo-checks.md`](./repo-checks.md#what-the-result-does)) before `prepare --merge`; only `pass` reaches the merge.

```text
✗ gate passed, reviewDecision REVIEW_REQUIRED → gh pr merge --admin                   # skips the review the repo requires
✗ approval-wait names one vendor's check in the script itself                          # another repo has a different bot, or none
✗ the named check already finished NEUTRAL → wait the full 30 minutes                 # it did not approve, and will not change
✓ gate passed → approval-wait (atelier.yml names the check) → approved → merge.before checks pass → prepare --merge
✓ gate passed → approval-wait (nothing named) → manual → Merge hold, "Needs you: review <pr>"
```

## The go before a merge

Atelier merges by itself once the gate and the approval pass (`autonomy: auto`, the default).
A repo that wants a person to start every merge sets `autonomy: ask` in `.agents/aw/atelier.yml`; a repo that wants one only for some changes adds a `need: approve` [human rule](./repo-checks.md#human-rules); one run does the same with `--stop-before merge`.
Either way the run does everything up to the merge, and `approval-wait.mjs` ends `ask` (exit 5) instead of `approved`: record Merge `ask`, which the comment shows as "Ready to merge, waiting for your go", and stop.
It is not a hold: nothing is wrong, nothing is waited out, and it never escalates.

`/atelier <pr-url> --merge` is the go: Merge runs again from the gate on the live head, `--merge` goes to `approval-wait.mjs`, and an approval ends `approved` whatever the repo's default.
Only the user passes `--merge`; a PR that still needs a review stays `manual` with or without it.
A standing instruction not to merge unless asked (the user's words, or a guidance file such as `AGENTS.md`) is `--stop-before merge` on every run it covers.

```text
✗ gate passed, the user's AGENTS.md says "do not merge unless asked" → Merge hold "withheld per the user's standing instruction"   # a free-text hold, re-run by hand
✓ gate passed, same instruction → approval-wait --stop-before merge → APPROVAL_WAIT: ask → Merge ask, Needs you: /atelier <pr-url> --merge
✗ autonomy: ask, APPROVAL_WAIT: ask → "the user did say ship it earlier" → prepare --merge                                          # the go is --merge, never inferred
✓ /atelier <pr-url> --merge → gate on the live head → approval-wait --merge → approved → prepare --merge --single
```

## When a person is needed

Atelier merges on its own, and a person is needed only where one cannot be replaced:

| Needed | Why | Where it shows |
| --- | --- | --- |
| The default branch requires an approving review and no `approval.wait_for` check gives it | atelier never approves a PR or bypasses the rule | `APPROVAL_WAIT: manual`, `MANUAL: merge` in setup |
| The PR changes a legacy `manual_merge_paths` glob in `.agents/aw/merge.yml` | the repo marked it as never auto-merged | `APPROVAL_WAIT: manual` |
| A `human:` rule in `.agents/aw/atelier.yml` matches the PR | the repo said this kind of change needs a person | `APPROVAL_WAIT: ask` (`approve`) or `manual` (`review`, `verify`) |
| A repo check with `on_fail: human` failed | the repo said a person decides | the stage's `hold`, cleared by `--accept-skip <check name>` |
| A reviewer requested changes | a human's objection is not the agent review's to overrule | `APPROVAL_WAIT: manual` |
| Build's `review-loop` ended `flagged`, `checks-red` or `NOT REVIEWED`, or `aw` skipped a companion | the agent review did not pass | Build `hold` |
| Ready's [`review-loop`](./stage-1-ready.md#review) stopped without resolving every thread (`cap-reached`, `no-progress`) | flags remain that the loop could not fix or answer | Ready `hold`, reason `review: …` |
| The merge gate refused the contract, the proof or CI | the change is not shown to work | Ready/Merge `hold`, `failed` or `refuse` |
| A `--max-wait` ended with CI or an approval check still pending | nothing to act on yet | `hold` with the `APPROVAL_WAIT: pending` line |
| The repo sets `autonomy: ask`, or the run passed `--stop-before merge` | the repo or the user wants to start the merge | Merge `ask`, `APPROVAL_WAIT: ask` |
| The same hold was recorded twice on one head | running it a third time cannot end differently | `--next` prints `escalated` |

Everything else proceeds without asking: a PR the gate passes, whose review converged, and whose repo requires no review merges at once.
Never hold a merge for "a final look"; a hold names one row above, carries its [kind](./state.md#hold-kinds), and prints its `Needs you:`.
`/atelier setup` reports which side of the first row a repo is on, so you know before a run.

```text
✗ gate passed, no review required, review converged → "ready to merge, shall I?"   # nothing in the table applies
✓ gate passed, no review required, review converged → prepare --merge --single → merged
```

