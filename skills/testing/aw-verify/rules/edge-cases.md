---
title: Edge cases — one surface-tagged matrix for the brief, aw-verify, and ui-verify
impact: HIGH
tags:
  - edge-cases
  - intent
  - api
  - worker
  - telemetry
---

# Edge cases

One matrix of `EC-n` rows describes how a change could break, on every surface it touches: UI, API, worker, and telemetry.
Three skills write rows into it and one runs them:

| Skill | When | Writes |
| --- | --- | --- |
| `aw-create-plan` | Plan time, in the brief's `## Edge Cases` | The rows the request, ticket, or File Changes give a concrete trigger for; checkable ones also as `EC-n` checks in `checks.yaml` |
| `aw-verify` Intent | Phase 1, in `verify/intent.md` | The brief's rows verbatim, then the gaps ([`intent.md` § Step 5](./intent.md#step-5--build-the-edge-case-matrix)) |
| `ui-verify author` | The out-of-bounds brainstorm | `[ui:]` rows for the pending-state moves it selects |
| `aw-verify` Witnesses | Phase 3 | Probes every row: `[ui:]` through `ui-verify`, `[api:]` and `[worker:]` from `edge-specs.api.md`, `[telemetry:]` through `telemetry-verify` ([`browser-verification.md`](./browser-verification.md)) |

**Why one matrix:** a row found at plan time gets built and tested once; the same row found in Phase 3 costs a fix-loop round.

## Contents

