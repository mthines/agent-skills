# Scoring

Five scores, each an integer 0–5, rank the queue.
A separate deterministic rule decides whether a hypothesis may skip the human.
`scripts/score.mjs` computes both.

## The scores

| Score | 5 means | 0 means | Source |
| --- | --- | --- | --- |
| `evidence` | Reproduces in two windows, n ≥ 500, effect ≥ 3× the baseline's noise band | One window, n near `min_n`, inside the noise | The two `discover` and `validate` windows |
| `impact` | A top route by traffic, or a user-visible path | A route nobody uses | Request counts from the same query |
| `confidence` | `/confidence analysis` ≥ 90 % | < 50 % | The skill's own gate score ÷ 20, rounded |
| `risk` | Touches only `ui` or `other` files | Touches `critical` or `data` files | Inverted risk class (below) |
| `reversibility` | A feature flag covers it | A revert PR is the only way back | `release.yml` `flags.providers` and `rollback` |

Risk class comes from the files the change would touch: `riskClass(files)` in `deployment-verify/scripts/promote.mjs`, which reuses `agents/pr-reviewer/scripts/classify-shape.mjs`.
Map it to the `risk` score: `ui`/`other` 5, `config` 4, `api` 3, `data` 1, `critical` 0.
Before the change is written, estimate the files from the code-path lookup in `validate`, and re-score `risk` after the PR exists.

## Composite

`composite = 2·evidence + impact + confidence + risk + reversibility` (max 30).
It only orders the proposal queue: highest first.
It never grants autonomy.

```text
✗ composite 28 ≥ min_composite 20 → AUTO          (impact 5 hid risk 1)
✓ risk 1 < floor 3 → HUMAN                         (a floor is checked before the sum)
```

## AUTO or HUMAN

```bash
echo '{"scores":{...},"risk_class":"api","autonomy":{...},"streak":3}' | node ${CLAUDE_SKILL_DIR}/scripts/score.mjs
# {"composite":27,"eligibility":"HUMAN","reason":"api streak 3 < 5"}      exit 10 HUMAN, 0 AUTO
```

`AUTO` needs all of these; the first failure is the reason printed:

1. `improve.yml` has an `autonomy:` block.
   **Unset means every hypothesis is HUMAN.**
2. The risk class is not `critical` or `data`.
3. Every score is at or above its `autonomy.floors.<score>`.
4. `composite ≥ autonomy.min_composite`.
5. The class's streak ≥ `autonomy.min_streak`.

The streak comes from `bus.mjs --streak --repo <slug> --risk-class <class>`: the human-approved hypotheses of that class, newest first, counted while they ended `confirmed` or `closed`, stopping at the first `neutral`, `regressed`, `retried`, or `escalated`.
A failed hypothesis resets the class's streak to zero by construction.

## The human gate

`approve` is refused under `--unattended`.
Record the seconds between the proposal being shown and the approval; an approval under `autonomy.min_review_seconds` (default 60) is a rubber stamp: refuse it and ask again.
Print `score.mjs`'s eligibility beside the proposal: it is advisory while `autonomy` is unset, and it only ever shortens the human step once `autonomy` is configured.

## Tune from data

Every record keeps its scores.
To raise a threshold, list the confirmed and failed records of a class with `bus.mjs --list`, and set `autonomy.floors` and `min_composite` where no failed record would have been AUTO.
Never lower a floor to admit a record that failed.
