# Watch mode (`--watch`)

Loaded only when `--watch` is in `$ARGUMENTS`.
`--watch` repeats the single pass on **one PR**: after each push it waits for reviewers to respond to the new commit, then applies the next round, until they go quiet or the cap is hit.
Run it on purpose for reviewers who comment after the automated passes; `create-pr`'s `review-loop` already applies every open thread on every iteration.

## Preconditions and parameters

- Exactly one `OPEN` PR. More than one: print `--watch operates on a single PR; pass exactly one.` and exit. Empty `$ARGUMENTS` uses the active-PR detection.

| Parameter | Flag | Default |
| --- | --- | --- |
| Max iterations | `--max-iters <n>` | `5`; clamped silently to `10` |
| Poll interval | `--interval <secs>` | `300`; clamped to `540`, because the harness kills a longer call before the loop's own bound fires |

## The loop

```text
baseline = HEAD sha + current UTC timestamp
for iter in 1..max-iters:
    outcome = review-activity poll (below)
    if outcome == POLL_ERROR:                      stop "poll error"   # never read a broken probe as quiet
    if outcome == NO_FEEDBACK and iter > 1:        stop "reviewers quiet"
    run ONE single pass (Phases 1–7) over comments newer than baseline.timestamp
    baseline = new HEAD sha + new UTC timestamp    # the next round sees only fresh feedback
    CI = read check state once at the head          # classified per review-loop rules/ci.md
    if CI == red:                                   stop "ci red — <check names>"
    if CI == error:                                 stop "ci error — <verbatim>"
    if the pass applied 0 and surfaced 0:           stop "nothing actionable left"
stop "iteration cap (<max-iters>)"

before reporting ANY stop: if the recorded CI state is pending or unread, read it once more at the
current head with the same classification; a red there overrides the stop reason with "ci red — <check names>"
```

- Iteration 1 runs a pass even on `NO_FEEDBACK`: feedback posted before the watch started still counts.
- Each pass judges its comments exactly as Phase 4 does; a surfaced comment stays surfaced on every later pass.
- Resolved threads are filtered at fetch, so a comment an earlier iteration addressed does not come back.

## Waiting for new review activity

Run the shared [review-activity poll](../../../../agents/shared/rules/review-activity-poll.md#the-poll); it owns the procedure.
Issue its Bash call with the tool parameter `timeout: 600000`.
Its outcomes map onto the loop above: `NEW_FEEDBACK` runs the pass, `NO_FEEDBACK` stops after iteration 1, `POLL_ERROR` reports the stderr and stops.
The poll decides only whether to run a pass; Phases 2–4 decide what to apply.

## CI is a stop reason, never a fix

Read and classify check state exactly as [`review-loop`'s `rules/ci.md`](../../../quality/review-loop/rules/ci.md) does (green, pending, red, error, and the registration poll for a head with no checks yet), but act differently: watch mode dispatches no `ci-auto-fix`, pushes no CI fix, and spends none of its handoffs.
On a red stop, name the failing checks and the next step: `ci-auto-fix`, or `review-loop`, which composes both.

## Report

Replace the Phase 7 table with a per-iteration roll-up:

```markdown
## Implement-Suggestion (watch) — <owner>/<repo>#<n>

| Iter | New feedback | Applied | Surfaced | Skipped | Commits | Pushed | Resolved |
|------|--------------|---------|----------|---------|---------|--------|----------|
| 1    | 4            | 3       | 1        | 0       | abc1234, def5678, 9a0bcde | ✓ | 3/3 |
| 2    | 0            | —       | —        | —       | —       | —      | —   |

Stopped: reviewers quiet after 2 iterations.
Head commit: 9a0bcde
Surfaced (needs you): <one line per surfaced comment across all iterations, or "none">
```

`Stopped:` is one of `reviewers quiet`, `nothing actionable left`, `ci red — <check names>`, `ci error — <verbatim>`, `iteration cap (<n>)`, or `poll error`.

## Hard rules

- **Never exceed the iteration cap.** A runaway bot conversation must terminate.
- **Never undraft the PR.** The user decides readiness.
- **Never re-apply a comment an earlier iteration processed.** Advance the baseline after each pass.
