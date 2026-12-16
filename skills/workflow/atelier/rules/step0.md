---
title: Step 0 — Setup — script paths, GitHub access, ticket, preflight, author guard
impact: HIGH
tags: [atelier, step0, preflight, ticket, telemetry]
---

# Step 0 — Setup

Run Step 0 at the top level of a session, never inside a dispatched sub-agent: a nested context drops companions to save itself.
Run items 1–5 in order, from the target repo's checkout.

## Script paths

**1.** `CLAUDE_SKILL_DIR` is the directory holding this skill's `SKILL.md`; a sub-agent or a reader without `Skill()` has it unset, so set `A` once and call every script through it:

```bash
A="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts"   # read from another path → export CLAUDE_SKILL_DIR first
node "$A/atelier.mjs" state …
```

Then run `node "$A/atelier.mjs" init --check` and route it through the [first-run gate](./init.md#first-run-gate) before any other item: `INIT: missing` or `invalid` with a person present runs personal init first, then resumes this invocation.
In Amp the shell cannot read the personal setting: `INIT: unknown personal-amp-settings` means the `manage_amp` value is the record, never the shell value.

```text
✗ /atelier setup on a machine with no ~/.config/atelier → configure the repo; telemetry and the builder never come up
✓ /atelier setup, INIT: missing personal-file → run init (telemetry, builder, alias), then setup
```

## Amp: two parallel batches

In Amp, items 1–3 need no result from each other, so issue them together instead of one turn each.

| Turn | Issue together, in one response | Then |
| --- | --- | --- |
| 1 | `manage_amp` `environment_variables get ATELIER_INIT_STATE` at personal scope; one shell call running `init --check`, the item 2 probe, `telemetry.mjs diagnose`, `ticket.mjs --decide`, and `atelier.mjs config --adapters` | route the `manage_amp` value through the [first-run gate](./init.md#first-run-gate); act on the ticket decision (item 3) |
| 2 | `preflight.mjs` (item 4, with `--ticket` from the decision) | item 5 |

The batch changes the order of reads, never what a read decides: a missing or invalid record still runs personal init before turn 2, and a record never bypasses preflight.

```text
✗ turn 1: init --check → turn 2: manage_amp get → turn 3: diagnose → turn 4: ticket    # four turns for four independent reads
✓ turn 1: manage_amp get + one shell call with the other four reads
```

## Steps

2. **GitHub path.** Probe the target repo, never `gh auth status`:

   ```bash
   TARGET_REPO="${TARGET_REPO:-$(git remote get-url origin 2>/dev/null | sed 's#\.git$##' | awk -F'[/:]' 'NF>1 {print $(NF-1)"/"$NF}')}"
   command -v gh >/dev/null 2>&1 && [ -n "$TARGET_REPO" ] && gh api "repos/$TARGET_REPO" --jq .full_name >/dev/null 2>&1 && echo GH_OK
   ```

   `GH_OK` → `ACCESS_PATH=gh`.
   No output, `mcp__github__*` tools present → `mcp`: read the PR with them and pass files to the scripts' offline flags (`--pr`, `--fetch`, and `--upsert` need `gh`).
   Neither → terminal contract with `Needs you: GitHub access`; stop.
3. **Ticket.** `node "${TICKET_DIR:-$HOME/.claude/skills/ticket}/scripts/ticket.mjs" --decide --request "<the request>" [--ticket <id|url>] [--unattended]`:

   | Prints | Do |
   | --- | --- |
   | `TICKET: link <id>` | `TICKET=<id>` |
   | `TICKET: search` | `Skill("ticket", "search \"<request>\"")` (add `--unattended` under it): `match <id> — <why>` → `TICKET=<id>`, say why; `none` → create; `ambiguous — <why>` → ask once, or under `--unattended` `TICKET=none` with `Needs you: no ticket — <why>` |
   | `TICKET: ask` | ask once, "Create a ticket for this?": yes → create; no → `TICKET=none` |
   | `TICKET: create` | `Skill("ticket", "create \"<request>\"")`, `TICKET=` its id |
   | `TICKET: skip — <why>` | `TICKET=none`; a `require: ask` skip goes under `Needs you:` (`no ticket — <why>`) |

   A resumed PR keeps the ticket its body links; the script absent or exiting 1 → `TICKET=none` and `Degraded: ticket — <reason>`.
4. **Preflight.** `node "$A/preflight.mjs" --model "<your model id>" --ticket "$TICKET" --task "<request title, ≤ 120 chars>" [--pr <pr-url>]` (drop `--ticket` when `TICKET=none`).
   Print its table and keep its last line, `PREFLIGHT: ok|limited — <n> gaps (…)`, for the first `--record --preflight "<line>"`.
   A `telemetry: ok` row only means `verify/telemetry/verify.yml` names a backend: every run, call that tool once for a span of this repo's services in the last hour, in the named dataset, with a result limit of 1 (a full page can exceed the tool's text budget), even if another step already used it; widen to 24 hours only when that finds none, and retry an error once with the 1-hour window.
   No tool, an error on the retry, or no span in 24 hours → `telemetry` is a gap on the line (`this session's <name> server shows no <repo> telemetry`). **Why:** [`references/design.md` § Preflight](../references/design.md#preflight).
   Decide with the [preflight table](#preflight); [`telemetry.md`](./telemetry.md) lists what you add to the trace preflight starts.
   When the stage will be `build`, run [Before Build](#before-build) next, except under `--from-session`, where no builder starts.

   ```text
   ✗ telemetry: ok (dash0-mcp) → skip the call → PREFLIGHT: ok      # naming a backend is not the backend answering
   ✓ telemetry: ok (dash0-mcp) → one call finds this repo's spans → PREFLIGHT: ok
   ```

5. **Existing PR.** Under `--from-session`, follow [session adoption](./from-session.md) instead of treating the captured goal as a new Build request.
   With a request, the stage is `build`: first check the work is not already done, then skip the rest of this item.
   `gh pr list --repo <owner/repo> --state all --limit 20 --search "<TICKET, else 2–3 keywords of the request>" --json number,title,state,body`; a merged or open PR whose title or body covers the request → start no Build, and end with `Needs you: decide — already covered by <pr-url> (<state>)`.

   ```text
   ✗ request "pressing the Canvas opens it" → Build, while merged #32687 "a click anywhere on a canvas card opens the Canvas" covers it
   ✓ the same request → gh pr list --search AI-3854 → Needs you: decide — already covered by …/pull/32687 (MERGED)
   ```

   With a PR (pass the URL, not a bare number) and a first argument other than `review`:
   1. **Author guard.** `gh pr view <pr-url> --json author -q .author.login` differs from `gh api user -q .login`, and is not in `~/.agents/aw/config.yml` `policies.trusted_bots` → record nothing; terminal contract with `Stage reached: build` and `Needs you: PR by <author>: atelier would merge it; re-run with 'review' to review only (/atelier review <pr-url>)`.
      Never switch to review mode on your own.
   2. `node "$A/atelier.mjs" state --fetch --pr <pr-url> > state.md`, head = `gh pr view <pr-url> --json headRefOid -q .headRefOid`.
      If this invocation answers a scoped risk question, follow [Approval and resume](./flag-policy.md#approval-and-resume) before routing; recording valid acceptance resumes its policy hold without clearing any checks.
      After recording and upserting acceptance, run `cp next.md state.md` so routing reads the accepted state, not the fetched policy hold.
      Then run `node "$A/atelier.mjs" state --next --head <sha> --body-file state.md` (`--retry` only when the user passed `--retry`, `--accept-skip`, or `--merge`).

   | `--next` prints | Do |
   | --- | --- |
   | a stage | run it ([`stages.md`](./stages.md)) |
   | `escalated` | run no stage; `Needs you:` the held reason and `/atelier <pr-url> --retry` ([`state.md` § Hold kinds](./state.md#hold-kinds)) |
   | `stop` (merged) | run [Deliver](./deliver.md#after-the-merge) unless `--no-deliver` |

   A Build `intake:` hold with flag `from-session` → resume Intake and record its skipped baseline with `--from-session`, preserving the adoption journal; never resume the builder for that hold.
   No atelier comment yet → first `node "$A/atelier.mjs" state --resume-step --pr <pr-url> --head <sha> --aw-out aw.txt --handback-out .agent/<branch>/handback.json`:
   - `RESUME: companions`, `sentinel`, `early-gate`, or `record` → resume the [after-Build checklist](./build.md#after-build-returns) at that step with whichever hand-back file was written (`record` is step 6); never run the builder again.
   - `RESUME: none` → record Build `skipped` (reason `existing PR`); `state` refuses it when the builder left `.agent/<branch>/intent.md` for a PR newer than the run journal (then resume the builder per [`build.md`](./build.md)).
     Then run [Intake](./intake.md), then `--next`.

## Preflight

Preflight never blocks on its own; a gap blocks only when it leaves a stated criterion (from the request, brief, or intent region) unprovable.

| Preflight | A stated criterion needs the missing capability | `--accept-gaps` | Do |
| --- | --- | --- | --- |
| `ok` | — | — | run Build |
| `limited` | no | — | run Build; name each gap once under `Degraded:` |
| `limited` | yes: `telemetry:` without `telemetry`, signed-in UI without `sign-in`, rollout without `flag-provider` | no | record no stage; `node "$A/telemetry.mjs" finish --outcome stopped --reason "<gap>"`; `Needs you: <gap> — <its fix> (/atelier setup runs it), or re-run with --accept-gaps` |
| `limited` | yes | yes | run Build; the gap goes into the Build reason and `Needs you:` |

A gap accepted in the committed `.agents/aw/preflight.yml` (a known check with a non-empty reason; [schema](../preflight.schema.json)) is not counted (`PREFLIGHT: ok — 0 gaps; 1 accepted (flag-provider)`) and never goes under `Degraded:`, but still blocks a stated criterion that needs it.

```yaml
# .agents/aw/preflight.yml — committed, written by a human, never by a run
version: 1
accept:
  flag-provider: "no flag system; a human flips flags by hand"
```

These rows decide nothing: a value `unknown (could not parse …)`; `ci-on-draft: no` (Ready undrafts, or holds under `--keep-draft`); `ci: none` (Ready takes it as [no CI](./ready.md#no-ci)).

```text
✗ PREFLIGHT: limited — 1 gap (flag-provider) → stop       # no criterion is about the rollout
✓ PREFLIGHT: limited — 1 gap (telemetry), request "prove the span is emitted", no --accept-gaps → stop, Needs you:
```

## Before Build

Run once, after preflight and before the builder starts, only on a new request (never on a resume that already has a PR).
**Why:** a missing credential or a base-branch failure found in the first minutes costs one stop; found during verification it costs days.

1. **Environment checks.** Map each requested proof to the repo's named `build.before` checks and run `node "$A/atelier.mjs" config --run --at build.before` with `--require <comma-separated names>` for its dependencies only.
   For example, editing through a signed-in preview needs `--require editor-role,provider,browser` when those checks read the effective role, resolve the configured provider, and open the protected page in the verifier's session.
   A token's presence or a login page cannot prove those capabilities.
   If a dependency lacks a check, use the verifier's read-only preflight directly or stop for setup; omit `--require` for work with no such dependencies.
   Keep credentials and probe output private. Act on the `CHECKS:` line:

   | `CHECKS:` | Do |
   | --- | --- |
   | `pass` (also `no checks at build.before`) | continue; each reported fail goes under `Degraded:` |
   | `fail` | record no stage; `node "$A/telemetry.mjs" finish --outcome stopped --reason "<the line>"`; `Needs you: fix-env: <the failing check's reason> — then /atelier <request>` |
   | `human` | record no stage; `Needs you: decide: <the line> — then /atelier <request> --accept-skip <names>` |
   | `hold` | record no stage; `Needs you: nothing — waiting on <the line>`, then re-run |
   | exit 2 | record no stage; `Needs you: fix-env: fix .agents/aw/atelier.yml (<the line>)` |

   Required probes must pass, even if advisory by default; `--accept-skip` clears only unrelated `human` checks, and `--accept-gaps` never clears a `build.before` check.
2. **Baseline.** `node "$A/atelier.mjs" baseline --record --base origin/<default-branch>`; keep its `BASELINE:` line for the Build reason.
   `none` → no baseline configured; `recorded` or `cached` → continue; exit 2 → one `Degraded: baseline — <stderr>` line, and Build still runs.

```text
✗ AWS sign-in fails on day 2 during verification → three stops for the same login
✓ build.before check aws-creds (on_fail: block) fails → Needs you: fix-env: run aws sso login --profile dev — then /atelier <request>
✗ --accept-gaps → skip a failing build.before block check
```
