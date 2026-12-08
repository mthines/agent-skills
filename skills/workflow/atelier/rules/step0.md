---
title: Step 0 — Setup — script paths, GitHub access, ticket, preflight, author guard
impact: HIGH
tags: [atelier, step0, preflight, ticket, telemetry]
---

# Step 0 — Setup

Run `/atelier` at the top level of a session, never inside a dispatched sub-agent: a nested context runs short and drops companions (`create-pr`, the quality pass, the review) to save itself, and only says so in a `Degraded:` line.

```text
✗ Agent(prompt: "run /atelier <request>")        # nested: aw skips review-loop and create-pr, PR opened unreviewed
✓ /atelier <request>                             # top level: aw and its companions run in this context
```

1. **Script paths.** `CLAUDE_SKILL_DIR` is the directory holding this skill's `SKILL.md` — the atelier root, one level up from this file.
   A model that follows this file without `Skill()` (a sub-agent, or a parent that read it) has it unset, so every command below uses `"${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}"`; when this skill was read from another path, export `CLAUDE_SKILL_DIR` to its directory first.

   ```text
   ✗ node "$CLAUDE_SKILL_DIR/scripts/state.mjs" …                            # unset → /scripts/state.mjs
   ✓ node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/state.mjs" …
   ```

2. **GitHub path.** Run from the target repo's checkout, then probe that repo, never `gh auth status`:

   ```bash
   TARGET_REPO="${TARGET_REPO:-$(git remote get-url origin 2>/dev/null | sed 's#\.git$##' | awk -F'[/:]' 'NF>1 {print $(NF-1)"/"$NF}')}"
   command -v gh >/dev/null 2>&1 && [ -n "$TARGET_REPO" ] && gh api "repos/$TARGET_REPO" --jq .full_name >/dev/null 2>&1 && echo GH_OK
   ```

   `GH_OK` → `ACCESS_PATH=gh`; no output with `mcp__github__*` tools present → `mcp`: read the PR and comments with the MCP tools, then pass files and bodies to the scripts' offline flags; neither → `none`: print the terminal contract with `Needs you: GitHub access` and stop.
   The scripts' `--pr`, `--fetch`, and `--upsert` modes need `gh`.
3. **Ticket.** Decide the run's ticket with the `ticket` skill's `ticket.mjs --decide`, from the target repo's checkout (no `tracker.yml` → it only links a named ticket):

   ```bash
   TK="${TICKET_DIR:-$HOME/.claude/skills/ticket}/scripts/ticket.mjs"
   node "$TK" --decide --request "<the request>" [--ticket <id|url the user passed>] [--unattended under --unattended]
   ```

   | Prints | Do |
   | --- | --- |
   | `TICKET: link <id>` | `TICKET=<id>` |
   | `TICKET: search` | `Skill("ticket", "search \"<request>\"")`, adding `--unattended` to that text under `--unattended`: `match <id> — <why>` → `TICKET=<id>`, say which ticket was used and why; `none` → `Skill("ticket", "create \"<request>\"")`, `TICKET=` its id; `ambiguous — <why>` → ask the user once which ticket to use or whether to create one — under `--unattended` there is no one to ask, so `TICKET=none`; goes under `Needs you:` (`no ticket — <why>`), same as a `require: ask` skip |
   | `TICKET: ask` | Ask once: "Create a ticket for this?" — yes → `Skill("ticket", "create \"<request>\"")`, `TICKET=` its id; no → `TICKET=none` |
   | `TICKET: create` | `Skill("ticket", "create \"<request>\"")`, `TICKET=` its id |
   | `TICKET: skip — <why>` | `TICKET=none`; a `require: ask` skip goes under `Needs you:` (`no ticket — <why>`) |

   A resumed PR keeps the ticket its PR body links; the script is absent or exits 1 → `TICKET=none` and `Degraded: ticket — <reason>`.
