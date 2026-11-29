# The hypothesis bus

One LoreKit record per hypothesis.
It is a bus (evidence other runs read), not a lesson, so SessionStart never injects it as advice.

## Record

| Field | Value |
| --- | --- |
| scope | `repo::{owner}/{repo}`, lower-cased |
| key | `improve-hypotheses::<id>`; one key per hypothesis, never one per run |
| tags | `loop::improve-hypotheses` (the machine tag; never a `*-lessons` tag), `skill::improve` (one label for every hypothesis in every repo), and `status::<state>` (rewritten on every transition) |
| `kind` / `host` | `bus` / `improve`, set explicitly (LoreKit infers them only from `loop::<x>-lessons`) |
| `ttl_days` | 90, refreshed on every write |
| `content_type` | `application/json` |
| attributes | `state`, `risk_class`, `composite`, `pr`, so a listing filters without reading values |

```json
{"v":1,"id":"api-orders-p95-1","state":"validated","attempt":1,"parent":null,"risk_class":"api",
 "hypothesis":"cache the tenant lookup in GET /orders; ~40 % of its p95 is that query",
 "metric":{"service":"api-gateway","route":"GET /orders","stat":"p95_ms","direction":"down","query":"<the exact SQL>"},
 "baseline":{"value":612,"n":940,"stddev":48,"buckets":24,"from":"2026-11-27T00:00:00Z","to":"2026-11-28T00:00:00Z"},
 "target":{"min_effect_pct":10},
 "scores":{"evidence":4,"impact":3,"confidence":4,"risk":4,"reversibility":5,"composite":27},
 "pr":null,"merge_sha":null,"deployed_at":null,"verdict":null,
 "history":[{"at":"2026-11-28T09:00:00Z","state":"proposed","reason":"discover"}]}
```

Never put the record in markdown, a front-matter block, or a `<!-- meta: -->` block: it is JSON.

## See them all

```bash
npx @lorekit/cli list --tags skill::improve --json                      # every hypothesis in the scopes this directory resolves
npx @lorekit/cli list --tags skill::improve,status::deployed --tags-mode all --json   # only the deployed ones
```

`bus.mjs --list --repo <slug>` reads one repo; the `skill::improve` label is the cross-repo view, in the CLI and in the LoreKit Explorer.

## States

```text
proposed → validated → approved → shipping → deployed → confirmed → closed
   ↓          ↓                       ↓          ↓  ↘ neutral   → retried | escalated
 rejected  rejected                escalated     ↓  ↘ regressed → retried | escalated
                                                 ↘ escalated
```

`INSUFFICIENT_DATA` is a verdict, not a state: the record stays `deployed` and `verify` re-judges it next run, until `max_wait_days` passes, then `deployed → escalated`.
`rejected`, `retried`, `escalated`, and `closed` are terminal.

| From | To | Who |
| --- | --- | --- |
| `proposed` | `validated` or `rejected` | `validate` |
| `validated` | `approved` or `rejected` | a human |
| `approved` | `shipping` | `ship` |
| `shipping` | `deployed` | `verify`, once `deploy_live_at` is known; or `escalated` when the PR closed unmerged |
| `deployed` | `confirmed`, `neutral`, `regressed` | `verify`, from `judge.mjs` |
| `confirmed` | `closed` | `verify`, in the same run |
| `neutral`, `regressed` | `retried` (attempt 1 only) or `escalated` | `verify` |

## Write

Every change is `bus.mjs --apply`, which reads the record, validates the transition, and writes with `expected_version`.
On a version conflict it re-reads and re-checks against what the other writer stored, so two concurrent `verify` runs cannot both judge one record.
A second conflict, or a store the CLI cannot reach (a network failure, or credentials it cannot find), is one `Degraded:` line and exit 0; an illegal transition exits 1.

```text
✗ node bus.mjs --apply ... --to shipping          # on a `validated` record: skips the human gate, exit 1
✓ node bus.mjs --apply ... --to approved --reason "reviewed 94 s, risk api"
```

## Bound the count

`discover` writes at most `max_open` minus the number of records in an open state (`proposed`, `validated`, `approved`, `shipping`, `deployed`, `neutral`, `regressed`).
It dedupes by fingerprint `<service>:<route>:<stat>:<direction>` against every record not yet `closed` or `rejected`.
A per-run record, or a per-PR record in `repo::` scope, pushes lessons out of the SessionStart injection.

## Retry and escalate

- `bus.mjs --revise --id <parent> --new-id <child> --patch '{"hypothesis":"<a different mechanism>"}'` writes the attempt-2 child as a fresh `proposed` record pointing at its parent, and the parent moves to `retried`.
  A parent at `attempt: 2` is refused: escalate instead.
- Escalate by running `Skill("ticket", "create …")` with the hypothesis, the baseline, the verdict, and the PR, then `--to escalated` with the ticket id as the reason.
  When `tracker.yml` has `require: ask` under `--unattended`, ticket skips; put the hypothesis under `Needs you:` instead.

## What goes in lessons instead

A pattern that held across hypotheses ("caching a tenant lookup never moved p95 on this service") is a lesson in `loop::improve-lessons`, key `improve-lessons::<slug>`, written under the bucket taxonomy in `agents/shared/rules/memory-buckets.md`.
A single hypothesis's numbers are never a lesson.