- [Row format](#row-format)
- [Classes](#classes)
- [Graceful](#graceful)
- [Choosing rows](#choosing-rows)
- [API and worker specs](#api-and-worker-specs)
- [Not covered by the matrix yet](#not-covered-by-the-matrix-yet)
- [Edge rows stay local](#edge-rows-stay-local)

## Row format

Every row has the shape `EC-n [kind:target] <Class> — <probe> → <expected graceful outcome>`, plus the criterion it stresses.
`kind:target` uses the acceptance criteria's tags: `[ui:/settings/:id]`, `[api:PUT /api/views/:id]`, `[worker:export-runner]`, `[telemetry:checkout.submit]`.

```markdown
<!-- ✗ Wrong — no surface, no oracle: Phase 3 cannot tell a pass from a fail -->
- Handle duplicate requests.

<!-- ✓ Right — a surface, a probe, and an outcome anyone can observe -->
- EC-3 (applies to: AC-2) [api:POST /api/exports] Idempotency — send the same request twice with one Idempotency-Key → one export row, the second call returns the first call's id
```

A `[telemetry:]` row also names the row whose window shows its signal: `EC-6 (pairs with: EC-2) [telemetry:export.create] Error path — … → span status ERROR, http.response.status_code 403`. A Privacy row reads every probe's window, success paths included, so it pairs with `all`.

In `intent.md` the rows sit in the matrix table (`| ID | Class | Probe | Applies to | Expected graceful outcome |`), with the tag at the start of the Probe cell.
IDs are never renumbered: the brief, `checks.yaml`, `edge-specs.md`, `probes.jsonl`, and the report join on them.

## Classes

For every input, state, and dependency the change touches, pick the rows that apply; mark the rest `n/a` with a one-line reason.

| Surface | Class | Probes |
| --- | --- | --- |
| any | Empty | No data, empty list, empty string, whitespace only, zero results for the time range |
| any | Size | One item, exactly the page limit, limit + 1, 10× typical, a 5 000-character string |
| any | Content | Unicode / emoji / RTL, `<script>` and HTML, SQL and query-language metacharacters, leading/trailing spaces, duplicate names |
| any | Numbers & time | 0, negative, max int, decimal where int expected, a future time range, a range spanning a DST change |
| ui | State | Reload mid-flow, back/forward, deep link to a deleted or foreign entity, two tabs editing one entity, stale cache after an edit |
| ui | Concurrency | Double submit, rapid toggle, navigating away during a request; for anything a page does on its first render, N parallel requests on a fresh session minted out of band (a browser login already renders the landing page, often twice) |
| any | Failure | Backend 500, 403, timeout, offline (block the route), malformed response; one row per guardrail in the brief, breaking the dependency it names |
| any | Permissions | Read-only member, feature flag off, another tenant's entity ID |
| ui | Viewport & input | 375 px width, keyboard-only path, 200 % zoom |
| api | Concurrency | Two writers update one entity at once (two requests in parallel, each from the same starting version) → one wins, the other gets a 409 or a merge, and neither change is lost silently; two creates racing on one unique key → one row |
| api | Idempotency | The same write twice (with the idempotency key when the API takes one), a retried request after a client timeout |
| api | Contract & shape | Unknown field, missing required field, wrong type, an old client's request shape, the response shape existing consumers read |
| api | Pagination | Exactly the limit, limit + 1, the last page, a cursor from before a delete, an invalid or foreign cursor |
| api | Cross-tenant | Another tenant's entity ID under the caller's token, by every identifier form the API accepts (name, numeric ID, global ID) |
| api | Bad input | Malformed body, out-of-range value, oversized payload → a 4xx with a field error, never a 5xx |
| api | Rejected write | A request the API refuses (validation, permission, conflict) leaves no row, no event, no job enqueued, no cache change |
| worker | Duplicate delivery | The same message or job delivered twice → one effect |
| worker | Partial failure | The job fails after its first write, then retries → no duplicate and no half-written state |
| worker | Poison message | A message that can never succeed → bounded retries, then dead-lettered or skipped with an error log; the queue keeps moving |
| worker | Ordering | Two messages for one entity out of order → the final state is the newer one |
| worker | Timeout | The job is killed mid-run → the next run resumes or restarts cleanly; no lock or lease left held |
| any | Compatibility | A migration applied, rolled back, and applied again, each step exiting 0 with the old read path still answering; with the flag off, every acceptance spec's `(base: …)` clause holds (this extends the Permissions flag-off row — one row, not two; an old client's request shape stays in Contract & shape) |
| telemetry | Error path | Each failure row above records its error: span status ERROR with the error attribute, a 4xx/5xx `http.response.status_code`, an error log tied to the trace |
| telemetry | Orphan span | A rejected or aborted request leaves no unended span and no child span without its parent |
| telemetry | Privacy | The probe's window holds no token, credential, email address, or customer-entered text in span attributes, log bodies, or web events; identifiers are the internal IDs the repo's rules name |

A `[telemetry:]` row is never probed on its own: its `(pairs with: EC-n)` names the row it rides on (`all` for Privacy), and `telemetry-verify` reads it from that window.

## Graceful

A row's expected outcome is graceful when:

| Surface | Graceful means |
| --- | --- |
| ui | No uncaught console error, no blank screen or error boundary, a message a user can act on, no data loss, recovery without a reload |
| api | A 4xx (not a 5xx) for bad input, a body naming the field or reason, and no side effect from a rejected request |
| worker | Exactly one effect per logical message, bounded retries, a failure that is logged and does not block the queue |
| telemetry | The failure is visible in the trace as an error, every span the request opened is ended, and nothing the Privacy row names is recorded |
| any (Compatibility rows) | The migration round trip exits 0 at every step and the old read path still answers; the flag-off path shows each spec's `(base: …)` behaviour |

## Choosing rows

| Writer | Takes a row when | Cap |
| --- | --- | --- |
| `aw-create-plan` | The request, the ticket, `brief.md`, or a guardrail names the case, or a File Changes path is an endpoint, handler, or job the class applies to (a write endpoint → Idempotency, Concurrency, Rejected write; a queue consumer → Duplicate delivery, Poison message; a migration, a schema or wire-shape change, or a feature flag → Compatibility; a new span, log, or event attribute → Privacy) | at most 6 rows; the rest are Phase 3's |
| `aw-verify` Intent | Every class the touched inputs, states, and dependencies make reachable | none; every class is a row or `n/a` |
| `ui-verify author` | The out-of-bounds judge selected it | its own severity cap |

A row with no concrete trigger is not written at plan time: a guessed edge case in the brief becomes work nobody asked for.

```text
✗ EC-4 [worker:mailer] Ordering — two emails out of order → newest wins     # the mailer sends one email per event; nothing to order
✓ EC-4 [worker:export-runner] Duplicate delivery — the same export.requested twice → one file in the bucket
```

## API and worker specs

`[api:]` and `[worker:]` rows are written into `.agent/{branch}/verify/edge-specs.api.md`, one block each.
They sit beside `edge-specs.md`, never in it: `ui-verify run` reads that file and skips a spec with no `**Start:**` route as malformed.

```markdown
## Spec 7: EC-3 — The same export request twice makes one export
**Surface:** api:POST /api/exports
**Preconditions:**
- A workspace with one bucket on its allowlist
**Request:**
1. `POST /api/exports` with body `{"bucket":"b1"}` and header `Idempotency-Key: ec3-1`
2. [must-follow] Repeat request 1 unchanged.
**Expect:**
- Both calls return 2xx with the same `id`.
**No side effect:**
- `SELECT count(*) FROM exports WHERE idempotency_key = 'ec3-1'` returns 1.
```

| Field | Holds |
| --- | --- |
| `**Surface:**` | The row's `kind:target`, unchanged |
| `**Preconditions:**` | Seed data, flags, and the identity the call is made as |
| `**Request:**` | The calls in order: method, path, body, the headers that matter; for a worker, the message to enqueue or the job to trigger. `[must-follow]` marks the step that makes it an edge case |
| `**Expect:**` | Status and body for an API call; the observable result for a worker (the row written, the message dead-lettered, the log line) |
| `**No side effect:**` | A read-only query, listing, or log search that proves what must not have happened; required on Bad input, Rejected write, Idempotency, Duplicate delivery, and Partial failure rows |

`aw-verify` runs these in Phase 3 Step 4 and records each in `probes.jsonl` like a browser spec.
Auth comes from `.agents/aw/notes.md` or the repo's README, never from a token pasted into a file under `.agent/`; anything a probe inserts is rolled back or deleted in its last step.

## Not covered by the matrix yet

Three kinds of check are deliberately not classes yet; route them as the table says, and add the class when its trigger fires.

| Kind | Today | Add a class when |
| --- | --- | --- |
| Performance budget (query count per request, p95, bundle size, render count) | An `api:` or `telemetry:` acceptance criterion, per `intent.md`'s Coverage table; never an `EC-n` row, because a row only passes or fails | a criterion needs a measured base-vs-branch number |
| The mixed-version window of a rolling deploy (old code reading data the new code wrote) | Nothing: probes run only against the branch's stack | a deploy incident is traced to old pods reading new data |
| A guardrail's "Keep unchanged" interface | The guardrail's `Failure` row breaks its dependency; nothing runs the interface on base and branch | a regression is traced to an interface a guardrail named but nothing probed |

## Edge rows stay local

Edge rows never go into the PR's `intent` region and never become `AC-n` lines: the region publishes what the change must do, the rows are how it was tried.
They reach the PR only through the report's trace table (`aw-verify`'s [`report.md`](./report.md), `{{TRACE_ROWS}}`).
One exception: `ui-verify author`'s `Out of bounds:` specs live in the PR body's ui-verify block, with their `EC-n` in the title, because `ui-verify run` checks them on the preview; they are still never `intent` rows.
`verify-comment.mjs --from-plan` reads only the brief's Acceptance Criteria and Guardrails, so an `## Edge Cases` section in `plan.md` publishes nothing.

```text
✗ - [ ] AC-8 (covers: R2) [api:POST /api/exports] — a duplicate request makes one export    # an edge case promoted to stay visible
✓ - EC-3 (applies to: AC-2) [api:POST /api/exports] Idempotency — … → one export row         # local; the trace table shows its result
```