4. **Preflight.** From the target repo's checkout, run `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/preflight.mjs" --model "<your model id>" --ticket "$TICKET" --task "<request title, ≤ 120 chars>"` (add `--pr <pr-url>` when resuming a PR; drop `--ticket` when `TICKET=none`), print its table, and keep its last line (`PREFLIGHT: ok|limited — <n> gaps (…)`) for the first `--record` (`--preflight "<line>"`).
   When the `telemetry` row is `ok`, `preflight.mjs` has only confirmed `telemetry.yml` names a backend — it cannot call a tool itself, so its `ok` is not yet proof the tool reaches anything. You make that proof: call the telemetry tool it names once (a cheap list or query), every run, even when an earlier step in this same run already used a telemetry or observability tool for something else — that call answered a different question, not this one. No tool, or the one call you make erroring, makes `telemetry` a gap, added to the line.
   Make that one call find the repo's own telemetry: a span of one of its services in the last 7 days, in the dataset `telemetry.yml` names; none → `telemetry` is a gap (`this session's <name> server shows no <repo> telemetry`). **Why:** [`references/design.md` § Preflight](../references/design.md#preflight).
   Then decide with the [preflight table](#preflight).

   ```text
   ✗ telemetry: ok (dash0-mcp) → preflight already checked it → skip the call → PREFLIGHT: ok     # telemetry.yml naming a backend is not the backend answering
   ✓ telemetry: ok (dash0-mcp) → call the Dash0 tool once for this repo's own spans → a span found → PREFLIGHT: ok
   ```
   Preflight also starts the run's trace; the scripts below record every stage, and [`rules/telemetry.md`](./telemetry.md) lists the three things you add (**Why:** [`references/telemetry.md`](../references/telemetry.md)).
5. Probe LoreKit: `memory.*` tools present and one call answers.
   Absent or failing → one line `Degraded: lorekit unreachable — decision log and outcomes skipped`, and every LoreKit step below is a no-op; no stage waits on it.
6. Run the outcome sweep in [`rules/decision-log.md` § Outcomes](./decision-log.md#outcomes) once, before any stage.
7. With a PR and a first argument that is not `review`, run the **author guard** before anything is recorded: `gh pr view <pr-url> --json author -q .author.login` against `gh api user -q .login`.
   A different login (a bot in `~/.agents/aw/config.yml` `policies.trusted_bots` passes) → print `PR by <author>: atelier would merge it; re-run with 'review' to review only (/atelier review <pr-url>)`, record nothing, and end with the terminal contract (`Stage reached: build`, that line under `Needs you:`).
   Atelier never guesses a mode from the author: a wrong guess in the merge direction merges a teammate's PR.

   ```text
   ✗ /atelier <someone else's PR> → author differs → quietly switch to review mode      # the next run, on a mistyped flag, merges it
   ✓ /atelier <someone else's PR> → PR by <author> … re-run with 'review'               # one explicit word picks the mode
   ```

   Then read its state (`node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/state.mjs" --fetch --pr <pr-url> > state.md`) and its head (`gh pr view <pr-url> --json headRefOid -q .headRefOid`), then `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/state.mjs" --next --head <sha> --body-file state.md` names the stage to run (add `--retry` only when the user passed it, or passed `--accept-skip` or `--merge` on this invocation: each is the user's own word on the hold).
   `escalated` → run no stage: end with the terminal contract, the held stage's reason and `/atelier <pr-url> --retry` under `Needs you:` ([`rules/state.md` § Hold kinds](./state.md#hold-kinds)).
   A merged PR makes `--next` print `stop`: run [Deliver](./stage-3-deliver.md#after-the-merge) on it unless `--no-deliver`, so a session that died during the pipeline wait resumes there.
   Pass the PR URL, not a bare number: `state.mjs` takes owner/repo from the URL, and from cwd's `origin` only for a number.
   No atelier comment yet: first run `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/state.mjs" --resume-step --pr <pr-url> --head <sha> --aw-out aw.txt`.
   `RESUME: companions`, `sentinel`, `early-gate`, or `record` → an earlier run built this PR and died in the [after-Build checklist](./stage-0-build.md#after-build-returns): resume Build at that step with the stored `aw.txt` (`record` is step 5), and never run `aw` again.
   `RESUME: none` → record Build as `skipped` (reason `existing PR`) through `state.mjs`, which refuses it on a PR created after the run journal started when `aw`'s `.agent/<branch>/plan.md` exists (then resume `aw` with `continue` per [`stage-0-build.md`](./stage-0-build.md)) and otherwise records it flagged user-supplied when the PR postdates the run journal.
   Then run [Intake](./intake.md) (criteria, then the contract gate; a resumed Build `hold` whose reason starts `intake:` re-runs it), then `--next`, so it returns `ready` and `aw` never runs on a PR that exists.
   With a request: the stage is `build`.
8. **Telemetry env (first run).** [§ Telemetry env (first run)](#telemetry-env-first-run) below, once per repo.

## Telemetry env (first run)

Run `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/telemetry-env.mjs" --check`, which resolves the exact file pr-reviewer's `export-env.mjs` already reads for the export settings (`<git toplevel>/.agents/aw/.env`, gitignored, one copy per worktree — [`rules/telemetry.md` § Export](./telemetry.md#export)), and, with no file, checks the process env by that same § Export precedence before calling anything missing.

| Prints | Do |
| --- | --- |
| `TELEMETRY_ENV: present <path>` | Nothing: continue. A run never re-prompts once the file exists, whatever is in it — this step is first-run only. |
| `TELEMETRY_ENV: env <source>` | Nothing: continue, and never ask. The process env already decides export — an `ATELIER_OTLP_ENDPOINT`/`PR_REVIEWER_OTLP_ENDPOINT`/`OTEL_EXPORTER_OTLP_ENDPOINT` already set (by § Export's own precedence), or `ATELIER_TELEMETRY=off` deciding not to — so there is nothing missing and no file to write. |
| `TELEMETRY_ENV: no-repo` | Nothing: continue. No git checkout, no worktree to keep the file in. |
| `TELEMETRY_ENV: missing <path>` | Run `... telemetry-env.mjs --init` (writes every key present and commented out; refuses and prints `blocked` instead of writing an un-gitignored path — fix `.gitignore` first, then re-run). Then ask the user once, in your own words: "Set up atelier's run telemetry with Dash0? It exports traces about this run itself — which stage, how long CI took, what merged — not your application's own telemetry." |

- **No** → leave the file as `--init` wrote it (every key present, commented, no token) and continue; this is never a `Degraded:` line — telemetry export is opt-in, not a gap ([`references/design.md`](../references/design.md)).
- **Yes** → ask for the Dash0 auth token, and only if the user wants a non-default endpoint, the region (default `eu-west-1`) and dataset (default `default`); then run `... telemetry-env.mjs --set --token "<token>" [--region <r>] [--dataset <d>]` (or `--endpoint <url>` for a non-AWS or self-hosted ingress). Never print the token back, and never write it anywhere but this file.

Once the file exists, this step is a single `--check` and nothing else: never ask again, whatever the file holds, and a user who declined is never a `Degraded:` line — telemetry export is opt-in, not a gap.
[`rules/telemetry.md` § First run](./telemetry.md#first-run) documents enabling or disabling it later by hand.

## Preflight

Preflight never blocks on its own; a gap blocks only when it leaves a criterion the request (or the existing PR's brief or intent spec) states unprovable.
A gap the repo accepts in its committed `.agents/aw/preflight.yml` (`accept: { <check>: "<why>" }`, a known check and a non-empty reason) is not counted: the line reads `PREFLIGHT: ok — 0 gaps; 1 accepted (flag-provider)`, and its table row says `accepted`.
An accepted gap still blocks a stated criterion that needs it, since accepting a gap never makes the criterion provable; never name an accepted gap under `Degraded:`.
Schema: [`preflight.schema.json`](../preflight.schema.json) — every key, its type and its default.

```yaml
# .agents/aw/preflight.yml — committed, no secrets; written by a human, never by a run
version: 1
accept:
  flag-provider: "no flag system; a human flips flags by hand"
  ci: "a Homebrew tap: no workflow runs on PRs"
```

```text
✗ PREFLIGHT: limited — 1 gap (flag-provider) on every run → Degraded: flag-provider, 26 runs in a row   # noise nobody acts on
✓ preflight.yml accepts flag-provider → PREFLIGHT: ok — 0 gaps; 1 accepted (flag-provider)            # only a new gap shows
```

| Preflight | A stated criterion needs the missing capability | `--accept-gaps` | Do |
| --- | --- | --- | --- |
| `ok` | — | — | run Build |
| `limited` | no | — | run Build; name each gap once under `Degraded:` |
| `limited` | yes: a `telemetry:` criterion with no `telemetry`, a signed-in UI criterion with no `sign-in`, a rollout criterion with no `flag-provider` | no | stop before Build: no stage is recorded; end the trace with `node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/telemetry.mjs" finish --outcome stopped --reason "<gap>"`; terminal contract with `Needs you: <gap> — <its fix> (/atelier setup runs it), or re-run with --accept-gaps` |
| `limited` | yes | yes | run Build; the gap goes into the Build reason and `Needs you:` |

A row whose value reads `unknown (could not parse …)` is not a gap and decides nothing.
`ci-on-draft: no` decides nothing here: Ready undrafts to get CI (that notifies reviewers), and under `--keep-draft` Ready holds.
`ci: none` (no workflow runs on pull_request or push) decides nothing here either: Ready takes `CI: not-run — … no checks reported` as [no CI](./stage-1-ready.md#no-ci) instead of holding.

```text
✗ PREFLIGHT: limited — 1 gap (flag-provider) → stop       # no criterion is about the rollout; a human flips the flag
✓ PREFLIGHT: limited — 1 gap (telemetry), request "prove the span is emitted", no --accept-gaps → stop, Needs you:
```

