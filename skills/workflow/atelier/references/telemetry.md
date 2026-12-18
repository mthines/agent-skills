---
title: Atelier telemetry — why a ledger, why these spans, why these metrics
tags: [atelier, telemetry, rationale]
---

# Atelier telemetry

The rule is [`../rules/telemetry.md`](../rules/telemetry.md); the schema and queries are in [`telemetry-queries.md`](./telemetry-queries.md); this file holds only the reasons.

## Contents

- [Why a ledger written by the scripts](#why-a-ledger-written-by-the-scripts)
- [Why the ledger lives in the git common dir](#why-the-ledger-lives-in-the-git-common-dir)
- [Resumes and abandoned attempts](#resumes-and-abandoned-attempts)
- [Why abandoned runs carry a last event, and why duplicates leave the merge rate](#why-abandoned-runs-carry-a-last-event-and-why-duplicates-leave-the-merge-rate)
- [Why not `invoke_agent`, and why its own scope](#why-not-invokeagent-and-why-its-own-scope)
- [Why GitHub roles stay separate](#why-github-roles-stay-separate)
- [Why the counters look like pr-reviewer's](#why-the-counters-look-like-pr-reviewers)
- [Why `atelier.work.ref` and the ticket](#why-atelierworkref-and-the-ticket)
- [Why smoke runs are marked by the environment and the remote](#why-smoke-runs-are-marked-by-the-environment-and-the-remote)
- [Why a state gauge, with the transition time as its value](#why-a-state-gauge-with-the-transition-time-as-its-value)
- [Why the rollout is its own gauge](#why-the-rollout-is-its-own-gauge)
- [Why stage percentiles use atelier's histogram](#why-stage-percentiles-use-ateliers-histogram)
- [Why usage comes from Amp's usage report](#why-usage-comes-from-amps-usage-report)
- [Why one exporter](#why-one-exporter)
- [Why a repo-local `.agents/aw/.env`](#why-a-repo-local-agentsawenv)
- [Why the PR_REVIEWER export settings are reused](#why-the-prreviewer-export-settings-are-reused)
- [Why memory is reported, not observed](#why-memory-is-reported-not-observed)
- [Why the onboarding demo is a GIF but CI diffs a transcript](#why-the-onboarding-demo-is-a-gif-but-ci-diffs-a-transcript)
- [Declined](#declined)

## Why a ledger written by the scripts

A run is a dozen short commands with hours of builder, CI, and human time between them, so no process lives long enough to hold a span open.
Each command appends one record, and the record that ends the run builds and exports the trace, the same design pr-reviewer's `review-telemetry.mjs` uses.
The boundaries ride on commands atelier already runs (`preflight.mjs`, `state.mjs`, `merge-gate.mjs`), because a marker the agent had to remember gets dropped on the long runs that matter most, and a marker issued on its own costs a model turn.
Waits are the one exception: only the agent knows a command waits, so `wait` wraps the command it would run anyway and keeps its exit code.

## Why the ledger lives in the git common dir

Build runs in a worktree and the other stages in the main checkout, and each Bash call starts a fresh shell, so an environment variable set in one call is gone in the next.
The git common dir is the one path every worktree of a clone shares and every command can derive on its own.

## Resumes and abandoned attempts

An exported `held` or `awaiting_go` attempt leaves its span context in the run directory for the same conversation and GitHub PR.
Within 30 minutes of that attempt ending, the next `atelier.run` is its child. After a longer gap it starts a new trace with an OpenTelemetry link to that span.
Both keep `atelier.workflow.id` without extending the previous attempt's duration or reusing its counter series.
Smoke runs, missing context, and other machines without the ledger start independent workflows.
A session that ends without a run-ending record leaves its run open; the next `preflight.mjs` exports it as `abandoned` with the stage it reached, so a stalled run is counted rather than lost.

## Why abandoned runs carry a last event, and why duplicates leave the merge rate

An abandoned run without a cause leaves the dashboard's largest outcome unexplained.
Many abandoned runs are active 20 s or less and record no decision: a second `/atelier` typed while the first was starting, or a session closed at once.
Counting them as runs halved the merge rate for work that never began, so they are marked `duplicate` and dropped from the denominator, while a long abandoned run stays in it as real lost work.
`abandon.last_event` names the checklist step a long one died in, which is the next fix to make, and `abandon.same_work` separates a resume from a run given up for other work.
The line is one constant, `DUPLICATE_MAX_ACTIVE_S` in `telemetry.mjs`, and a run with any decision is never a duplicate, whatever its length.

## Why not `invoke_agent`, and why its own scope

pr-reviewer's root is `invoke_agent pr-reviewer` so AI SDLC Insights can list an Agent0 review as a session.
Atelier always runs inside a harness session the Dash0 agent plugin already records, so a GenAI root would list every run as a second, zero-cost session; `atelier.run` under `agent-skills/atelier` stays queryable without that.

## Why GitHub roles stay separate

Group automation by `atelier.run.operator`, the first GitHub viewer Atelier resolves during the run.
This can be a bot when the run uses a bot token.
A maintainer can finish a contributor's PR without writing any commits, so neither `atelier.pr.author` (opener) nor `atelier.commit.author` (recorded head author) identifies the operator.
Keep missing logins unknown on spans, run counters, and the state gauge: substituting another role or a free-form git name misattributes the work.

## Why the counters look like pr-reviewer's

`atelier.runs` and `atelier.prs.merged` reuse pr-reviewer's run-counter shape: CUMULATIVE, one series per run, a 0 baseline every 30 s backdated across the run, because `increase()` drops a DELTA point that has no earlier sample in its series.
Durations stay on histograms and on Dash0's span metrics, and every metric attribute is a bounded enum: a free-text reason, a PR URL, or a run id as a label would create a series per run.

## Why `atelier.work.ref` and the ticket

A run that stops at preflight or in Build has no PR, so a table keyed on `atelier.pr.url` shows a blank row nobody can attribute.
Preflight is the first command of every run and already knows the request, the branch, and the repo, so it records them; `atelier.work.ref` folds them into one column that is filled on every run and upgrades to the PR URL once a command names it.

## Why smoke runs are marked by the environment and the remote

A PR URL names its repo, so a `--record` that names a PR from a directory with no `origin` is a real run, not a scratch one.
The trace a test exports is indistinguishable from a real one, so the test says so with `ATELIER_SMOKE`; a repo without `origin` cannot hold a PR atelier could merge, so its runs are scratch runs.
A repo with a remote is never guessed to be a test: a run that looks like a test can be a real session in another repo.

## Why a state gauge, with the transition time as its value

An attempt exports once, when the run ends, and a span cannot be revised after export, so a PR sitting in `build` or `ready` is invisible to a trace-only dashboard.
`atelier.run.state` is a gauge exported at every boundary the hooks already record: its value is the transition's epoch seconds, so `topk by (atelier_run_id) (1, …)` keeps each run's newest state and a run's earlier states fall away.
A run that has ended counts as ended on the board, `held` included: a resume is a new run, and treating a hold as live would list the PR twice once it resumed.
Arithmetic on the value (`time() - …`) collapses every series to one number in Dash0, so the board shows state and stage per run and leaves ages to the metric explorer.
A run whose session died without a record that ends it stays on the board until the 3-day window closes, which is the signal that it stalled.

## Why the rollout is its own gauge

An atelier run ends at the merge, and `deployment-verify` ticks for hours after it, often from a scheduled automation with no atelier ledger.
So the rollout reports itself: `deployment.rollout.state`, keyed by the PR URL that `atelier.work.ref` also carries.
It is a separate service because a rollout is not an atelier run: the board joins the two on the PR, and a PR can have a run and no rollout.
A hold belongs to the rollout, not the run: the rollout is still live and resumes as the same PR, so it stays under "in progress" until `done`.

## Why stage percentiles use atelier's histogram

Panels over Dash0's derived `dash0.spans.duration`, grouped by `atelier_stage_name`, return no value for real atelier stage spans; `atelier.stage.duration` is emitted by atelier itself with both `atelier.stage.name` and `atelier.smoke`, so its labels do not depend on how a backend derives span metrics.

## Why usage comes from Amp's usage report

Cost needs tokens per stage, and a stage is a time window the ledger already holds, so the source must answer "what did this thread spend between two instants".
`amp threads usage <thread> --details --start … --end …` does, in about two seconds, and it counts sub-agent requests: a probe sub-agent that ran five shell commands added six requests (purpose `Task`) to the parent thread's report.
`amp threads export` returns per-message usage too, but it did not include that sub-agent's requests (the parent's usage entries grew by one, the parent's own reply), so totals from it would miss every sub-agent a builder spawns.
The Dash0 Amp plugin also exports token counts, but joining them to run spans puts a second system in every cost query, so atelier reads the usage itself.

The report prices nothing for a subscription or a customer-managed key (a subscription-routed request shows `$0.00`), so the dollars come from a price table in `atelier.defaults.yml`.
That makes `atelier.cost.usd` an estimate: public API list prices, per model, with cache reads at their own rate.
The report does not separate cache writes, so they are priced as ordinary input and the estimate runs low by the write premium.
A model the table does not name, such as Haiku 5.5, whose price depends on the prompt size the report does not give, exports tokens and no cost.

## Why Claude Code usage comes from its transcripts

Claude Code has no command that reports a window's usage, but it appends every API response, with its token counts and a timestamp, to a transcript file per session and one per sub-agent.
Reading those files gives the same per-window answer Amp's report does, with sub-agent requests included, and needs no new service or credential.
Preflight saves `CLAUDE_CODE_SESSION_ID` as its own fact, `usage_session`, and leaves `gen_ai.conversation.id` and the resume correlation as they were, so adding a source changes no existing join.

The transcript format is internal and Claude Code changes it between versions, so the reader is defensive: a missing directory, an unreadable file, a torn last line, or a record it does not recognise reads as no usage, never an error.
One API response can span several lines that repeat its usage, so a response counts once, by its message id.
A model id such as `claude-sonnet-5-5` maps to the price table's name (`Sonnet 5.5`); an id the mapping does not recognise keeps its own name and exports tokens with no cost.
Cache writes are priced as ordinary input there too, which is the same low estimate as Amp's.

Four limits are real.
A `/clear` starts a new session id, so a run that spans one reads only the session preflight saw.
Claude Code deletes a session's transcripts after its retention period, so a run exported long after it ended can find none.
The format may change under the reader, in which case Claude Code runs go back to exporting no usage until it is updated.
And output tokens, hence cost, are a lower bound: a response keeps its largest output, but a Claude Code version that wrote only the count at the start of streaming for a response never wrote the final one, and nothing can recover it.

The set of transcripts is read whole and synchronously, so one over 128 MB in total, or any file that cannot be read, exports no usage, and `ATELIER_USAGE_TIMEOUT_MS` bounds only Amp's call.

Unknown is never `0`.
A `0` would join a sum as a free run and pull every average down, while an absent attribute is queryable as absent, the rule the exporter follows for every attribute.
For the same reason a window that used one priced and one unpriced model has no cost: a partial sum reads as the whole.

The cost counter holds integer millionths of a dollar because the cumulative sum takes integers.
Its series follow the run counters' shape, a 0 every 30 seconds from the start and then the total, backdated although the usage is read once at the end: a dashboard window that opens inside a long run still finds a baseline for `increase()`.
Spend on runs that held, failed, or stopped in a retry loop comes from labels on that counter (`atelier.run.outcome`, `atelier.run.loop_end`), because a cost per PR across attempts is a sum over runs, and a span or a metric label can group them where a single trace could not.

Usage is read only when an export target is set and a failed read changes nothing, so telemetry still never decides.
Another harness's usage reader is a separate piece of work, and until it exists those runs carry no usage attribute.

## Why one exporter

The OTLP encoder is pr-reviewer's `otlp.mjs`, resolved by path like `merge-gate.mjs` resolves `prepare` and `deployment-verify`.
A copy would drift from the one the L1 self-test and the pr-reviewer smoke workflow prove against a real receiver.
Moving it to a shared folder would break the Agent0 bundle, which copies only the `agents/` tree.

## Why a repo-local `.agents/aw/.env`

One machine works on several projects, and each project may send its traces to a different Dash0 organization.
Shell variables are global and a worktree does not inherit a project's settings, so the destination sits in a gitignored `.agents/aw/.env` that each worktree carries itself.
It is a lower layer: a variable in the process env still wins, and `*_TELEMETRY=off` still beats both.
Only the three export families are read from it, and a value is never printed, because it can hold a token.

## Why the PR_REVIEWER export settings are reused

A user who set `PR_REVIEWER_OTLP_*` already chose where agent-skills telemetry goes, and atelier's traces carry the same kind of facts (repository, PR, model).
A host's own `OTEL_*` is still never read without `ATELIER_TELEMETRY=on`: an Agent0 sandbox sets it for its own process telemetry.

## Why memory is reported, not observed

Lesson reads are MCP tool calls the scripts cannot see, so Build's record carries the count the agent already holds: the lessons the builder applied.
The count is as reported, like pr-reviewer's tool-call counts.

## Why the onboarding demo is a GIF but CI diffs a transcript

![The worktree-only helper: check, create a commented template, set credentials, then check again.](../assets/telemetry-onboarding.gif)

The GIF is a visual demo only, rendered by [`scripts/render-telemetry-tape.sh`](../scripts/render-telemetry-tape.sh) from [`assets/telemetry-onboarding.tape`](../assets/telemetry-onboarding.tape).
VHS samples a real terminal at a framerate, so its text export is not byte-reproducible.
[`scripts/telemetry-env-snapshot.mjs`](../scripts/telemetry-env-snapshot.mjs) drives `telemetry-env.mjs` directly against a committed golden transcript, and a separate CI step asserts the resulting `.env` contents.

## Declined

- An `ATELIER_RUN_ID` environment variable for child traces: each Bash call starts a fresh shell, so nothing would carry it to pr-reviewer's `begin`; the PR URL plus the stage's time window joins the two without it.
- A separate smoke workflow: `telemetry.mjs smoke` exports the same synthetic run on demand, and L1 runs the self-test against a local receiver.
