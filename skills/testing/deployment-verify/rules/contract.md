---
title: Contract — what "broken" means for this change, written before the deploy
impact: HIGH
tags: [deployment-verify, contract, pr-body, thresholds]
---

# Contract

Every run judges one change against its contract.
The contract lives in the PR body, so it survives the merge and the worktree cleanup.
Write it before the PR merges; never write or edit it after the rollout starts.
**Why:** a threshold chosen after seeing the numbers is chosen to pass them.

## Visible, collapsed

The block is readable by a reviewer and closed by default: the markers are the only hidden part, and the JSON sits in a `<details><summary>` that says what it is.
The controller also reads an older bare fence.

```text
✗ a contract only a script can find: the JSON inside an HTML comment
✓ <!-- deployment-verify:v1 --> <details><summary>🚦 Deployment contract — …</summary> ```json … ``` > ℹ️ **How to read this.** … </details> <!-- /deployment-verify:v1 -->
```

## Draft from the criteria

`/aw-verify` leaves the PR's acceptance criteria as the `intent` region of its verify report (visible, collapsed).
A PR with no contract yet and not merged: `node ${CLAUDE_SKILL_DIR}/scripts/tick.mjs --draft-contract --pr <n>` prints a contract built from its `api:` criteria (`root_spans`), with `service` left as `<service.name>`.
Review it, fill the placeholders, add `flag` and `cohort` when a flag exists, and write it into the PR body before the merge; the script never writes it, and refuses a merged PR.

