---
title: Witnesses — each runtime criterion in the browser or as a request, each window read back by telemetry-verify
impact: HIGH
tags:
  - ui-verify
  - intent-spec
  - playwright
  - telemetry-verify
---

# Witnesses

Phase 3 checks every runtime criterion against the environment's `url` with evidence, and has `telemetry-verify` read back every window.
`ui-verify` owns the spec format, the runners, screenshots, recordings, and the layout check; `telemetry-verify` owns the telemetry read; this rule decides what to feed them and when.

## Step 1 — Keep the specs local

`.agent/{branch}/specs.md` is derived from the sealed `ui` rows, so the sealed `intent:v1` region already publishes what the browser checks; never author a `ui-verify` block into the PR body beside it.
Only a PR with no sealed region (someone else's, `INTENT: derived`) gets `Skill("ui-verify", "author <pr-url>")`, and only when the push policy allows writing to it.

```text
✗ intent:v1 + a ui-verify:v2 block rewritten from the diff + the report: three lists of the same checks
✓ intent:v1 (what must hold) + the report (what held, with media); specs.md stays in .agent/
```

## Step 2 — Run the browser witness

Record `window_start` (UTC ISO-8601) before and `window_end` after each invocation, in `.agent/{branch}/verify/probes.jsonl`.
Under the `command` stack driver, also record each process log's byte size before and after as `log_offsets` ([`stack/command.md § Logs`](./stack/command.md#logs-for-the-logs-telemetry-backend)); `telemetry-verify`'s `logs` backend reads that byte range.

```text
Skill("ui-verify", "run .agent/<branch>/specs.md --env <env> [--as <role>] --url <url> --no-telemetry --no-comment")
```

- Always pass `--url`: on `local` it is the stack's `url`, so `ui-verify` never falls through to the deployed preview; on `preview` it is the URL Phase 2 resolved.
- `--as <role>` is forwarded unchanged when the run has it; without it `ui-verify` signs in as the default identity.
- `--env` picks the login and fixtures from `.agents/aw/environments.yml` via `.agent/{branch}/aw-target.<env>.yml` (`aw-target.<env>.<role>.yml` under `--as`).
- Login fails → run `/aw-verify setup` once and retry; never hand-roll a login. `.agents/aw/notes.md` names any repo-specific login step.
- Wait for a page-specific element, never `networkidle`: RUM beacons and background refetches keep the network busy. An `ERR_ABORTED` on a superseded request is not a defect.

One `probes.jsonl` line per spec, joined to its criterion by the `AC-n` in the spec title:

```json
{"id": "AC-9", "title": "Save while the API fails", "result": "fail", "window_start": "2026-10-07T09:12:03Z", "window_end": "2026-10-07T09:12:41Z", "screenshots": [".agent/feat-x/.ui-verify/captures/ac-9.png"], "recordings": [".agent/feat-x/.aw-tester/recordings/spec-3.mp4"]}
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

**`ui-verify` or the browser MCP unavailable** (not installed, or it answers 403): load the `playwright-cli` skill, or run the repo's own Playwright from the package that depends on it (the root may resolve another version), and execute the same spec files step by step, capturing one screenshot per `**Expected:**` item into `.agent/{branch}/verify/captures/`, cropped to the element that item names (its box plus 24 px each side), or the viewport when the item is about the whole page.

```js
// ✗ a 1400 px window, unreadable at half width in the PR
await page.screenshot({ path });
// ✓ the tooltip the criterion is about
const b = await page.getByRole("tooltip").boundingBox();
await page.screenshot({ path, clip: { x: b.x - 24, y: b.y - 24, width: b.width + 48, height: b.height + 48 } });
```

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
| A failed `**Expected:**` item | `functional`, or `ungraceful` when the criterion is a profile edge item (repeat, interrupt, retry, invalid input, idempotency), or `crash` for a crash or 5xx |
| A failed side-effect read | `ungraceful` for a rejected request that still wrote, `functional` for a duplicate effect |
| An uncaught console error or failed request during a passing spec | `crash` or `telemetry-error` |
| A `ui-verify` layout finding (overlap, clipped text, overflow) | `layout`, `severity: high` as already graded by `grade-layout.mjs` — never re-judge its severity down; keep its viewport screenshot as evidence |
| A `TELEMETRY` finding | Already written by `telemetry-verify` as `T-<n>`; do not duplicate it |
| A confusing but working flow | `ux`, after `Skill("ux", "<component path> — <what felt wrong>")` confirms it |

## Common mistakes

- Probing an `api:` criterion with an ad-hoc call and no side-effect read. **Fix:** every probe checks the response and what it wrote.
- Rewriting a spec to make it pass. **Fix:** a spec changes only when the criterion proves it wrong; that is `spec-drift`, reported.
- Calling an edge criterion passed because nothing crashed. **Fix:** check every outcome it names, including the message and preserved state.
