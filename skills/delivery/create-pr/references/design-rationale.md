# create-pr — design rationale

Read on demand. The rules these explain live in [`../SKILL.md`](../SKILL.md); this file changes no behaviour.

## Contents

- [Why Step 6.5 always passes `--no-ci`](#why-step-65-always-passes---no-ci)
- [Why there is no separate external-bot watch](#why-there-is-no-separate-external-bot-watch)
- [Why the CI caps are local, never shared](#why-the-ci-caps-are-local-never-shared)
- [Why the Step 10 slots are mandatory](#why-the-step-10-slots-are-mandatory)
- [Why there is one review, not two](#why-there-is-one-review-not-two)
- [Why the review runs while CI runs, and the PR stays a draft](#why-the-review-runs-while-ci-runs-and-the-pr-stays-a-draft)

## Why Step 6.5 always passes `--no-ci`

`review-loop` has its own CI sub-step that dispatches `ci-auto-fix`.
Letting it run would make it a second spender of the handoff budget that Steps 7–8 own for this invocation.
`create-pr` does not need it: Steps 7–8 run after Step 6.5, so every commit the loop pushes is covered by the watch that follows.
Suppressing the loop's CI step keeps the budget accountable to one owner — the counters live in this skill's own transcript, never in a state file carried between phases.

## Why there is no separate external-bot watch

A Step 6.7 once backgrounded `/implement-suggestion <pr> --watch` for bot and human comments posted after the loop.
Every job it did is already done or cannot be done:

- `review-loop`'s apply step is `implement-suggestion --resolve-all`, which reads every open thread on the PR — any author, bot or human — on every iteration, so a comment that lands while the loop runs is already applied or answered.
- It pushed to the branch concurrently with the Step 7 CI watch, so the watch could certify a head the background loop had already moved past.
- A background sub-agent needs a harness that keeps running after the turn ends and a dispatch tool at this rung; an Agent0 Automation has neither.

A reviewer who comments after `create-pr` returns is picked up by the next `review-loop` run, or by `/implement-suggestion <pr> --watch` run on purpose.
`--no-feedback`, which disabled that watch, is still accepted and ignored.

## Why the CI caps are local, never shared

Prose asking an agent to *remember* a number across a step transition and a sub-agent fan-out is fragile; prose asking it to *record* one in the transcript is not — hence the printed `ci-watch attempt N/4` and `ci-auto-fix invocation N/2` lines.
There is no shared counter across skills or sub-agents.
Miscounting a local cap costs one extra 9-minute watch or one early escalation; miscounting a shared one produced a false green.
That trade — a correctness risk converted into a latency risk — is why the shared budget was removed.

## Why the Step 10 slots are mandatory

A degraded path that reports as a legitimate outcome is never fixed, because nobody learns it happened.
A named skip in the `Review loop` slot says the review exists and why it did not run; an omitted line reads identically to a clean run.

## Why there is one review, not two

A local review before the push and a posted review after it read the same diff twice.
The posted one is the one reviewers see and the one `implement-suggestion` answers, so it is the one kept; split mode keeps the local one only because no PR exists to post on.

## Why the review runs while CI runs, and the PR stays a draft

CI, especially end-to-end, usually outlasts the review, so a review that starts when the draft opens costs about nothing, and a CI failure unrelated to the code shows up before anyone waits on it.
The push comes first for that reason; the review never comes before it.
The PR stays a draft until Step 6.5 has returned and its fixes are pushed, because a reviewer that skips drafts and runs once per PR (Darkplane in `dash0hq/dash0` starts at the undraft) would spend its one review on unreviewed code.
Where the repo skips CI on drafts (`dash0hq/dash0`'s `pr-ci` and `e2e-for-pr` do), nothing overlaps and CI starts at the undraft; the review still comes first.
`create-pr` never marks the PR ready itself: a person, or Atelier's Ready after its own draft review, does that.
Atelier's Ready runs the same review on a draft that `create-pr --no-post-review` or `--existing` left unreviewed (Atelier's `rules/ready.md` § Draft review).
