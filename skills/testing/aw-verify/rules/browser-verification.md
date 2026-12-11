---
title: Witnesses — the shared specs and edge probes in the browser, each window read back by telemetry-verify
impact: HIGH
tags:
  - ui-verify
  - intent-spec
  - edge-cases
  - playwright
  - telemetry-verify
---

# Witnesses

Phase 3 checks every acceptance criterion and every applicable edge case against the environment's `url` with evidence, and has `telemetry-verify` read back every window.
`ui-verify` owns the spec format, the runners, screenshots, recordings, and its adversarial pass; `telemetry-verify` owns the telemetry read; this rule decides what to feed them and when.

## Step 1 — Publish the acceptance specs

| Condition | Action |
| --- | --- |
| The PR body has no ui-verify block, and the push policy allows writing to this PR (`always`, or `own-prs` and you are the author) | `Skill("ui-verify", "author <pr-url>")` — it lifts `.agent/{branch}/specs.md` verbatim into the PR body |
| The PR body has a block, `specs.md` has a spec the block lacks or words differently, and the policy allows writing | Refresh it with `Skill("ui-verify", "author <pr-url>")`; a stale block is the spec `ui-verify run` will check |
| The PR body already has a current block, or the policy forbids writing | Leave the PR body alone; note `spec not published (<reason>)` in the report |
| The diff has no UI files | No spec block; the criteria still go up as the `intent` region ([`intent.md § Step 6`](./intent.md#step-6--publish-the-criteria-on-the-pr)) |

`edge-specs.md` and `edge-specs.api.md` are never published; edge probes are local evidence.

## Step 2 — Run the browser witness

Record `window_start` (UTC ISO-8601) before and `window_end` after each invocation, in `.agent/{branch}/verify/probes.jsonl`.
Under the `command` stack driver, also record each process log's byte size before and after as `log_offsets` ([`stack/command.md § Logs`](./stack/command.md#logs-for-the-logs-telemetry-backend)); `telemetry-verify`'s `logs` backend reads that byte range.

```text
Skill("ui-verify", "run .agent/<branch>/specs.md --env <env> [--as <role>] --url <url> --no-telemetry --no-comment")                         # acceptance specs
Skill("ui-verify", "run .agent/<branch>/verify/edge-specs.md --env <env> [--as <role>] --url <url> --no-adversarial --no-telemetry --no-comment")   # edge specs, local only
```

- Always pass `--url`: on `local` it is the stack's `url`, so `ui-verify` never falls through to the deployed preview; on `preview` it is the URL Phase 2 resolved.
- `--as <role>` is forwarded unchanged when the run has it; without it `ui-verify` signs in as the default identity.
- `--env` picks the login and fixtures from `.agents/aw/environments.yml` via `.agent/{branch}/aw-target.<env>.yml` (`aw-target.<env>.<role>.yml` under `--as`).
- Keep the adversarial pass on for the acceptance run: hostile input, double submit, failed requests, keyboard-only, small viewports.
- Login fails → run `/aw-verify setup` once and retry; never hand-roll a login. `.agents/aw/notes.md` names any repo-specific login step.
- Wait for a page-specific element, never `networkidle`: RUM beacons and background refetches keep the network busy. An `ERR_ABORTED` on a superseded request is not a defect.

One `probes.jsonl` line per spec, joined to its criterion by the `AC-n` / `EC-n` in the spec title:

```json
{"id": "EC-9", "title": "Save while the API fails", "result": "fail", "window_start": "2026-10-07T09:12:03Z", "window_end": "2026-10-07T09:12:41Z", "screenshots": [".agent/feat-x/.ui-verify/captures/ec-9.png"], "recordings": [".agent/feat-x/.aw-tester/recordings/spec-3.mp4"]}
```

`screenshots` and `recordings` list every image and video path `ui-verify` reported for that spec, relative to the checkout root; Phase 5 uploads them into the PR comment.

## Step 3 — Read all windows with `telemetry-verify`, once

After the last batch of Step 2 and Step 4 closes, dispatch the telemetry witness once over every window in `probes.jsonl`:

```text
Agent(subagent_type="general-purpose",
      prompt='Run Skill("telemetry-verify", "--env <env> --windows .agent/<branch>/verify/probes.jsonl --driver <driver> [--host <preview host>] --brief .agent/<branch>/verify/intent.md --out .agent/<branch>/verify/findings.jsonl --no-comment") and return only its TELEMETRY block')
```

- One dispatch per run: a sub-agent's setup costs about as much as its reads, so per-window dispatches multiply cost without adding evidence.
- A fix loop dispatches once more, over the windows it re-probed.
- Store the block in `.agent/{branch}/verify/telemetry.md`; the report takes the `AC-n` journey lines from it.
- `telemetry.yml` `backend: none` or `telemetry-verify` not installed → one line `telemetry: skipped (<reason>)`; never a pass.
- `aw-verify` owns the telemetry read, so both runs pass `--no-telemetry`; a window is never read twice.
- `aw-verify` owns the PR comment, so every `ui-verify` and `telemetry-verify` call passes `--no-comment` ([`pr-comment.md § When to post`](./pr-comment.md#when-to-post)).

**`ui-verify` or the browser MCP unavailable** (not installed, or it answers 403): load the `playwright-cli` skill, or run the repo's own Playwright from the package that depends on it (the root may resolve another version), and execute the same spec files step by step, capturing a full-page screenshot per `**Expected:**` item into `.agent/{branch}/verify/captures/`.

## Step 4 — API and worker probes

`api:` and `worker:` acceptance criteria, and every `[api:]` and `[worker:]` edge row, are probed here; the `[ui:]` edge rows in `edge-specs.md` already ran in Step 2.
Run each block of `.agent/{branch}/verify/edge-specs.api.md` ([`edge-cases.md` § API and worker specs](./edge-cases.md#api-and-worker-specs)) as one window: its `**Request:**` calls in order, then its `**Expect:**` items, then its `**No side effect:**` reads.

```bash
start=$(date -u +%FT%TZ)
# EC-12 [api:POST /api/views] Bad input — **Request:** a 5 000-character name
curl -sS -o /tmp/verify-ec12.json -w '%{http_code} %{time_total}\n' -X POST "$API_URL/api/views" \
  -H 'content-type: application/json' -d '{"name":"'"$(printf 'x%.0s' {1..5000})"'"}'
# **Expect:** a 4xx with a field error; a 5xx is a `crash` finding
# **No side effect:** the views listing has the same count as before the call
end=$(date -u +%FT%TZ)
```

- Append one `probes.jsonl` line per block, joined by its `EC-n` like a browser spec, with `result` `pass` only when every `**Expect:**` and `**No side effect:**` item held.
- A failed `**No side effect:**` item is its own observation: a rejected request that still wrote is `ungraceful`, a duplicate effect from a repeated delivery is `functional`.
- Auth comes from `.agents/aw/notes.md` or the repo's README; never paste a token into a file under `.agent/`.
- For a `worker:` block, enqueue the message or trigger the job, then check its outcome in the data it writes — read-only queries, or roll back what you insert.
- A block needs a backend that only the deployed environment has (a queue, a seeded tenant) and it is missing → `skipped (unreachable: <what>)`, never `pass`.

## Step 5 — Record findings

Append to `findings.jsonl` per [`findings.md`](./findings.md):

| Observation | Kind |
| --- | --- |
| A failed `**Expected:**` item on an acceptance spec | `functional` |
| A failed `**Expected:**` or `**Expect:**` item on an edge spec | `ungraceful`, or `crash` for a crash or 5xx |
| A failed `**No side effect:**` item | `ungraceful` for a rejected request that still wrote, `functional` for a duplicate effect |
| An uncaught console error or failed request during a passing spec | `crash` or `telemetry-error` |
| A `ui-verify` adversarial finding | Map to a kind; keep its screenshot as evidence |
| A `ui-verify` layout finding (overlap, clipped text, overflow) | `layout`, `severity: high` as already graded by `grade-layout.mjs` — never re-judge its severity down; keep its viewport screenshot as evidence |
| A `TELEMETRY` finding | Already written by `telemetry-verify` as `T-<n>`; do not duplicate it |
| A confusing but working flow | `ux`, after `Skill("ux", "<component path> — <what felt wrong>")` confirms it |

## Common mistakes

- Putting `edge-specs.md` or `edge-specs.api.md` specs in the PR body. **Fix:** `specs.md` holds acceptance specs only; the PR body's only edge specs are `ui-verify author`'s `Out of bounds:` ones, which it publishes itself.
- Probing an `[api:]` row with an ad-hoc call and no spec. **Fix:** write the block into `edge-specs.api.md` first, so the request, the expectation, and the side-effect read are recorded and re-runnable.
- Rewriting an `/aw` spec to make it pass. **Fix:** a spec changes only when the ticket proves it wrong — that is `spec-drift`, reported.
- Calling an edge case passed because nothing crashed. **Fix:** check every `**Expected:**` item, including the message and preserved state.
