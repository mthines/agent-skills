# Judging a deployed hypothesis

`verify` measures the metric in the after-window and `scripts/judge.mjs` returns the verdict.
`/deployment-verify`'s `decide.mjs` stays the authority on whether a change broke production; this rule judges whether the intended effect happened.

## Same query

The baseline and the after-window use the **identical query**: the SQL stored in the record's `metric.query`, with only the time range swapped.

```text
✗ baseline measured as p95 over all routes; after-window measured as p95 over GET /orders
✓ both windows run metric.query with [from, to] replaced; the record stores the query once
```

A baseline whose window or filter differs from the after-window is refused: re-run `validate` to re-baseline before `ship`.

## After-window

1. Take `deployed_at` from the record, set by `verify` from the PR's `deployment-verify` state (`deploy_live_at`) or `release.yml` deploy detection ([`hook.md`](./hook.md#verify)).
2. The after-window is `[deployed_at + ingest_wait_seconds, deployed_at + ingest_wait_seconds + after_window_hours]`.
3. Before that window has closed, do not measure: leave the record `deployed` and print `waiting until <ISO>`.
4. Measure the window as `{n, samples}`: run `metric.query` once per sub-window ([Noise from sub-windows](#noise-from-sub-windows)) and keep the per-bucket values.
   The record's baseline holds the same shape, taken at `validate`; give `judge.mjs` both windows as `samples`, never one window as `samples` and the other as a bare `stddev` (it refuses the mix).

## The verdict rule

Pipe the baseline and the after-window to `judge.mjs`:

```bash
echo '{"direction":"down","baseline":{"value":612,"n":940,"stddev":48},"after":{"value":371,"n":905},"min_effect_pct":10}' \
  | node ${CLAUDE_SKILL_DIR}/scripts/judge.mjs
# {"verdict":"CONFIRMED","effect_pct":39.4,"band_pct":15.7,"reason":"+39.4 % toward lower vs a 15.7 % band"}
```

Exit codes: 0 `CONFIRMED`, 10 `NEUTRAL`, 11 `INSUFFICIENT_DATA`, 20 `REGRESSED`, 2 bad input.

| Verdict | When | Transition |
| --- | --- | --- |
| `INSUFFICIENT_DATA` | The baseline or the after-window has fewer than `min_n` (default 30) samples | none; stays `deployed` and is re-judged next `verify` |
| `CONFIRMED` | The change moved the metric the intended way by at least the band | `deployed` → `confirmed` → `closed` |
| `REGRESSED` | The change moved the metric the wrong way by at least the band | `deployed` → `regressed` |
| `NEUTRAL` | The change moved the metric by less than the band, in either direction | `deployed` → `neutral` |

`effect_pct` is positive when the metric moved the intended way (`direction: down` means lower is better).
The band is the larger of `min_effect_pct` (default 10) and `k` baseline standard deviations (default 2) as a percentage of the baseline, so a noisy metric needs a larger effect to count.
A baseline of 0 has no ratio: any move off zero counts as a full-size effect in its direction.

```text
✗ p95 fell 12 %, baseline stddev 20 % of the value → CONFIRMED          (inside the 40 % noise band)
✓ p95 fell 12 %, baseline stddev 20 % of the value → NEUTRAL            (band = max(10, 2·20) = 40 %)
✗ 6 requests in the after-window, p95 fell 80 % → CONFIRMED
✓ 6 requests in the after-window → INSUFFICIENT_DATA, re-judged next verify
```

## Noise from sub-windows

Give each window as its per-bucket values, `samples`, plus `n` (total requests): `judge.mjs` derives the mean, the standard deviation, and the bucket count itself, then uses `stddev / √buckets`, the noise in the window's level, for both windows and compares the effect against `k` standard errors of the difference.
Never compute a standard deviation by hand.

```bash
echo '{"direction":"down","baseline":{"n":960,"samples":[440,560,500,380,620,500]},"after":{"n":950,"samples":[370,480,425,330,530,425]}}' \
  | node ${CLAUDE_SKILL_DIR}/scripts/judge.mjs
```

How to get the buckets, verified against live Dash0 (D0QL has no percentile, no standard deviation, no `sqrt`, and `time_bucket` returns one bucket per query):

| Stat | Query | Buckets |
| --- | --- | --- |
| `avg_ms`, `error_rate`, `throughput` | one D0QL query per sub-window: the same `metric.query` with `timeRange` narrowed to that sub-window (run them in parallel); use 6 to 12 buckets | the per-sub-window values |
| `p95_ms` | a PromQL range query with `step` = the bucket width over a duration histogram, when the service emits one; a service with no histogram cannot use this stat | the series points |

```text
✗ stat p95_ms read from spans with quantile(0.95)(duration)   (D0QL rejects quantile; the stat does not exist there)
✓ stat avg_ms from 12 D0QL sub-window queries → samples → judge.mjs
✗ stddev = the spread of individual request latencies (about the size of the mean), with no `buckets`: the band swallows every real effect
✓ samples = the stat per 2-hour sub-window: a true 25 % drop at 15 % bucket noise is confirmed in 100 % of simulated runs
```

Without `buckets` (a bare `stddev`), `stddev` is used as given, which is the conservative reading.
`node ${CLAUDE_SKILL_DIR}/scripts/simulate.mjs` replays seeded before/after pairs with a known truth and gates the false-alarm and miss rates; run it after any change to the band.
A series that repeats on a cycle shorter than the window (a daily peak) widens the bucket spread, so it makes the verdict more cautious, never less.

## After the verdict

- `CONFIRMED`: move to `confirmed`, then `closed`; write one lesson only when the result generalises ([`bus.md`](./bus.md#what-goes-in-lessons-instead)).
- `NEUTRAL`, `regressed`: `attempt: 1` → draft one revised hypothesis from what the data says (a different mechanism, not the same change again) and `bus.mjs --revise`; `attempt: 2` → escalate ([`bus.md`](./bus.md#retry-and-escalate)).
- `REGRESSED`: also check the PR's `deployment-verify` report.
  If its rollout is still running, it owns the rollback: record the verdict and do nothing else.
  improve never flips a flag and never opens a revert PR.
- `INSUFFICIENT_DATA` past `max_wait_days`: `deployed → escalated`, reason `no traffic to judge`.
