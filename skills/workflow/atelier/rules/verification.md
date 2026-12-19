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
| `aw-verify` | `node "$A/atelier.mjs" prove --run --pr <pr-url> --head <sha>` for the rows that carry a sealed command; then, when a criterion needs a running app, [Routing by environment](#routing-by-environment) | `intent-report:v1` rows for the commands, aw-verify's verify report for the rest |
| `command:<cmd>` | `node "$A/atelier.mjs" prove --run --pr <pr-url> --head <sha> [--only <ids>]`: runs `<cmd>` once per criterion with `INTENT_AC`, `INTENT_PROOF`, `INTENT_KIND`, `INTENT_TARGET`, and `INTENT_HEAD` set; exit 0 pass, 1 fail, anything else the verifier failing | rows in the PR body's `<!-- intent-report:v1 -->` region |
| `none` | nothing to run: every criterion needs a person | `prove --human` rows |

A `proof: human` criterion takes only a person's word, whatever the verifier.
A revert PR's criterion is proven by git with `prove --revert <merged sha>` under any verifier ([`revert.md`](./revert.md#revert-lane)); `prove --check` compares the diffs again, so a hand-edited row never passes.
Under `aw-verify`, `prove --run` runs only the rows with a sealed command and exits 2 when no row has one.

## Is proof required

`node "$A/atelier.mjs" gate --pr <pr-url> --contract-only` prints JSON with `proof_required`.
It is `true` when `.agents/aw/environments.yml` exists, `adapters.verify` names a verifier other than `aw-verify`, or `stages.ready.proof: always` (legacy: `.agents/aw/merge.yml` `stage_requirements.proof`); `stages.ready.proof: never` turns it off.
`false` → run no verifier, write no criteria, and report the proof as `not run — not configured for this repo`, never `hold` or `failed`.

### Exempt kinds

A PR whose every changed file is a kind of change CI already proves needs no sealed criteria: the gate prints `proof_exempt: <kind>` and `proof: not required (<kind>: CI proves it)`, and Ready records proof `not_required`.

| Kind | Paths | Source |
| --- | --- | --- |
| `docs` | `docs/**/*.md`, `docs/**/*.mdx`, `docs/**/*.png`, `docs/**/*.svg`, `**/README.md`, `**/CHANGELOG.md`, `LICENSE*` | built-in |
| `ci-config` | `.github/**`, lint and format config | built-in |
| any | `stages.ready.proof_exempt: [{ kind, paths, why }]` in `.agents/aw/atelier.yml` | the repo |

- Built-ins never match an agent instruction file (`AGENTS.md`, `CLAUDE.md`, `SKILL.md`, `REVIEW.md`, `.agents/**`, `.claude/**`, `.cursor/**`, `.github/copilot-instructions.md`, `.github/{instructions,prompts,agents,chatmodes}/**`); a repo kind may.
- A repo kind's `why` names the CI check that proves it; add a kind only when that check exercises the files' behaviour, never when it only lints them.
- One file outside every kind, a one-way door, or `stages.ready.proof: always` → proof is required as usual.

```text
✓ docs/guide.md, README.md, CI green, no criteria → MERGE_GATE: pass … proof not required (docs: CI proves it)
✗ docs/guide.md, src/lib/math.ts, no criteria     → MERGE_GATE: refuse — no proof the criteria hold …
```

## Prove

1. Check: `node "$A/atelier.mjs" prove --check --pr <pr-url> --head <sha> [--ui] [--browser]`.
   Pass `--ui` when the gate's `user_visible` is `true`, `--browser` when the route is `preview`, and `--media` when the gate's `media_required` is `true`.
2. `PROOF: ok` → done.
3. Otherwise run the verifier once ([Who verifies](#who-verifies)), then check again; a problem that names only a rendering file's media runs `Skill("aw-verify", "media <pr-url>")` ([Media](#media)) in its place.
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

## A report on an older commit

A proof report names the commit it ran on and carries to a newer head for every criterion whose files the diff since then left alone.
`prove --check` passes an `affectedSince` callback (intent's `affected()` over the sealed criteria and `git diff <report sha>..<head>`) to aw-verify's proof checks, as the `command:` verifier already does per row.
A problem that names criteria (`… since then AC-2 b/y.ts changed: re-verify AC-2 on the head <sha>`) → re-run the verifier for those only; `every criterion needs re-verifying` → re-run all; no checkout to diff → the report is refused, so run from the PR's checkout.

```text
✗ report at abc1234, head def5678 touched only docs/ owned by AC-3 → re-verify every criterion
✓ the same → PROOF: incomplete — … re-verify AC-3 on the head def5678 → aw-verify for AC-3 → PROOF: ok
```

## Media

`gate` prints `media_required`: `true` when the diff changes a rendering file in the UI surface (aw-verify's `rules/media-evidence.md`), whatever the criteria's proof methods are.
Under `aw-verify`, `prove --check --media` then also refuses a verify report with no screenshot, no recording, and no `media: not needed — <reason>` line; a failed upload is such a report.
The refusal is `PROOF: incomplete — the diff changes a rendering file …`: run `Skill("aw-verify", "media <pr-url>")` once, then check again; never write the line yourself for a change a person can see.

```text
✗ every criterion is a sealed test → PROOF: ok, no screenshot, merge
✓ every criterion is a sealed test, media_required: true → aw-verify media → screenshots in the report → PROOF: ok
```

## Re-prove after a loop

Use one verifier writer per PR across Build and Ready. Join an active run before reading its report; never start competing report updates.
After a loop pushes commits, run `node "${INTENT_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs" --affected --since <head the proof ran on> --failed <failed ids> --pr <pr-url>`.
`AFFECTED: <ids>` → prove only those (`command:` takes them as `--only <ids>`); `AFFECTED: all` → prove every criterion; `AFFECTED: none` → the existing verdicts stand.
Include any `REPROVE:` IDs from `prove --check` and recapture their stale media. Preserve original capture SHAs on unaffected items.
For a subset of sealed commands, use `prove --run --only AC-2` and check the complete report again; never replace the full proof view with a partial `--results-out` file.
For runtime proof, give the verifier the selected IDs and merge the fresh evidence into the complete report before publishing. If the original evidence or its impact cannot be established, rerun all.

## Routing by environment

This section applies only when `adapters.verify` is `aw-verify` and `node "${INTENT_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs" --check --pr <pr-url>` names a criterion that needs a runtime (`r need a runtime: <ids>`).
With none, the sealed commands are the whole proof: run no stack and no browser, and in place of `prove --run` run them so the PR's proof view is rendered from the same run, on every head Ready proves:

```bash
node "${INTENT_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs" --run --write --head <sha> --pr <pr-url> --results-out .agent/atelier/results.json --built-with atelier
gh pr view <pr-url> --json body -q .body > .agent/atelier/body.md
node "${AW_VERIFY_DIR:-$HOME/.claude/skills/aw-verify}/scripts/verify-comment.mjs" --pr <pr-url> --results .agent/atelier/results.json --from-intent .agent/atelier/body.md
```

1. Route, from the PR's checkout:

```bash
node "${AW_VERIFY_DIR:-$HOME/.claude/skills/aw-verify}/scripts/verify-env.mjs" --base origin/<base> --runtime yes   # last line: VERIFY_RUN: …
```

2. Act on the line: `local …` → `Skill("aw-verify", "run local <pr-url> --built-with atelier")`; `preview …` → `Skill("aw-verify", "run preview <pr-url> --built-with atelier")`, and add `--browser` to the check; `blocked …` → run `Skill("aw-verify", "setup")` in this session once, then route again; still `blocked` → hold `--kind blocked-env`.
   In review mode append `--no-fix`.
3. `LOGIN: failed` → hold, reason `proof: sign-in — <its line>`, `Needs you:` the `!` command it prints; never ask for credentials.

In review mode, run `Skill("aw-verify", "intent <pr-url>")` first; this call is the yes to posting on another author's PR, and `INTENT: derived` rows carry `derived — author please confirm`.

```text
✗ README-only diff, test rows only → boot the local stack                      # nothing needs a running app
✓ README-only diff, test rows only → prove --run → prove --check → PROOF: ok
✗ ui criterion, no environments.yml → downgrade to the test rows              # an unproven ui criterion
✓ ui criterion, no environments.yml → VERIFY_RUN: blocked → setup → route again
```
