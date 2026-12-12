# /pr-review — why it is shaped this way

The operational authority is [`../SKILL.md`](../SKILL.md); the `remember` rule is [`../rules/remember.md`](../rules/remember.md).
This file records why each choice exists, so a later edit can tell a load-bearing line from an incidental one.

## Why it is read-only

Read-only is the whole distinction from `review-loop`, `/implement-suggestion`, and `/polish`: you get a review, and your working tree is exactly where you left it.

## Why the pass-through flags are never validated

The agent owns its flag grammar.
A skill that rejects an unrecognised flag has to be edited every time the agent gains one, and the failure is silent: the user's flag is dropped and the review runs without it.

## Why `pr-reviewer` needs a PR

It reads threads, gates, and its own prior state from the PR object, so there is nothing to degrade to on a branch with no PR.
A missing `gh` is a resolution problem only — the agent itself is MCP-capable.

## Why the caller dispatches the workers first

The dispatched reviewer holds no dispatch tool of its own, so on a `hybrid` budget the caller runs the intent finder and the other finders as two workers in one message, then dispatches the reviewer with their files beside its context.
An isolated intent finder catches high-severity defects that the same finder misses when it runs in the reviewer's context, because the reviewer's context is already full of the other finders' framing.
Workers first, then the reviewer, is the one shape every host can run: a host whose sub-agents block the caller (Agent0) still gets the two workers concurrently, and no reviewer has to poll for a file that may not exist yet.
One shared `prepare-review.mjs` run serves all three: a worker that runs its own prepare repeats the GitHub reads and leaves a worktree behind.

## Why absent dispatch is a skip, not an inline review

Review independence comes from a fresh, isolated context.
An inline review is a self-review wearing a reviewer's label, which is worse than no review because it is reported as one.
Absence is a property of the dispatch topology, settled before any code is read, so a retry costs a round trip and returns the same answer.
The test is by capability, because a test for the name `Task` skips the review on every harness that spells the tool `Agent`.

## Why one dispatch, and why the verdict is reported as returned

A second pass over an unchanged head re-reads the same code and re-posts the same report; iterating against fixes is `review-loop`'s job.
The gates and the verifier made the verdict with evidence; re-adjudicating it here would produce two disagreeing verdicts for one run.
The agent rewrites its sticky report in place so a PR does not accumulate copies, so this skill writes nothing to GitHub.

## Why an already-reviewed head is a skip

The reviewer's zero-delta path already skips the inline review, but it still costs a prepare, a dispatch, and a gate check to return the report the PR already carries.
Step 2's item 4 reads the `.mode` that prepare computed, so the stop adds no GitHub call.
`--force` is a skill flag rather than an agent flag so the agent's surface does not grow: it maps to the agent's existing `--full`, the one flag that makes a same-head re-run a real review.

## Which review command

| Command | Reviews | Applies findings | Pushes | Loops |
| --- | --- | --- | --- | --- |
| **`/pr-review <PR>`** | yes | **no** | no | no — one dispatch |
| [`/implement-suggestion <PR>`](../../../workflow/implement-suggestion/SKILL.md) | no — applies existing comments | yes | yes | no (`--watch` repeats) |
| [`review-loop`](../../review-loop/SKILL.md) | yes | yes | yes | yes, cap 5, converges on threads + CI |
| [`/polish`](../../polish/SKILL.md) | yes | mechanical only | no | no — one pass each |
