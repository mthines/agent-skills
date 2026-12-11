---
title: Atelier telemetry — schema, queries, and the dashboard
tags: [atelier, telemetry, schema, promql, sql, dashboards]
---

# Atelier telemetry: schema, queries, and the dashboard

The run-time rule is [`../rules/telemetry.md`](../rules/telemetry.md); the reasons are in [`telemetry.md`](./telemetry.md).
Read this file to query atelier's telemetry, build a panel, or change an attribute.

## Contents

- [Schema](#schema)
- [PromQL](#promql)
- [Abandoned runs](#abandoned-runs)
- [Reading it back](#reading-it-back)
- [Dashboard](#dashboard)

## Schema

Every attribute and metric name below is a dashboard contract: renaming one empties the panels that read it.

| Span | Attributes |
| --- | --- |
| `atelier.run` (root) | `atelier.run.outcome` (`merged` · `held` · `refused` · `failed` · `stopped` · `abandoned` · `awaiting_go`, a run that stopped before the merge for the user's go), `atelier.stage.reached`, `atelier.run.reason`, `atelier.run.reason_bucket`, `atelier.run.hold_kind` · `.hold_repeat` (a held run: what it waits on, [`rules/state.md` § Hold kinds](../rules/state.md#hold-kinds)), `atelier.hold.escalated`, `atelier.run.duration_s` · `.active_s` · `.wait_s`, `atelier.run.decisions`, `atelier.run.duplicate`, `atelier.run.resumed`, `atelier.resume.idle_s` · `.after` · `.after_bucket`, `atelier.abandon.last_event` · `.idle_s` · `.same_work`, `atelier.preflight.status` · `.gaps` (new only) · `.gap_count` · `.accepted` · `.accepted_count`, `atelier.tier`, `atelier.companions.decision` · `.skipped` · `.accepted`, `atelier.checklist.step`, `atelier.gate.decision` · `.refused_by` · `.contract_only` · `.early` · `.no_ci`, `atelier.user_visible`, `atelier.has_flag_contract`, `atelier.memory.lorekit` · `.lessons_used` · `.bus_failed` · `.decision_events` · `.outcomes_listed`, `atelier.outcomes.final` · `.changed`, `atelier.adapter.build` · `.verify`, `atelier.run.loops` · `.loop_end` (`no-progress` · `max`), `atelier.run.needs_you` (`decide` · `approve` · `fix-env` · `review`, from the hold kind alone, [`rules/terminal-contract.md` § Needs you](../rules/terminal-contract.md#needs-you)); ERROR only when the outcome is `failed` |
| `atelier.stage <name>` | `preflight` · `setup` (a resume before `--next`) · `build` · `companions` · `ready` · `merge`; `atelier.stage.name`, `.decision`, `.reason`, `.reason_bucket`, `.hold_kind` · `.hold_repeat` (a `hold`), `.recorded_as` (the state-machine stage when it differs); ERROR only on `failed` |
| `atelier.wait <kind>` | child of its stage; `atelier.wait.kind`, `atelier.wait.exit_code` |
| `atelier.loop <edge>` | a 1 ms child of the stage that failed; `atelier.loop.edge` · `.to` · `.iteration` · `.max` · `.result` (`loop` · `stop`) · `.stop` · `.fingerprint` |
| `atelier.outcome` | its own trace; `atelier.outcome` (`clean` · `reverted` · `hotfixed`), `atelier.outcome.previous`, `atelier.outcome.evidence_count`, `atelier.merge_sha` |
| every span | `vcs.repository.name`, `vcs.owner.name`, `vcs.repository.url.full`, `vcs.change.id` (PR number), `vcs.ref.head.revision`, `vcs.ref.head.name` (branch at preflight), `atelier.pr.url`, `atelier.pr.author` (the PR's GitHub login from `gh pr view --json author`, else, once merged, the merge commit's author), `atelier.ticket.id`, `atelier.ticket.url`, `atelier.task.title` (≤ 120 chars), `atelier.work.ref`, `atelier.run.id`, `atelier.harness`, `gen_ai.request.model`, `atelier.smoke`, `atelier.smoke_reason` |

`merge-gate.mjs` also records `gate.no_flag_class` (the no-flag class that let a diff through), `gate.flag_triggers` (how many flag triggers hit), `gate.trigger_kinds` (which rules fired, e.g. `"route"`), `gate.ui_lines` / `gate.story_lines` (matched UI lines, production vs. Storybook and tests), `gate.new_ui_files`, `gate.no_provider_warning` or `gate.no_deploy_verify_warning`, and `gate.human_verified` (`"valid"` · `"stale"` · absent).

`atelier.work.ref` is never empty: the PR URL, else the ticket URL, else the ticket id, else `<owner>/<repo>@<branch>`, else `unknown`; show it as a table's identifying column.
`atelier.*.reason_bucket` is a bounded enum (`REASON_BUCKETS` in `telemetry.mjs`); group by it, never by the free-text reason.
`atelier.*.hold_kind` is the hold's own kind (`HOLD_KINDS` in `state.mjs`), set by the record and never parsed from text: group held runs by it.

| Metric | Type | Attributes |
| --- | --- | --- |
| `atelier.runs` | CUMULATIVE sum, one series per run (`service.instance.id` = trace id), 0 baseline every 30 s | `atelier.run.outcome`, `atelier.smoke`, `atelier.run.duplicate`, `atelier.pr.author` (once known) |
| `atelier.prs.merged` | same shape, final value 1 when merged | `atelier.smoke`, `atelier.run.duplicate`, `atelier.pr.author` (once known) |
| `atelier.loops` | same shape, one series per edge and result, final value the count; only on a run that looped | `atelier.loop.edge`, `atelier.loop.result`, `atelier.loop.stop` (a stop), `atelier.smoke` |
| `atelier.run.state` | GAUGE, seconds: epoch time of the transition; one series per run and state | `atelier.run.id`, `atelier.work.ref`, `vcs.repository.name`, `atelier.stage.name`, `atelier.run.state` (`active` · `waiting_ci` · `waiting_review` · `waiting_human` · `waiting_other` · then the seven outcomes), `atelier.reason_bucket` (ended runs), `atelier.hold_kind` (held runs), `atelier.pr.author` (once known), `atelier.smoke` |
| `deployment.rollout.state` | GAUGE, seconds, from `deployment-verify` (service `deployment-verify`): epoch time of the rollout's last transition; keyed by `atelier.work.ref` (the run's PR URL) | `deployment.phase`, `deployment.step`, `deployment.outcome`, `deployment.env`, `atelier.smoke` |
| `atelier.outcomes` | CUMULATIVE sum, 0 then 1 per outcome change | `atelier.outcome`, `atelier.smoke` |
| `atelier.stage.duration` | DELTA histogram, seconds | `atelier.stage.name`, `atelier.stage.decision`, `atelier.smoke` |
| `atelier.wait.duration` | DELTA histogram, seconds | `atelier.wait.kind` (`human` = idle between a hold and the resume), `atelier.smoke` |

A run's `atelier.run.wait_s` equals the sum of its `atelier.wait` spans and of its non-`human` `atelier.wait.duration` points.

## PromQL

```promql
# correct: runs counted with the counter, anchored, the window equal to the step
sum by (atelier_run_outcome) (increase({otel_metric_name="atelier.runs", service_name="atelier", atelier_smoke=""}[1d] anchored))

# incorrect: one DELTA point per run has no baseline, so runs go missing
histogram_count(increase({otel_metric_name="atelier.stage.duration"}[1d]))
```

The board ("Pipeline now") reads `atelier.run.state`; an ended run, `held` included, drops off the in-flight panels:

```promql
# correct: the newest state per run, runs that have ended removed
topk by (atelier_run_id) (1, last_over_time({otel_metric_name="atelier.run.state", service_name="atelier", atelier_smoke=""}[3d]))
  unless on (atelier_run_id) last_over_time({otel_metric_name="atelier.run.state", service_name="atelier", atelier_smoke="", atelier_run_state=~"merged|held|refused|failed|stopped|abandoned|awaiting_go"}[3d])

# incorrect: every state a run passed through, so one PR is listed once per state
last_over_time({otel_metric_name="atelier.run.state", service_name="atelier", atelier_smoke=""}[3d])

# incorrect: time() - gauge returned one value for every series in Dash0
time() - topk by (atelier_run_id) (1, last_over_time({otel_metric_name="atelier.run.state", service_name="atelier"}[3d]))
```

Stage percentiles and totals come from the `atelier.stage.duration` histogram, never from `dash0.spans.duration`, which returns no value grouped by `atelier_stage_name`.

```promql
# correct: p90 per stage from atelier's own histogram, smoke runs dropped
histogram_quantile(0.9, sum by (atelier_stage_name) (increase({otel_metric_name="atelier.stage.duration", service_name="atelier", atelier_smoke=""}[$__range])))

# incorrect: the derived span metric returns no value per stage, so the panel is empty
histogram_quantile(0.9, sum by (atelier_stage_name) (increase({otel_metric_name="dash0.spans.duration", otel_span_name=~"atelier.stage .*"}[$__range])))
```

D0QL has no `quantile`.

## Abandoned runs

| Attribute | Value |
| --- | --- |
| `atelier.abandon.last_event` | the open stage, plus the checklist step or decision when the last record names one: `stage companions · checklist sentinel`, `decision build hold` |
| `atelier.abandon.idle_s` | seconds from its last record to the next run's start |
| `atelier.abandon.same_work` | the next run names the same PR, else the same ticket, else the same repo and branch |
| `atelier.run.duplicate` | `true` when it recorded no decision and was active ≤ 20 s (`DUPLICATE_MAX_ACTIVE_S`); its bucket is then `duplicate` |

A duplicate is a double invocation or a dropped start, not lost work: every throughput panel filters `atelier_run_duplicate=""`, the merge rate's denominator too.
A run that ended `awaiting_go` is the first half of a merge the user's `--merge` run finishes: the merge rate drops it from its denominator with `atelier_run_outcome!="awaiting_go"`.

```promql
# correct: duplicates and awaiting_go runs leave the denominator; a merged run is neither
sum(increase({otel_metric_name="atelier.prs.merged", service_name="atelier", atelier_smoke=""}[$__range] anchored)) / sum(increase({otel_metric_name="atelier.runs", service_name="atelier", atelier_smoke="", atelier_run_duplicate="", atelier_run_outcome!="awaiting_go"}[$__range] anchored))

# incorrect: short double invocations halve the merge rate
sum(increase({otel_metric_name="atelier.prs.merged", service_name="atelier", atelier_smoke=""}[$__range] anchored)) / sum(increase({otel_metric_name="atelier.runs", service_name="atelier", atelier_smoke=""}[$__range] anchored))
```

## Reading it back

Run with the Dash0 `sql` tool on the dataset the export targets; `duration` is nanoseconds, and an absent attribute reads `''`.

```sql
-- recent runs: one row per run, identified by work.ref even before a PR exists
SELECT timestamp AS started, span_attributes['atelier.work.ref'] AS work, span_attributes['atelier.ticket.id'] AS ticket, span_attributes['atelier.task.title'] AS task,
       span_attributes['atelier.run.outcome'] AS outcome, span_attributes['atelier.stage.reached'] AS reached, span_attributes['atelier.run.reason_bucket'] AS why,
       round(duration / 1e9) AS duration_s, span_attributes['atelier.pr.url'] AS pr, span_attributes['atelier.run.id'] AS run_id
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name = 'atelier.run' AND span_attributes['atelier.smoke'] != 'true'
ORDER BY started DESC LIMIT 50

-- runs per time bucket by outcome
SELECT time_bucket(timestamp) AS t, span_attributes['atelier.run.outcome'] AS outcome, count() AS runs
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name = 'atelier.run' AND span_attributes['atelier.smoke'] != 'true'
GROUP BY t, outcome ORDER BY t

-- merged PRs (run over the week you want)
SELECT uniqExact(span_attributes['atelier.pr.url']) AS merged FROM spans
WHERE resource_attributes['service.name'] = 'atelier' AND name = 'atelier.run' AND span_attributes['atelier.run.outcome'] = 'merged' AND span_attributes['atelier.smoke'] != 'true'

-- runs and merged PRs by author (a PR whose own author and merge commit both had none groups under '')
SELECT span_attributes['atelier.pr.author'] AS author, countIf(span_attributes['atelier.run.outcome'] = 'merged') AS merged, count() AS runs
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name = 'atelier.run' AND span_attributes['atelier.smoke'] != 'true'
GROUP BY author ORDER BY merged DESC

-- time per stage (avg and max; percentiles: the dashboard's atelier.stage.duration panels)
SELECT span_attributes['atelier.stage.name'] AS stage, count() AS n, avg(duration) / 1e9 AS avg_s, max(duration) / 1e9 AS max_s
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name LIKE 'atelier.stage %' GROUP BY stage

-- active vs waiting, per run and in total
SELECT sum(toFloat64OrZero(span_attributes['atelier.run.active_s'])) AS active_s, sum(toFloat64OrZero(span_attributes['atelier.run.wait_s'])) AS waiting_in_run_s,
       sum(toFloat64OrZero(span_attributes['atelier.resume.idle_s'])) AS waiting_on_human_s
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name = 'atelier.run' AND span_attributes['atelier.smoke'] != 'true'

-- where runs stop, and why
SELECT span_attributes['atelier.stage.name'] AS stage, span_attributes['atelier.stage.decision'] AS decision, span_attributes['atelier.stage.reason_bucket'] AS why, count() AS n
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name LIKE 'atelier.stage %' AND span_attributes['atelier.stage.decision'] IN ('hold', 'refuse', 'failed')
GROUP BY stage, decision, why ORDER BY n DESC

-- companions most often skipped, and preflight gaps
SELECT span_attributes['atelier.companions.skipped'] AS skipped, span_attributes['atelier.preflight.gaps'] AS gaps, count() AS runs
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name = 'atelier.run' GROUP BY skipped, gaps ORDER BY runs DESC

-- revert and hotfix rate over merged PRs that reached a final outcome
SELECT uniqExact(span_attributes['atelier.pr.url']) AS classified,
       uniqExactIf(span_attributes['atelier.pr.url'], span_attributes['atelier.outcome'] = 'reverted') AS reverted,
       uniqExactIf(span_attributes['atelier.pr.url'], span_attributes['atelier.outcome'] = 'hotfixed') AS hotfixed
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name = 'atelier.outcome' AND span_attributes['atelier.smoke'] != 'true'

-- memory: LoreKit reachability, lessons applied, decision events expected, sweep reads
SELECT span_attributes['atelier.memory.lorekit'] AS lorekit, count() AS runs, sum(toFloat64OrZero(span_attributes['atelier.memory.lessons_used'])) AS lessons,
       sum(toFloat64OrZero(span_attributes['atelier.memory.decision_events'])) AS decision_events, sum(toFloat64OrZero(span_attributes['atelier.memory.bus_failed'])) AS bus_failed,
       sum(toFloat64OrZero(span_attributes['atelier.memory.outcomes_listed'])) AS outcome_reads
FROM spans WHERE resource_attributes['service.name'] = 'atelier' AND name = 'atelier.run' GROUP BY lorekit
```

A pr-reviewer or other skill's trace started during a run joins by PR and time: its `dash0.gen_ai.vcs.pull_request.url` equals the run's `atelier.pr.url`, and its timestamp falls inside the run's `atelier.stage build` or `ready` span.

## Dashboard

[`dashboards/atelier.json`](../dashboards/atelier.json) is a Perses dashboard: the pipeline now (in-flight runs by stage and state, recently ended runs with their reason), the rollout after the merge (`deployment.rollout.state`, written by `deployment-verify`), throughput, bottlenecks (stage time, active vs waiting), why runs stop (holds, companions, preflight, outcomes), and memory.
Import it in Dash0 under Dashboards → Create → Import (paste the JSON), or apply it as a `PersesDashboard` resource through the Dash0 operator; never edit it from a run.
Import it into the dataset the export targets (`Dash0-Dataset` in `ATELIER_OTLP_HEADERS`, `PR_REVIEWER_OTLP_HEADERS`, or `OTEL_EXPORTER_OTLP_HEADERS` under `ATELIER_TELEMETRY=on`) on the Dash0 instance that endpoint belongs to.

### Build recovery

The Build recovery row groups PR episodes by the first early-gate refusal or Build hold.
A repeated check, a new head, or a resumed invocation in the same telemetry directory keeps the episode open until an early-gate pass or a Build `proceed`.
Separate clones and explicit run directories have independent histories.
Failed and refused Build records alone leave recovery unobserved.
A budget hold records `budget_exhausted` or `budget_unknown` as the impediment even when the initial cause was a missing contract.

Each transition emits an `atelier.build.friction` span on the current run trace.
The dashboard reads one start timestamp and one recovery duration per episode, and a gauge for each distinct handoff reason.
A recovery in the opening run with no recorded handoff is classified as autonomous; a recovery after a recorded handoff is attributed to that handoff; other cross-run recoveries are unknown.
The percentage uses completed episodes as its denominator; the open-age panel covers episodes observed in the selected window.
Rejected status proposals have a separate per-run total grouped by a bounded mismatch reason; no PR text or proposed reason is a metric label.
