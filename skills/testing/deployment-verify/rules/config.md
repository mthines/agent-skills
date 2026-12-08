---
title: Config — `.agents/aw/release.yml`, deploy detection, flag providers, policy
impact: HIGH
tags: [deployment-verify, config, release-yml, deploy-detection, flags]
---

# Config

Repo values live in `.agents/aw/release.yml`, beside the rest of the `aw` suite config; template: [`templates/release.yml`](../templates/release.yml).
Schema: [`release.schema.json`](../release.schema.json) — every key, its type and its default.
Resolve it like every suite file: the committed file, then `~/.agents/aw/config.yml` → `repos.<owner>/<name>.release` deep-merged over it.
The telemetry MCP server comes from `.agents/aw/telemetry.yml` (`mcp_server`, else the one connected server exposing `sql`).

`release.yml` is read by the controller with a built-in YAML subset parser: block and flow maps and lists, quoted strings, numbers, booleans, comments.
Anchors, tags, and multi-line strings fail with the line number; a `release.json` beside it wins when present.
Check the file with `node ${CLAUDE_SKILL_DIR}/scripts/tick.mjs --check-config`.
A no-flag change can also be probed: `.agents/aw/probes.yml` beside it ([`probes.md`](./probes.md)), checked with `probe.mjs --check`.

## Telemetry and exceptions

| Field | Meaning |
| --- | --- |
| `telemetry.kind: dash0-mcp` | The controller calls the Dash0 MCP server's `sql` tool over HTTP. `mcp_server` names an MCP server in the project's `.mcp.json` (else `~/.claude.json`), and its `url` and `Authorization: Bearer` header are used, so the controller reuses the agent's connection with no extra secret. `url` overrides the server's URL; `token_env` (default `DASH0_AUTH_TOKEN`) names a variable whose token, when set, wins over the server's header |
| `telemetry.kind: command` | `run` gets the SQL on stdin and `FROM`, `TO`, `DATASET` in the environment, and prints JSON rows: any other backend |
| `on_exception` | Command run once when a rollout ends `ROLLED_BACK`, `ESCALATE`, or `INCONCLUSIVE`; `{event}` is a JSON file with the outcome, reason, PR, contract, and state. Point it at an agent (an Agent0 webhook) |

## Policy

`rollback` is personal, read from `~/.agents/aw/config.yml` → `policies.rollback`, overridden by `repos.<slug>.policies.rollback`, overridden by `--rollback`:

