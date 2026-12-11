---
title: Verification — who proves the criteria, and how the proof is judged
impact: HIGH
tags: [atelier, verification, proof, adapters]
---

# Verification

Load this file whenever a run proves acceptance criteria: Ready's [proof](./ready.md#proof), the early gate after Build, and [`/atelier review`](./review.md).
The verifier is configuration; `prove.mjs` is the one judge, and the merge gate runs the same code.

## Who verifies

`node "$A/atelier.mjs" config --adapters` prints the verifier: `adapters.verify` in `.agents/aw/atelier.yml`, else `aw-verify` when that skill is installed, else `none`.

| `adapters.verify` | Run it | The proof lives in |
| --- | --- | --- |
| `aw-verify` | [Routing by environment](#routing-by-environment), then `Skill("aw-verify", "run <checks\|local\|preview> <pr-url>")` | its verify report |
| `command:<cmd>` | `node "$A/atelier.mjs" prove --run --pr <pr-url> --head <sha> [--only <ids>]`: runs `<cmd>` once per criterion with `INTENT_AC`, `INTENT_PROOF`, `INTENT_KIND`, `INTENT_TARGET`, and `INTENT_HEAD` set; exit 0 pass, 1 fail, anything else the verifier failing | rows in the PR body's `<!-- intent-report:v1 -->` region |
| `none` | nothing to run: every criterion needs a person | `prove --human` rows |

A `proof: human` criterion takes only a person's word, whatever the verifier.
A revert PR's criterion is proven by git with `prove --revert <merged sha>` under any verifier ([`revert.md`](./revert.md#revert-lane)); `prove --check` compares the diffs again, so a hand-edited row never passes.
`prove --run` exits 2 under `aw-verify`, which writes its own report.

## Is proof required

`node "$A/atelier.mjs" gate --pr <pr-url> --contract-only` prints JSON with `proof_required`.
It is `true` when `.agents/aw/environments.yml` exists, `adapters.verify` names a verifier other than `aw-verify`, or `stages.ready.proof: always` (legacy: `.agents/aw/merge.yml` `stage_requirements.proof`); `stages.ready.proof: never` turns it off.
`false` → run no verifier, write no criteria, and report the proof as `not run — not configured for this repo`, never `hold` or `failed`.

## Prove

1. Check: `node "$A/atelier.mjs" prove --check --pr <pr-url> --head <sha> [--ui] [--browser]`.
   Pass `--ui` when the gate's `user_visible` is `true`, and `--browser` when the route is `preview`.
2. `PROOF: ok` → done.
3. Otherwise run the verifier once ([Who verifies](#who-verifies)), then check again.
4. Act on the last line:

| Last line | Exit | Do |
| --- | --- | --- |
| `PROOF: ok — <n> criteria proven` | 0 | continue |
| `PROOF: fail — <AC-n> failed` | 1 | pass the line to [`atelier.mjs next --failure-line`](./loops.md#ask-the-driver); it loops to Build (`verify.fail`) |
| `PROOF: incomplete — <first problem>` | 1 | pass the line to `next --failure-line`; it stops for a decision: the verifier left no proof |
| `PROOF: human — AC-3[, AC-4]` | 3 | hold, reason = that line; `Needs you:` what each criterion asks, then `prove --human`, then `/atelier <pr-url>` |
| stderr | 2 | `failed`, reason = stderr |

Record a person's word with `node "$A/atelier.mjs" prove --human <AC-n> --by <who> --head <sha> --pr <pr-url>`.
Run it only on the user's own word in this conversation, naming them in `--by`; never for a criterion you checked yourself.
Never write a report, a row, or a tick by hand: the gate refuses a row whose evidence is not the configured command's or a person's.
"Ship it" never waives, shortens, or replaces this step ([Hard rules](../SKILL.md#hard-rules)).

```text
✗ verify: command:pnpm ac → hand-write "- AC-1 pass @<sha> — run: pnpm ac exit 0"   # PROOF: incomplete
✓ verify: command:pnpm ac → prove --run → prove --check → PROOF: ok
```

## Re-prove after a loop

After a loop pushes commits, run `node "${INTENT_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs" --affected --since <head the proof ran on> --failed <failed ids> --pr <pr-url>`.
`AFFECTED: <ids>` → prove only those (`command:` takes them as `--only <ids>`); `AFFECTED: all` → prove every criterion; `AFFECTED: none` → the existing verdicts stand.

## Routing by environment

This section applies only when `adapters.verify` is `aw-verify`.

1. Tier: `node "$A/atelier.mjs" state --build-tier --body-file state.md`.
   `TIER: Micro` → mode `checks`, whatever a `verify:` path rule says; skip to step 4.
2. UI: `node "${UI_VERIFY_DIR:-$HOME/.claude/skills/ui-verify}/scripts/is-ui-diff.mjs" --base origin/<base> [--surface-json '<.agents/aw/ui.yml surface as JSON>']` prints `UI_DIFF: yes|no`.
3. Route, from the PR's checkout:

```bash
node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/verify-env.mjs" --base origin/<base> --ui-diff <yes|no>   # last line: VERIFY_ENV: …
```

4. Map `VERIFY_ENV` to the mode: `preview` → `preview`, and add `--browser` to the check; `local` → `local`; `checks`, or `none` on a non-UI diff → `checks`; `none` on a UI diff → `preview`.
   Then `Skill("aw-verify", "run <mode> <pr-url>")`; in review mode append `--no-fix`.
5. `LOGIN: no-hook` or `LOGIN: failed` → hold, reason `proof: sign-in — <its line>`, `Needs you:` the `!` command it prints; never ask for credentials.
6. No preview environment or browser → run `Skill("aw-verify", "setup")` in this session first; only when setup fails, hold `--kind blocked-env`.

In Build, set `AW_VERIFY_ROUTER` to `verify-env.mjs`'s absolute path, persist it in the brief, and restore it on resume.
In review mode, run `Skill("aw-verify", "intent <pr-url>")` first; this call is the yes to posting on another author's PR, and `INTENT: diff only` rows carry `derived from the diff — author please confirm`.

### Guidance-only diffs

The router routes a nonempty diff made only of prose paths (root README, CONTRIBUTING, CHANGELOG, AGENTS, or CLAUDE Markdown; Markdown under `docs/`; review lenses; agent rules; skill instructions, rules, or references; plus CODEOWNERS) to `VERIFY_RUN: checks before-pr`.
An explicit `verify.rules` match, a UI classification, and any mixed diff keep the repository route.
Checks mode is focused proof, not none: check changed facts, links, and commands against their source; exercise loaders, fixtures, and changed scripts; report model behaviour as untested unless an approved eval ran.
Report browser and product telemetry as `not applicable: documentation/guidance-only diff`.

```text
✗ review-lens Markdown → repository default local → boot the product stack
✓ review-lens Markdown → checks → exercise the lens loader → proven report
✗ Markdown plus a script → guidance-only → skip the script
```