Before the criteria are on the PR, draft from the sealed intent file: `--draft-contract --from-intent .agent/<branch>/intent.md` (add `--pr <n>` to prefer the PR's criteria and keep the merged-PR refusal).
It reads the region's `[api:…]` criteria, and prefills `flag.key` only when the file's `## Requirements` and `## Guardrails` and its criteria name exactly one flag as a backticked key in one of three shapes: `` `checkoutV2` feature flag `` (or `` feature flag `checkoutV2` ``), `` behind the `checkoutV2` flag ``, or `` flag key `checkoutV2` ``.
An acceptance criterion also names a flag as `` `flag.key` is `checkoutV2` ``, `` the `checkoutV2` flag on `` (or `off`), `` when flag `checkoutV2` `` (or after `with`, `if`, `while`, `unless`, `the`, `a`; never the verb `` shall flag `x` ``), or `` read `checkoutV2` `` on a line that says "flag".
A bare `` the `archived` flag `` is a record field and never counts, nor does a key with a dot, slash, or space; in `## Guardrails`, which name flags the change must not touch, only the "behind" shape counts, and never on a line that keeps, leaves, or forbids something.

```text
✗ - Leave the code behind the `legacyCart` flag untouched.          (Guardrails → prefills legacyCart)
✓ - Ship only behind the `newCart` flag.                              (Guardrails → newCart)
✓ - AC-6 [api:POST /x] the contract's `flag.key` is `enableAutomationProposeFlow`. — proof: api   (criterion → enableAutomationProposeFlow)
```

Zero or several such keys → no `flag`, and stderr says which; a prefilled flag still needs `flag.provider` and `cohort` filled.

```text
✗ tick.mjs --draft-contract on a merged PR, then pasting its output (thresholds chosen after the numbers)
✓ tick.mjs --draft-contract --pr 214   # before the merge → edit → add to the PR body
✓ tick.mjs --draft-contract --from-intent .agent/feat-x/intent.md   # before the criteria are published
```

## Every value is real, or the stage blocks

`root_spans`, `service`, and `cohort.attribute` name things the repo's own telemetry or code actually has: a real route an `api:` criterion targets, the repo's real `service.name`, the exact span attribute the flag provider sets.
None of the three is ever a plausible-sounding guess written to satisfy the gate — not "the one route that seems closest," not a span name invented because the change looked purely client-side, not a cohort attribute copied from another PR's contract.
`tick.mjs --draft-contract` leaves every field it cannot derive as a bracketed placeholder (`<service.name>`, `<METHOD /route>`, `<span attribute>`); `validateContract` refuses a contract that still carries one, so the mechanical floor is: fill every placeholder from one of these sources, or stop.

| What you need | Where it comes from |
| --- | --- |
| `root_spans` | The PR's own `api:` acceptance criteria (`tick.mjs --draft-contract` already reads these), or a telemetry query against the repo's real dataset for a server span this change's requests actually hit |
| `service` | `.agents/aw/release.yml`'s `production` environment, or the repo's own `service.name` resource attribute in its telemetry |
| `cohort.attribute` | The flag provider's own documented span attribute (`config.md` § Flag providers), never guessed |

No `api:` criteria exist yet (a purely client-side change, or Build ran before `/aw-verify`) and no telemetry session can answer the question → that is not permission to invent a value.
Run `/aw-verify` first so real criteria (and a real target) exist, or record the stage `hold`/`failed` naming the gap (`no root span to watch — run /aw-verify, or ask the repo which server span covers this change`) and stop; never write a filled-looking field you cannot trace back to one of the rows above.

```text
✗ no server span obviously covers a client-only fix → write the page's SSR route as a "plausible proxy signal"
✓ no server span obviously covers it → record hold: "no root span to watch for this change" — a human names one, or the change ships with a human-verified signal instead (atelier rules/flag-policy.md § Human-verified)
```

## Shape

One fenced JSON block between the markers, anywhere in the PR body, inside the `<details>` above; JSON because the controller reads it with no dependencies:

````markdown
<!-- deployment-verify:v1 -->
<details><summary>🚦 Deployment contract — checkoutV2 via posthog, root span GET /api/checkout</summary>

```json
{
  "service": "ui",
  "root_spans": ["GET /api/checkout"],
  "flag": { "key": "checkoutV2", "provider": "posthog" },
  "cohort": { "attribute": "feature_flag.result.variant", "test": "true", "control": "false", "on": "root" },
  "reversibility": "flag",
  "thresholds": { "max_error_rate_delta_pp": 2 }
}
```

> ℹ️ **How to read this.** After the merge, `/deployment-verify` checks this change in production against these fields:
>
> - `service` and `root_spans`: where it looks, the server spans whose error rate and latency it compares.
> - `flag` and `cohort`: it steps the flag 1 → 100 % and compares flag-on traffic with flag-off traffic.
> - `reversibility`: how a bad step is undone; `flag` turns the flag off, `redeploy` rolls the deploy back, `irreversible` only reports.
> - `thresholds`: limits for this change, only ever stricter than the repo's `release.yml`.
>
> Each step ends in PASS, HOLD, or ROLLBACK. The contract is written before the merge and never edited after the rollout starts.

</details>
<!-- /deployment-verify:v1 -->
````

| Field | Meaning |
| --- | --- |
| `service` | Resource `service.name` the change runs in |
| `root_spans` | SERVER span names the flag changes; errors and latency are read here |
| `flag` | The flag the change ships behind; `provider` names a `release.yml` → `flags.providers[].name`. Omit for a change with no flag |
| `cohort` | Required with a `flag` whose provider steps it, ignored without one; none for a `rollout: pr` provider, whose follow-up PR is measured before/after ([`config.md` § Flag providers](./config.md#flag-providers)). The span attribute naming the cohort, its flag-on (`test`) and flag-off (`control`) values, and `on`: `root` or `child` ([`telemetry.md`](./telemetry.md)) |
| `env` | Optional `release.yml` environment for this change; default is `--env`, else `production`. An explicit `--env` flag overrides it. Lets one `--all` run verify a backend and a UI PR that detect on different attributes |
| `reversibility` | `flag`, `redeploy`, or `irreversible` |
| `thresholds` | Optional; may only tighten `release.yml` thresholds |
| `steps` | Optional; overrides `release.yml` → `steps` for this change |
| `model` | Optional; the model that wrote the change (`claude-opus-5-5`). The earned-autonomy signal resets when it changes ([`autonomy.md`](./autonomy.md)) |

## How to read

Put the **How to read this.** explainer above after the JSON fence, inside `<details>`, as a quote that opens with `> ℹ️ **How to read this.**`, so it stands apart from the JSON when a reviewer expands the block.
Never use a `> [!NOTE]` alert: GitHub renders alerts only at the top level of the body, so inside `<details>` it shows the literal `[!NOTE]`.
Keep only the bullets for fields the contract has; a no-flag contract replaces the `flag` and `cohort` bullet with `> - no flag: it compares before and after the deploy.`, and a flag whose provider `release.yml` does not declare says `a human flips it` instead of the stepping clause.
The explainer is the only text allowed between the markers: it sits after the fence and before `</details>`, and holds no ```` ``` ```` fence.

```text
✗ prose before the JSON fence, or between </details> and the end marker   → contract block malformed
✗ a ```json example inside the explainer                                 → contract block malformed
✗ > [!NOTE] inside <details>                                             → renders as a plain quote with a literal [!NOTE]
✓ ```json … ``` then > ℹ️ **How to read this.** … then </details>
```

## Validate before step 1

Take the first row that fails; print its line and stop without touching the flag:

| Check | Stop line |
| --- | --- |
| No region in the PR body | `no contract — add a <!-- deployment-verify:v1 --> block to the PR body` |
| Both markers are there, but prose outside the [explainer](#how-to-read) or a second fence sits between them | `contract block malformed: only one ```json fence may sit between the markers` — move the extra line into the explainer or below the end marker; never add a second block |
| `flag.provider` names no `release.yml` provider | `unknown provider <name>` |
| `cohort.attribute` is `feature_flag.*` read from span **events** only | `cohort attribute must be a span attribute — span events are not queryable` |
| A `thresholds` key loosens `release.yml` (higher `max_*`, lower `min_*`) | `contract loosens <key> — thresholds may only tighten` |
| `reversibility: irreversible` | run in report-only mode: measure and decide, never roll back, say `irreversible — rollback needs a human` |

```text
✗ Wrong — loosens the error budget for this change:   "thresholds": { "max_error_rate_delta_pp": 20 }
✓ Right — a payment path tightens it:                 "thresholds": { "max_error_rate_delta_pp": 1, "min_test_requests": 50 }
```

## No flag

A change with no flag has no cohorts; omit `flag` and `cohort`.
The contract is measured before and after the deploy ([`loop.md`](./loop.md#no-flag--before-and-after)): one step at 100 % with `baseline` as the reference, and a rollback through `release.yml` → `rollback` instead of the flag.
Say so in the report: `no flag — before/after only, attribution weaker`; with probes, `no flag — synthetic probes, judged per route` ([`probes.md`](./probes.md)).

```json
// ✗ Wrong — a no-flag contract that invents a flag to satisfy the cohort check
{ "service": "api", "root_spans": ["GET /x"], "flag": { "key": "none", "provider": "posthog" } }
// ✓ Right
{ "service": "api", "root_spans": ["GET /x"], "reversibility": "redeploy" }
```
