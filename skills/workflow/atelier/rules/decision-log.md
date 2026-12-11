---
title: Decision log — one LoreKit bus event per stage decision, plus revert and hotfix outcomes
impact: MEDIUM
tags: [atelier, lorekit, bus, outcomes]
---

# Decision log

Load this file after a stage decision is recorded, and at the start of a run for the outcome sweep.
Every decision and every detected outcome becomes one LoreKit `bus` memory; nothing in atelier reads it to decide a stage.
**Why:** [`../references/design.md` § Ground truth](../references/design.md#ground-truth).

## Decision event

Write it right after the state comment is updated:

```text
memory.write {
  scope: "branch::{owner}/{repo}::{head-branch}",
  key: "atelier-decisions::pr-{n}-{stage}-{decision}-{sha7}",
  kind: "bus", host: "atelier", tags: ["loop::atelier-decisions"], ttl_days: 90,
  value: "<one line: stage, decision, reason>",
  attributes: { event: "decision", repo: "{owner}/{repo}", pr: {n}, stage: "build|ready|merge|deliver",
                decision: "proceed|refuse|hold|failed|ask", reason: "<r>", user_visible: <bool>,
                has_flag_contract: <bool>, model: "<your model id>", head_sha: "<sha>" }
}
```

1. `user_visible` and `has_flag_contract` come from the last `merge-gate.mjs` JSON on this head.
   No gate ran on this head → run it once with `--pr <pr-url> --contract-only` to fill them.
   A JSON `warning` (no flag provider) → `has_flag_contract: true`, and the `reason` ends with the warning.
2. A Merge `proceed` also carries `merge_sha`, the squash commit.
3. A Build `proceed` or `hold` also carries `preflight` (the `PREFLIGHT:` line), and `accepted_skip` / `accepted_gaps` (comma lists) only when the user passed `--accept-skip` / `--accept-gaps`.
4. A Build that failed before a PR exists uses the worktree's branch for the scope, `pr: 0`, and `failed-{ISO timestamp}` in place of `{decision}-{sha7}`.
5. A `skipped` Build writes no event.
6. Always set `kind` and `host`: LoreKit infers them only from `loop::<x>-lessons` tags.

```text
✗ key: "atelier-decisions::pr-41-merge"                  # a later proceed overwrites the refusal
✓ key: "atelier-decisions::pr-41-merge-refuse-9f3c2a1"
✗ scope: "repo::acme/web"                                # per-PR rows crowd out the repo's lessons
✓ scope: "branch::acme/web::feat/new-header"
```

## Outcomes

At the start of every run, before any stage:

1. List merged atelier PRs: `memory.list { kind: "bus", host: "atelier", tags: ["loop::atelier-decisions"], limit: 100 }`, passing each `nextCursor` back as `cursor` until it is null.
   Keep `event: decision`, `stage: merge`, `decision: proceed` rows of this repo that carry `merge_sha`.
2. Read each PR's stored outcome: `memory.read { refs: ["{scope}::atelier-decisions::pr-{n}-outcome"] }`, keeping `outcome` and `version`.
   Drop only PRs stored `reverted`; `clean` and `hotfixed` can still become `reverted`.
3. Classify the rest in one call, on a fetched base, passing each stored outcome (`null` when none) as `stored`:

   ```bash
   git fetch -q origin
   node "$A/outcomes.mjs" --merged '[{"pr":41,"sha":"<merge_sha>","stored":"clean"}]' --base origin/<default-branch>
   ```

4. For each result with `final: true` whose `outcome` differs from the stored one, write it with `expected_version` = the stored `version` (`0` when none):

   ```text
   memory.write { scope: <the PR's scope>, key: "atelier-decisions::pr-{n}-outcome", expected_version: <stored version | 0>,
                  kind: "bus", host: "atelier", tags: ["loop::atelier-decisions"], ttl_days: 90,
                  value: "<outcome + evidence commits as JSON>",
                  attributes: { event: "outcome", repo: "{owner}/{repo}", pr: {n}, outcome: "clean|reverted|hotfixed",
                                merge_sha: "<sha>", evidence_shas: "<comma list>" } }
   ```

5. A result with `final: false`, or equal to the stored outcome, writes nothing; a later run classifies it again.
   Name each `unknown` once under `Degraded:` with its `error`.
   `outcomes.mjs` exit 2 → one `Degraded: outcome sweep failed — <stderr>` line, and the stages still run.

```text
✗ write "clean" the day after the merge        # a hotfix on day 5 can no longer be recorded
✓ write only final results; clean is final after --days (default 14)
✗ read one page of 100 rows                    # older merges drop out unclassified
✓ follow nextCursor until it is null
```

## When LoreKit is absent

No `memory.*` tool, or a call that errors or times out → print `Degraded: lorekit unreachable — decision log and outcomes skipped` once, skip this file, and run the stages unchanged.
