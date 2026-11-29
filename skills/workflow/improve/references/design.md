# Why `improve` is shaped this way

## A separate skill, not part of atelier

atelier sequences stages and delegates; it owns no telemetry reading and no memory of what shipped.
A baseline and a hypothesis bus are useful without atelier: `/aw-verify`, a manual deploy, or a cron can all read and write them.
So `improve` is a suite skill beside `aw-verify` and `deployment-verify`: its config lives in `.agents/aw/`, and atelier is one opt-in caller.

## Why not extend `deployment-verify`

`deployment-verify` answers "did this change break production?" inside one rollout window, and a script decides.
`improve` answers "was this change worth making?" across many changes over time, and it needs a stored reference with a noise band and a record of what was tried.
The regression authority stays `decide.mjs`: `judge.mjs` only judges the intended effect, and a `regressed` verdict never triggers a rollback from here.

## Why a bus and not lessons

A hypothesis is a unit of work with a state, not advice.
Lessons are injected into later sessions as considerations; a pending hypothesis injected as advice would be noise.
So the record is a `kind: bus` entry under its own tag, the count is bounded, and only a pattern that generalises across hypotheses becomes a lesson in `loop::improve-lessons`.

## Why several scores and a separate rule for autonomy

A single sum lets a large impact hide a large risk: impact 5 and risk 1 totals the same as the reverse.
So the sum only ranks the queue, and AUTO is decided by floors, an excluded set of risk classes, and a track record.
Defaulting to HUMAN means autonomy is earned from the recorded scores and outcomes, not assumed.

## Why the streak is derived from the bus

The deployment-verify autonomy signal keeps a separate counter record per risk class and updates it on each event.
Here every hypothesis already carries its approval time and its outcome, so the streak is a pure function of the bus.
There is no second record to drift from the first, and a failed hypothesis resets the streak by construction.

## Why the baseline is stored with its query

A comparison is only as honest as the equality of its two measurements.
Storing the query text once and swapping only the time range makes "same query" structural, not a thing to remember.

## Why one retry

A neutral result often means the mechanism was wrong, not the metric.
One revised hypothesis learns from the first result; a second failure on the same route is a signal to hand it to a human, not to keep guessing.

## Alternatives considered

- **A committed JSON file for the bus.** Diffable, but every state change needs a commit, and a deploy finishing on another machine cannot write it.
- **GitHub issues as the bus.** Visible to humans, but slow to query by state and noisy; escalation already files a ticket where a human must act.
- **Fully autonomous from day one.** Fastest loop, highest churn on a noisy metric; the first runs measure how good the hypotheses are.
