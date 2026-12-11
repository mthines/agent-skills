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

Run once at the start of a run, before any stage, and only when the repo's sweep stamp is stale.
The stamp is one `bus` record per repo; its `updated_at` is the time of the last sweep that finished.

1. Read the stamp, then ask the script:

   ```text
   memory.read { refs: ["repo::{owner}/{repo}::atelier-decisions::sweep"] }      # missing → stamp none, version 0
   ```

   ```bash
   node "$A/outcomes.mjs" --stale --stamp "<updated_at | none>"                  # --hours 24 by default
   ```

   `SWEEP: skip — swept <n>h ago` → stop here; run no other step of this section.
   `SWEEP: run — <why>` → continue.
2. Fetch the base.
   `git fetch -q origin` fails → `Degraded: outcome sweep skipped — git fetch failed`, write no stamp, and run the stages; classifying on a stale base can record a wrong final `clean`.
3. Collect this repo's merged PRs in one `code_exec` call, from the newest row back to `LOOKBACK_DAYS` (30 days); the snippet pages `memory.list`, keeps this repo's `-merge-proceed-` rows and stored `-outcome` rows, and reads the merge rows' `merge_sha`:

   ```js
   import { memory_list, memory_read } from "lorekit";
   const REPO = "{owner}/{repo}"; // the target repo
   const LOOKBACK_DAYS = 30;
   const cutoff = Date.now() - LOOKBACK_DAYS * 86400000;
   const merges = new Map(); // pr -> { scope, key }
   const stored = new Map(); // pr -> { outcome, version }
   let cursor = null;
   do {
     const r = await memory_list({ kind: "bus", host: "atelier", tags: ["loop::atelier-decisions"], limit: 100, ...(cursor ? { cursor } : {}) });
     for (const e of r.entries) {
       if (!e.scope.startsWith(`branch::${REPO}::`) || Date.parse(e.updated_at) < cutoff) continue;
       const pr = Number(/::pr-(\d+)-/.exec(e.key)?.[1]);
       if (/-merge-proceed-/.test(e.key) && !merges.has(pr)) merges.set(pr, { scope: e.scope, key: e.key });
       if (/-outcome$/.test(e.key)) {
         let outcome = null;
         try { outcome = JSON.parse(e.value).outcome ?? null; } catch {} // an unreadable value counts as no stored outcome
         stored.set(pr, { outcome, version: e.version });
       }
     }
     const oldest = r.entries.at(-1)?.updated_at;
     cursor = r.hasMore && oldest && Date.parse(oldest) >= cutoff ? r.nextCursor : null; // newest first: stop at the first row past the window
   } while (cursor);
   const todo = [...merges].filter(([pr]) => stored.get(pr)?.outcome !== "reverted");
   const merged = [];
   for (let i = 0; i < todo.length; i += 25) {
     const refs = todo.slice(i, i + 25).map(([, m]) => `${m.scope}::${m.key}`);
     for (const e of (await memory_read({ refs })).entries) {
       if (!e.attributes?.merge_sha) continue;
       const s = stored.get(e.attributes.pr);
       merged.push({ pr: e.attributes.pr, sha: e.attributes.merge_sha, stored: s?.outcome ?? null, version: s?.version ?? 0, scope: e.scope });
     }
   }
   text(JSON.stringify(merged)); // pass pr, sha, stored to outcomes.mjs; keep version and scope for step 5
   ```

   The shapes the snippet relies on: `memory_list` returns `{ entries: [{ id, scope, key, value, tags, updated_at, version }], hasMore, nextCursor }` with no `attributes`; `memory_read` returns `{ entries: [{ …, attributes: { pr, merge_sha, … } }], missing }`.
   An outcome of `reverted` is never read again, because it never changes; `clean` and `hotfixed` can still become `reverted`.
   Without `code_exec`, run the same loop with `memory.list` and `memory.read` calls: the same filters, the same 30-day cursor stop, and refs in batches of 25.
4. Classify every row in one call, on the fetched base, passing each stored outcome (`null` when none) as `stored`:

   ```bash
   node "$A/outcomes.mjs" --merged '[{"pr":41,"sha":"<merge_sha>","stored":"clean"}]' --base origin/<default-branch>
   ```

5. For each result with `final: true` whose `outcome` differs from the stored one, write it with `expected_version` = the stored `version` (`0` when none):

   ```text
   memory.write { scope: <the PR's scope>, key: "atelier-decisions::pr-{n}-outcome", expected_version: <stored version | 0>,
                  kind: "bus", host: "atelier", tags: ["loop::atelier-decisions"], ttl_days: 90,
                  value: "{\"outcome\":\"clean|reverted|hotfixed\",\"evidence\":[\"<sha>\"]}",
                  attributes: { event: "outcome", repo: "{owner}/{repo}", pr: {n}, outcome: "clean|reverted|hotfixed",
                                merge_sha: "<sha>", evidence_shas: "<comma list>" } }
   ```

6. A result with `final: false`, or equal to the stored outcome, writes nothing; a later run classifies it again.
   Name each `unknown` once under `Degraded:` with its `error`.
   `outcomes.mjs` exit 2 → one `Degraded: outcome sweep failed — <stderr>` line, write no stamp, and the stages still run.
7. After `outcomes.mjs` exited 0, no result was `unknown`, and every write of step 5 succeeded (including when it wrote no outcomes), write the stamp.
   An `unknown` result, or a failed or conflicting outcome write, is one `Degraded:` line and no stamp, so the next run classifies that PR again:

   ```text
   memory.write { scope: "repo::{owner}/{repo}", key: "atelier-decisions::sweep", expected_version: <stamp version | 0>,
                  kind: "bus", host: "atelier", tags: ["loop::atelier-decisions"], ttl_days: 7,
                  value: "<ISO time>: listed <n>, wrote <m>" }
   ```

   A failed write is one `Degraded:` line; the next run sweeps again.

**Trade-off:** a revert of a PR merged more than 30 days ago is no longer detected by the per-run sweep.
`outcomes.mjs` itself still classifies any `sha` it is given, at any age.

```text
✗ write "clean" the day after the merge        # a hotfix on day 5 can no longer be recorded
✓ write only final results; clean is final after --days (default 14)
✗ page every bus row, every run                # 260 rows, 3 pages, then a read per PR
✓ read the stamp; --stale; page newest first and stop at 30 days
✗ git fetch fails → classify on the old base   # a missing revert records a final clean
✓ git fetch fails → skip the sweep, write no stamp, name it under Degraded:
✗ stamp written after exit 2                   # the next run skips a sweep that never finished
✓ stamp written only after exit 0 and clean writes
```

## When LoreKit is absent

No `memory.*` tool, or a call that errors or times out → print `Degraded: lorekit unreachable — decision log and outcomes skipped` once, skip this file, and run the stages unchanged.
