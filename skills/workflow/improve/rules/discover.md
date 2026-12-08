# Discover and validate

## Config

`.agents/aw/improve.yml`, committed; absent means the skill is off everywhere, including the atelier hook.
Schema: [`improve.schema.json`](../improve.schema.json) — every key, its type and its default. Example: [`improve.example.yml`](../improve.example.yml).

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/workflow/improve/improve.schema.json
version: 1
services: [api-gateway]          # discover scope
routes: ["GET /orders*"]         # span names that count as routes besides HTTP-method names (a non-HTTP service sets e.g. "tools/call *")
exclude_routes: ["tools/call slow_by_design_*"]  # span names never proposed: foreign spans, tools that are slow by design
stats: [avg_ms, error_rate]      # avg_ms, error_rate, throughput (D0QL); p95_ms only over a PromQL duration histogram
window_hours: 24                 # the baseline window
after_window_hours: 24           # how long the after-window runs
ingest_wait_seconds: 120
max_open: 20
max_wait_days: 14
min_n: 30
min_effect_pct: 10
atelier_hook: false              # true: atelier's Deliver step runs `verify`
autonomy:                        # unset = every hypothesis is HUMAN
  min_composite: 20
  floors: { evidence: 3, risk: 3 }
  min_streak: 5
```

`/improve setup` interviews for the services and routes, then writes it with `atelier_hook: false` and no `autonomy`, the `yaml-language-server` line above as its first line.
A field you cannot read stops the run with `STOPPED — improve.yml: <field>`; never substitute a default for a value that is present but unreadable.

## Discover

1. Read the services, routes, and stats from the config.
2. For each `(service, route, stat)`, run one query over `[now − window_hours, now]` through the telemetry backend, reading it as `deployment-verify/rules/telemetry.md` does (the window SQL) and `telemetry-verify/rules/dash0-mcp.md` selects the Dash0 tools.
   One query per `(service, route)` over the whole window is enough to rank candidates: it returns `value` and `n`.
   The per-bucket `samples` the verdict needs are collected later, at `validate` ([`judge.md`](./judge.md#noise-from-sub-windows)), only for the hypothesis that survives.
   Store the query text in `metric.query`.
3. Keep a candidate only when it clears **all** of these:
   - It is a request route: its span name starts with an HTTP method (`GET `, `POST `, `PUT `, `PATCH `, `DELETE `) or it matches the configured `routes`; and it does not match `exclude_routes`.
     A workflow, job, or consumer span (for example `RunWorkflow:…`, or an average of minutes) is not a latency candidate.
   - `n ≥ min_n` and the stat is far enough from the service's other routes to be a signal (average latency more than 2× the median route, an error rate above the service's own, throughput falling week over week).
   - It is not already on the bus under `<service>:<route>:<stat>:<direction>` in any state but `closed` or `rejected`.
   - The bus has room: `max_open` minus the open records.
4. When more candidates qualify than there is room, rank them by impact and keep the top: for `avg_ms`, total time `n × avg_ms`; for `error_rate`, the error count; for `throughput`, the lost requests.
5. For each kept candidate, write its hypothesis, then score it ([`scoring.md`](./scoring.md)) and `bus.mjs --put` the record as `proposed`:
   - With a mechanism and a code path you can name now: one sentence naming both, and `confidence` up to 3.
   - Without one: an investigation, `hypothesis: "mechanism unknown: <stat> is <x> vs peers"`, with `confidence` 1.
     `validate` must turn it into a mechanism and a code path, or reject it ([below](#validate)); it never reaches `approved` as an investigation.
6. Print the queue ordered by `composite`.
7. When **no** candidate cleared and the route rule was the filter that removed the most spans, print the five busiest non-matching span names with `n`, `avg_ms`, and errors, then `Needs you: set routes / exclude_routes (suggested values)`.
   Name a span you suspect is foreign (a span from another repo's instrumentation, or a different `service.name`) as an `exclude_routes` suggestion; never write the config yourself.

```text
✗ "GET /orders is slow, optimise it"                         (no mechanism, no code path)
✓ "cache the tenant lookup in GET /orders (src/orders/list.ts:42); ~40 % of its p95 is that query"
✗ propose a change on a route with 11 requests in the window  (n < min_n)
✗ propose a second hypothesis for a route already `deployed`   (the first is unjudged)
✗ propose "RunWorkflow:SubmitInvoiceV2" (avg 3 610 s)            (a workflow span, not a request route)
✗ move an investigation (confidence 1, no code path) to `approved`  (validate must name the mechanism first)
```

Never propose a change to a `critical` or `data` path without marking `risk` 0 or 1; they stay HUMAN.

## Validate

1. Re-run `metric.query` over a window that does not overlap the baseline window and ends before now; use the previous `window_hours` before the baseline's `from`.
2. The signal must reproduce: the second value within the baseline's noise band, and the same direction of difference from the service's other routes.
   Otherwise `bus.mjs --apply --to rejected --reason "did not reproduce: <values>"`.
   Judge the two unchanged windows against each other with `judge.mjs` (an A/A check, per-bucket `samples` for both).
   Anything but `NEUTRAL` means the metric drifts on its own, so it cannot show a change: `--to rejected --reason "unstable: A/A <verdict> <effect> %"`.
3. Look at the shape before the mechanism.
   Stable bucket averages prove nothing about a fixed cost (110 000 samples average out whatever the spread).
   Instead:
   - Count requests by speed band with `countIf` (under 5 ms, under 50 ms, under 300 ms, under 1 s, over 2 s): a fast mode that holds only a few percent of requests means the fast path is not engaged.
   - Group by one dimension (`url.path`, region, tenant): a split where one value is fast and the rest slow usually names the mechanism.
   - Pull one slow trace and list its spans: a single root span with no children means the time is unobserved, which is a `measurable` gap to record, not a mechanism.
   - A cause named inside one span (a database statement, an external call) needs a measurement that isolates it from the other work in that span, such as `EXPLAIN (ANALYZE, TRIGGER)` or the cause run alone.
     A span's total time cannot separate a trigger from a commit wait.
     Without that measurement, set `confidence` to at most 3 and name the missing measurement in the record's hypothesis.
4. Locate the code path the hypothesis names; for an investigation, find one (the handler, then what it calls) and rewrite the hypothesis around it.
   If none is found, or the mechanism contradicts the code, `rejected` with that reason.
5. Run `Skill("confidence", "analysis …")` and `Skill("critical", "analysis …")` on the hypothesis.
   A `critical` finding that names a failure mode in the taxonomy and is not answered → `rejected`.
   A `confidence` score below 70 % leaves the record `proposed`: print the measurements that would raise it under `Needs you:`; never move it to `validated`.
6. Re-score `evidence` and `confidence`, store the baseline as the **second window's** per-bucket `samples` and `n` (the form `verify` measures the after-window in; `judge.mjs` refuses a sampled after-window against a baseline with none), then `--to validated`.

When the data contradicts the mechanism but points at another one, `--to rejected` the hypothesis with the contradicting evidence, then `bus.mjs --put` a new `proposed` record with `parent` set and `attempt: 1`; never `--revise`, which is only for a deployed result ([`bus.md`](./bus.md#retry-and-escalate)).

```text
✗ validate by re-reading the same window      (it cannot disagree with itself)
✓ validate on the 24 h before the baseline's window; reproduced: p95 598 ms, n 910
```
