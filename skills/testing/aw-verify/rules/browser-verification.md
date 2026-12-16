---
title: Witnesses — each runtime criterion in the browser or as a request, each window read back by telemetry-verify
impact: HIGH
tags:
  - ui-verify
  - aw-tester
  - playwright
  - telemetry-verify
---

# Witnesses

Phase 3 checks every runtime criterion against the environment's `url` with evidence, and has `telemetry-verify` read back every window.
`ui-verify`'s [`aw-tester`](../../ui-verify/agents/aw-tester.agent.md) worker runs the `ui` criteria and takes the screenshots, recordings, and layout sample; `telemetry-verify` owns the telemetry read; this rule decides what to feed them and when.

## Step 1 — Write the criteria and target files

The sealed criteria are the only list of checks: never write a spec file, and never a spec block in the PR body.

1. `.agent/{branch}/verify/ui.md`: every `ui` row of the sealed region, verbatim; under a row, add one indented `hints:` line when you know a locator or a navigation quirk from the code ([`criterion-run.md` § 1](../../ui-verify/rules/criterion-run.md#1-input)).
2. `.agent/{branch}/verify/target.<env>.yml` (`target.<env>.<role>.yml` under `--as`): `name: <env>`, `base_url` (the stack's `url` on `local`, the URL [`preview-url-resolution.md`](../../ui-verify/rules/preview-url-resolution.md) resolved on `preview`, no trailing slash), then `environments.<env>.auth` with `identities` dropped and `.fixtures` verbatim, and `verify/ui/verify.yml`'s `constraints`, `layout`, and `adversarial.allowed_origins`.

```text
✗ .agent/feat-x/specs.md with "## Spec 1: AC-4 …", Steps, and Expected restating the row
✓ .agent/feat-x/verify/ui.md holding the AC-4 row verbatim and one hints: line
```

## Step 2 — Run the browser worker

Record `window_start` (UTC ISO-8601) before dispatch and `window_end` at the end of grading, before any walkthrough traffic, in `probes.jsonl`; under the `command` stack driver, also each process log's byte size at those boundaries as `log_offsets` ([`stack/command.md § Logs`](./stack/command.md#logs-for-the-logs-telemetry-backend)).
Pass the log paths to the worker when it must return the closing offsets.

```text
Agent(subagent_type="aw-tester", prompt="""Criteria file: .agent/<branch>/verify/ui.md
Target file: .agent/<branch>/verify/target.<env>.yml
Driver: <--driver, else ui witness driver, else auto>
Feature goal: <the brief's Done when line, for the walkthrough only>
Log paths: <command driver process logs, if applicable>
Recording: <off under --no-recording or ui witness recording: false, else on>""")
```

- On a Dash0 Agent0 host, dispatch a `general` sub-agent with the same lines, after `ui-verify`'s on-demand browser install ([`ui-verify` agent0-runtime.md](../../ui-verify/rules/agent0-runtime.md)).
- No sub-agent dispatch at all → follow `aw-tester.agent.md` in this context; the verdict is the same block.
- Login fails → run `/aw-verify setup` once and retry; never hand-roll a login. `.agents/aw/notes.md` names any repo-specific login step.

Then, from its verdict:

1. Write one `probes.jsonl` line per criterion: `{"id": "AC-4", "result": "pass", "window_start": …, "window_end": …, "screenshots": [".agent/feat-x/verify/shots/AC-4.png"]}`.
   Copy the worker's optional `walkthrough` object once onto the first row it names, for example `{"file":".agent/feat-x/verify/recordings/walkthrough.mp4","ac":"AC-4,AC-5","caption":"Create and rename a view"}`.
   Carry any missing or partial walkthrough reason into the report notes; never use demo actions to grade a row.
2. Grade the layout sample: `node "$UI_VERIFY_DIR/scripts/grade-layout.mjs" .agent/<branch>/verify/layout.jsonl`; a finding fails its criterion ([`layout-check.md`](../../ui-verify/rules/layout-check.md)).
3. When `is-motion-diff.mjs` reports motion files, run the motion profile on the passing criteria's routes ([`motion-profile.md`](../../ui-verify/rules/motion-profile.md)); it never changes the verdict.

## Step 3 — Read all windows with `telemetry-verify`, once

After the last batch of Step 2 and Step 4 closes, dispatch the telemetry witness once over every window in `probes.jsonl`:

```text
Agent(subagent_type="general-purpose",
      prompt='Run Skill("telemetry-verify", "--env <env> --windows .agent/<branch>/verify/probes.jsonl --driver <driver> [--host <preview host>] --brief .agent/<branch>/verify/intent.md --out .agent/<branch>/verify/findings.jsonl --no-comment") and return only its TELEMETRY block')
```

- One dispatch per run: a sub-agent's setup costs about as much as its reads, so per-window dispatches multiply cost without adding evidence.
- A fix loop dispatches once more, over the windows it re-probed.
- Store the block in `.agent/{branch}/verify/telemetry.md`; the report takes the `AC-n` journey lines from it.
- `verify/telemetry/verify.yml` `backend: none` or `telemetry-verify` not installed → one line `telemetry: skipped (<reason>)`; never a pass.
- `aw-verify` owns the PR comment, so `telemetry-verify` runs with `--no-comment` ([`pr-comment.md § When to post`](./pr-comment.md#when-to-post)).

## Step 4 — API and worker probes

Every `api:` and `worker:` runtime criterion is probed here, one window each: the request the criterion names, its expected response, and a read that shows its side effect (or its absence).

```bash
start=$(date -u +%FT%TZ)
# AC-12 [api:POST /api/views] a 5 000-character name returns 400 and writes nothing
curl -sS -o /tmp/verify-ec12.json -w '%{http_code} %{time_total}\n' -X POST "$API_URL/api/views" \
  -H 'content-type: application/json' -d '{"name":"'"$(printf 'x%.0s' {1..5000})"'"}'
# expect: 400 with a field error (a 5xx is a `crash` finding); side effect: the views listing count is unchanged
end=$(date -u +%FT%TZ)
```

- Append one `probes.jsonl` line per criterion, joined by its `AC-n`, with `result` `pass` only when the response and the side-effect read both held.
- A failed side-effect read is its own observation: a rejected request that still wrote is `ungraceful`, a duplicate effect from a repeated delivery is `functional`.
- Auth comes from `.agents/aw/notes.md` or the repo's README; never paste a token into a file under `.agent/`.
- For a `worker:` block, enqueue the message or trigger the job, then check its outcome in the data it writes — read-only queries, or roll back what you insert.
- A criterion needs a backend that only the deployed environment has (a queue, a seeded tenant) and it is missing → `skipped (unreachable: <what>)`, never `pass`.

## Step 5 — Record findings

Append to `findings.jsonl` per [`findings.md`](./findings.md):

| Observation | Kind |
| --- | --- |
| A failed outcome (`O<n> not observed`) | `functional`, or `ungraceful` when the criterion is a profile edge item (repeat, interrupt, retry, invalid input, idempotency), or `crash` for a crash or 5xx |
| A failed side-effect read | `ungraceful` for a rejected request that still wrote, `functional` for a duplicate effect |
| An uncaught console error or failed request during a passing criterion | `crash` or `telemetry-error` |
| A layout finding (overlap, clipped text, overflow) | `layout`, `severity: high` as already graded by `grade-layout.mjs` — never re-judge its severity down; keep its viewport screenshot as evidence |
| A `TELEMETRY` finding | Already written by `telemetry-verify` as `T-<n>`; do not duplicate it |
| A confusing but working flow | `ux`, after `Skill("ux", "<component path> — <what felt wrong>")` confirms it |

## Common mistakes

- Probing an `api:` criterion with an ad-hoc call and no side-effect read. **Fix:** every probe checks the response and what it wrote.
- Rewriting a criterion to make it pass. **Fix:** a sealed criterion is proven as written; a wrong one is a `criterion-quality` finding, reported.
- Calling an edge criterion passed because nothing crashed. **Fix:** check every outcome it names, including the message and preserved state.
