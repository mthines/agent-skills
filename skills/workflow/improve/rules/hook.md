# The atelier hook, `ship`, and `verify`

## Opt-in

atelier calls `improve` only when `.agents/aw/improve.yml` exists **and** has `atelier_hook: true`.
Otherwise atelier's output is unchanged, and no `improve` line appears.
A failed call is one `Degraded: improve …` line; it never holds or fails a stage.

## Ship

1. The record must be `approved`.
   Anything else is refused with the state named.
2. Dispatch atelier at the top level of the session, never a sub-agent:

   ```text
   Skill("atelier", "<hypothesis sentence, the code path, and the target metric> --improve <id>")
   ```

3. atelier's Build adds one line to the PR body, so a reader can tell which hypothesis the PR ships (`verify` finds the PR from the record's `pr` field, never from this marker):

   ```html
   <!-- improve:v1 id=api-orders-p95-1 -->
   ```

4. When atelier prints the PR URL, run `bus.mjs --apply --to shipping --patch '{"pr": <n>}'`.
   If atelier stops before a PR exists, leave the record `approved` and print the `Needs you:` line.

```text
✗ Agent(subagent_type="aw-executor", …) for a hypothesis        (skips atelier's gates and the marker)
✓ Skill("atelier", "… --improve api-orders-p95-1")
```

## Verify

Run by atelier's Deliver step after `VERIFY: proceed`, by `/improve verify`, or on a schedule; the same mode in all three.

1. `bus.mjs --list --repo <slug> --state shipping` and `--state deployed`.
2. For each `shipping` record: `gh pr view <pr> --json state,mergeCommit,mergedAt`.
   - Closed without `mergedAt` → `--to escalated --reason "PR closed unmerged"`.
   - Not merged yet → skip it.
   - Merged → find `deployed_at`: the `deploy_live_at` in the PR's `deployment-verify` report state, else `release.yml`'s deploy detection for `merge_sha`, else the `--deployed-at` argument.
     None found → leave it `shipping`, print `deploy not detected for <sha>`.
   - Found → `--to deployed --patch '{"merge_sha":…,"deployed_at":…}'`.
3. For each `deployed` record, apply [`judge.md`](./judge.md): wait for the after-window, measure, run `judge.mjs`, apply the transition.
   `bus.mjs --apply` exiting 1 on a record you just read means another run moved it first (the compare-and-swap re-checks the transition against what it stored): re-read the record, report its stored state, and skip it; never retry the same transition.
4. `--sha` narrows nothing: every `deployed` record whose after-window has closed is judged, because each deploy is a chance to settle an earlier change.
5. A change that shipped without a hypothesis marker is none of `verify`'s business.

When `verify` is the atelier hook, print one line for the terminal contract:

```text
Improve: judged 2 (api-orders-p95-1 CONFIRMED +39 %, web-search-err-1 NEUTRAL +3 %), waiting 1
```

## Standalone and scheduled

`/improve verify` works with no atelier: run it by hand, or on a `/schedule` cron, for a repo that deploys outside atelier.
A scheduled run uses `--unattended`: it judges and applies transitions, files tickets per `tracker.yml`, and never approves or ships.