| Value | On a ROLLBACK verdict |
| --- | --- |
| `ask` (default) | Print the verdict and evidence, ask once, act on yes; unattended runs use [`automation.md`](./automation.md#the-answer-to-every-question) |
| `auto` | Act at once, only when the contract says `reversibility: flag`; otherwise behave as `ask` |
| `never` | Report only |

atelier's Deliver step reads the same value for a code revert, the revert PR it opens when the merged change keeps the default-branch pipeline red ([§ Pipeline](#pipeline), `on_red`).
There `auto` reverts without asking, because the revert goes through a PR with the same gates and is undone by a revert of the revert; `ask` and `never` mean what they mean above.
With no value set, atelier uses `auto` for its code revert, not `ask` (its `.agents/aw/atelier.yml` `stages.deliver.rollback` default).

## Deploy detection

The flag must not move until the merged code is serving.
Take the first row that matches `environments.<env>.deploy.detect`:

| `detect` | Live when |
| --- | --- |
| `{ attribute: <key>, equals: merge_sha }` | Spans of `service` carry `<key>` = the PR's merge commit SHA, or a later commit or release tag that contains it (`gh api repos/{owner}/{repo}/compare/<merge>...<live>` → `ahead` or `identical`) |
| `{ attribute: <key>, equals: <literal> }` | Spans carry that value |
| `{ command: <sh> }` | The command exits 0; exit 1 is not live yet, any other exit stops the tick with an error. `{sha}` is the merge commit. For a change no version attribute shows, such as a config value a GitOps repo syncs: windows are then split by time only, and `live_values` is empty |
| `manual` | The caller passes `--deployed-at <ISO>`; local stacks, where a restart is the deploy |

A serving value that is a release tag (`v2.0.4541` or `2.0.4541`) resolves to a git ref: try `v<n>` then `<n>`, or only `<tag_prefix><n>` when `detect.tag_prefix` is set.
Every serving value that contains the merge is recorded as `live_values`; the no-flag after window reads only those ([`loop.md`](./loop.md#no-flag--before-and-after)).

```yaml
# ✓ Right — a service whose service.version is the release tag
detect: { attribute: service.version, equals: merge_sha }
# ✓ Right — tags carry another prefix
detect: { attribute: service.version, equals: merge_sha, tag_prefix: "rel-" }
# ✗ Wrong — a command that prints "not live" and exits 0 reads as live
detect: { command: "echo not live" }
# ✓ Right — the verdict is the exit code
detect: { command: "node scripts/argocd-synced.mjs {sha}" }
```

Any `detect` other than `manual` on `production` also makes the repo *hosted* for the `atelier` skill: its merge gate then wants a contract or a `deployment-verify:none` opt-out on every PR, and its Deliver step runs this controller on a no-flag contract.
Check once per tick until live; past `timeout_minutes` (default 60) after `mergedAt`, end with `STOPPED — deploy not detected in <n> min, nothing changed`.
**Why:** a busy repository deploys the newest merge, so an earlier merge commit may never serve under its own SHA.
A platform's "deployment succeeded" event says the build is promoted, not that traffic reaches it; the telemetry check still decides.

```yaml
# ✗ Wrong on Vercel — service.version is the deployment ID (dpl_…), never the commit
detect: { attribute: service.version, equals: merge_sha }
# ✓ Right on Vercel — @vercel/otel sets vercel.sha to the commit
detect: { attribute: vercel.sha, equals: merge_sha }
```

## Flag providers

| Field | Meaning |
| --- | --- |
| `name` | What a contract's `flag.provider` names |
| `covers` | Globs of the paths whose flags this provider serves; `setup` uses them to suggest a provider per change |
| `rollout` | `percent` — `set` takes a percentage; `boolean` — only on or off, so steps collapse to `[100]`; `pr` — a follow-up PR flips the flag, so there is no `set` |
| `set` | Command; `{flag}`, `{value}` (a percent, or `true`/`false` for `boolean`), `{env}`. Idempotent, non-zero exit on failure. Absent for `pr` |
| `flip` | `pr` only, required: the file (or list of files) the flip PR edits; `release.yml` fails to load without it |
| `propagation_seconds` | How long a change takes to reach traffic (a cache TTL, a redeploy) |
| `open` | `pr` only, optional: command that opens the flip PR itself; `{flag}`, `{value}` (`true`, or `false` for the revert), `{env}`; prints the PR's URL. Scoped to the repo's internal targets — an `open` command must never target customers |
| `detect` | `pr` with `open`, required: when the flipped value is live — `{ command }` ([Deploy detection](#deploy-detection)) or `{ attribute, equals }` with a literal value, never `merge_sha` |
| `merge_timeout_minutes` | `pr` with `open`: wait this long for the flip PR to merge (default 1440), then `ESCALATE` naming the still-open PR to close |
| `live_timeout_minutes` | `pr` with `open`: after the merge, wait this long for `detect` (default 60), then `ESCALATE` |

A provider that needs a redeploy to change a value (an environment variable read at start) is `rollout: boolean` with `propagation_seconds` set to a deploy's length.

A flag compiled into the code (a repo-local registry no command can change at runtime) is `rollout: pr`:

1. The feature PR ships the change with the flag off; its contract names the flag and the `pr` provider, and needs no `cohort` (no traffic is split).
2. `tick.mjs` on the feature PR stops before step 1 with `STOPPED — flag <key> is flipped by a follow-up PR …`; nothing is set.
3. A human opens a follow-up PR that only changes the flag's value in `flip`, with a contract that has no `flag`.
4. `/deployment-verify <flip-pr>` measures that PR before and after its deploy ([`loop.md` § No flag](./loop.md#no-flag--before-and-after)).

No script opens a flip PR that turns a feature on for everyone: that is a human's decision.
A provider with `open` replaces steps 2–4 for the repo's internal targets (its own organizations, a staff cohort):

1. The feature PR's flag-off deploy is verified before/after, as a no-flag change.
2. On PASS, the tick runs `open {flag} true {env}` and records the flip PR's URL in the report.
3. It waits for the merge (an approver bot may merge it): closed unmerged ends `ESCALATE` with the flag off. Past `merge_timeout_minutes` it ends `ESCALATE` saying the flip PR is still open: close it, since merging it later turns the flag on with nothing verifying it.
4. After the merge it runs `detect` each tick until live; past `live_timeout_minutes` it ends `ESCALATE`.
5. It measures the flip before/after the moment it went live, with probes when `probes.yml` covers a root span; the probes' before side is taken just before the flip PR is opened, so a PR an approver bot merges at once keeps it.
6. On a ROLLBACK verdict it runs `open {flag} false {env}` and ends `ESCALATE` naming the revert PR, which merges like the flip did.

An `open` command must never target customers: widening a flag past the internal targets stays a human's PR.
**Why:** [`../references/design.md` § Flags a PR flips](../references/design.md#flags-a-pr-flips).

```yaml
# ✗ Wrong — open writes the flag for every organization: the tick would ship the feature to customers unreviewed
- name: config
  rollout: pr
  flip: feature-flags/production.yaml
  open: "scripts/flip.sh {flag} {value} --all-orgs"
# ✓ Right — open scopes the flip to the internal organizations; detect sees the synced value
- name: config
  covers: ["components/api/**"]
  rollout: pr
  flip: feature-flags/production.yaml
  open: "node .agents/aw/scripts/flags/config-flip-pr.mjs {flag} {value} {env}"
  detect: { command: "node .agents/aw/scripts/flags/config-live.mjs {flag} {value} {env}" }
```

```yaml
# ✗ Wrong — a set command that edits the registry and cuts a release: "idempotent and instant" is a lie, and nobody reviews the flip
- name: registry
  rollout: boolean
  set: "scripts/flip-and-release.sh {flag} {value}"
# ✓ Right — the flip is its own reviewed PR, measured before/after its deploy
- name: registry
  covers: ["Sources/**"]
  rollout: pr
  flip: Sources/App/FeatureFlagRegistry.swift
```
Never call a provider's API directly from the skill; only through `set`.

## Pipeline

`pipeline` describes the default-branch workflow that builds and releases a merge; atelier's Deliver stage reads it (the `atelier` skill's `rules/stage-3-deliver.md`), and `deployment-verify` itself ignores it.
Optional; absent, Deliver reads every run of the merge commit and requires no job by name.

| Field | Meaning |
| --- | --- |
| `workflow` | The workflow's `name:`; only its runs count. Empty reads every run started for the merge commit |
| `required_jobs` | Job names that must conclude `success`. Name only jobs that run on every merge: a required job that is skipped or missing is red, and a job gated on a release condition also skips when nothing is due. A failed job is red without being listed |
| `timeout_minutes` | How long Deliver waits for the run to finish (default 20; 0 reads once) |
| `on_red` | What Deliver does first when the merged change turns the pipeline red: `fix-first` (default) opens a fix PR and reverts only when that fix is red too; `revert-first` reverts at once, then fixes forward. A revert follows `policies.rollback` ([§ Policy](#policy)) |

```yaml
# ✗ Wrong — release-macos runs only when a release is due, so it skips (and reads red) on a merge that releases nothing
pipeline: { workflow: CI, required_jobs: [test, release-macos] }
# ✓ Right — only a job that runs on every merge is named; a failed version or release job is red on its own
pipeline: { workflow: CI, required_jobs: [test], timeout_minutes: 30, on_red: fix-first }
```

### `deploy_status`

Optional, sibling to `pipeline`. A repo whose own deploy pipeline posts a release-status comment once every environment has finished deploying can declare it here, so atelier's Deliver stage (`rules/stage-3-deliver.md`, § `deploy_status`) reads that comment instead of trusting the merge commit's own CI run alone — a concurrency group cancelling that run, or GitHub not yet registering it, says nothing about whether the change actually shipped. Absent, Deliver behaves exactly as the Pipeline section above describes; nothing here is read unless declared.

| Field | Meaning |
| --- | --- |
| `comment_marker` | The literal text (an HTML comment, a heading, any substring) the bot's comment body always carries. Required |
| `author` | The GitHub login whose comments count — never a drive-by comment from anyone else, however it is worded |
| `ok_pattern` | A regex (as a string) every environment row in the comment must match for Deliver to read it as delivered |
| `fail_pattern` | A regex (as a string) that, matching any row, reads the comment as a real problem. Optional: with none, only `ok_pattern` decides |
| `timeout_minutes` | How long Deliver waits for a matching comment to appear (default: `pipeline.timeout_minutes`, or 20) |

A comment counts only when its last edit is posted after the PR's own `mergedAt` — an older comment, even one by the right author with the right marker, proved an earlier release, not this one. A bot that posts once and **edits the same comment in place** as environments finish qualifies too: `deploy_status` reads GitHub's REST per-comment `updated_at`, not just when the comment was first created, so an edit after merge counts the same as a fresh post would.
No field here names a format specific to this skill: write the exact marker, login, and patterns your own pipeline's comment uses.

`ok_pattern`/`fail_pattern` are matched with plain, unanchored regex `.test()` against each environment row — a substring match, not a whole-row match. **Pick patterns that cannot appear inside their own negation**: `ok_pattern: "Deployed"` also matches the row `"prod: Not Deployed"`, reading a real failure as delivered. Prefer a symbol that never appears inside running prose (`✅`/`❌`) over a bare English word, which a negation can always contain.

```yaml
# ✗ Wrong — ok_pattern alone can't tell a real failure from a row it simply doesn't recognize, AND
# "Deployed" as a bare word matches inside "Not Deployed" too
deploy_status: { comment_marker: "my-deploy-status", author: "github-actions[bot]", ok_pattern: "Deployed" }
# ✓ Right — a comment with a ❌ or ⚠️ row reads as a problem, not a silent "not delivered yet", and a
# symbol-based pattern can never appear inside its own negation the way a text pattern can
deploy_status: { comment_marker: "my-deploy-status", author: "github-actions[bot]", ok_pattern: "✅", fail_pattern: "❌|⚠️" }
```

## Hold and promotion

Both are optional and off when absent; an existing `release.yml` behaves as before.

| Field | Meaning |
| --- | --- |
| `hold_after` | A step value other than the last; the rollout waits there after a PASS for a human `approve` or `override` ([`hold.md`](./hold.md)) |
| `promotion` | The committed earned-autonomy rule: `min_agree_streak`, `min_review_seconds`, `risk_classes`, `max_level` ([`autonomy.md`](./autonomy.md)). It only shapes the recommendation printed at a hold |

```yaml
# ✗ Wrong — a hold at the last step has nothing left to approve; the config fails to load
hold_after: 100
# ✓ Right
hold_after: 10
promotion: { min_agree_streak: 5, min_review_seconds: 120, risk_classes: [ui], max_level: 1 }
```

## Notify

`notify`, `people`, and `posting.forbidden` route outcomes to Slack, Linear, or a command: [`notify.md`](./notify.md).

## `setup`

`/deployment-verify setup` writes `release.yml` once; a re-run fills a missing `pipeline:` block (step 6) and validates the rest (step 8):

1. Copy the template when the file is absent, keeping its first line, the `# yaml-language-server: $schema=…/release.schema.json` header; a re-run adds that header when the file lacks it.
2. Detect flag systems: OpenFeature (`@openfeature/`, `open-feature/go-sdk`), the Vercel Flags SDK (`flags/next`, `@vercel/flags`), PostHog (`posthog-node`, `posthog-js`), LaunchDarkly, Unleash, a repo-local registry. Write one provider per system and ask for its `set` command; never invent one.
   A repo-local registry with no command that changes it at runtime → offer `rollout: pr` first (Recommended), with `flip` set to the registry file; then "I have a `set` command"; then `providers: []`.
   No flag system found → write `providers: []` and say so: a human flips flags, and `atelier` reads it as decided, not missing.
3. Keep a `production` environment, even in a repo with no hosted service (`deploy: { detect: manual }`, `traffic: real`): a contract with no `env` loads `production`, and `atelier`'s merge gate refuses every flag contract against a `release.yml` without it.
   With a hosted service, find the deploy attribute: query one recent production span of each service and offer the attribute whose value matches a recent `main` commit.
4. Ask for `traffic` for `local` and `preview`; production is `real`.
5. Leave `hold_after` and `promotion` commented out, as the template has them; uncomment one only when the user asks for a human hold ([`hold.md`](./hold.md)).
6. Find the default-branch workflow (`.github/workflows/*.yml` with `on: push` to the default branch) that builds or releases, and write `pipeline:` (`workflow`, `required_jobs`, `timeout_minutes`) from it.
   A job that runs on every merge (the tests, a build) goes in `required_jobs`; leave out a job gated on `needs.<x>.outputs…` or a release condition (`release_created`, a tag check), since it skips when nothing is due and would read red on every merge that releases nothing.
   Several candidates: pick the one whose every-merge jobs build or test (`CI` running `pnpm build` and `pnpm test`), not one whose only every-merge job is a release bot (`release-please`); ask only when two build or test. None that builds: write no `pipeline:` and say so.
7. Offer probes when the repo serves an HTTP API or publishes a package whose runs emit telemetry.
   An HTTP API: `tick.mjs --draft-probes --pr <n>` prints a draft that starts with the `probes.schema.json` header line; show it, never write it unreviewed, keep that header as the committed file's first line, and ask for the probe identity's env var name ([`probes.md`](./probes.md#auth--a-bearer-identity)).
   A published package (a CLI on npm): offer a `command` probe with a control arm instead of a `deployment-verify:none` opt-out ([`probes.md` § Published packages](./probes.md#published-packages--a-cli-or-library-with-no-server)): an `environments.<name>` entry for it (its `url` is required but unused), `detect` with the release tag's `tag_prefix`, and a pipeline job that confirms the registry serves the published version.
   A UI repo with an `aw-verify` PR that already compiled `.agents/aw/scripts/smoke/*.spec.mjs` (its `rules/smoke-compile.md` Step 5 draft): offer that draft instead of writing a new one, and ask for the `environments.production.auth.identities.<role>` fields a `storage-state` identity needs ([`probes.md` § Identity — a browser session](./probes.md#identity--a-browser-session)) — `storage_state`, `authed_check`, `refresh.command`, and `scope` (required: the test org this identity is confined to).
   Run one window with `probe.mjs --run <probe> --env <env>` and show its per-route numbers before the user commits it: a probe never seen to pass is not set up.
8. Validate: every `set` path exists and is executable; `dataset` is readable; `tick.mjs --check-config` (it loads `production`) prints `release.yml ok`.
