---
title: Build — who builds, the after-Build checklist, and Build's decision
impact: HIGH
tags: [atelier, build, adapters, companions, sentinel, early-gate]
---

# After Build returns

Load this file when Build runs or resumes.

## Who builds

`node "$A/atelier.mjs" config --adapters` prints the builder, the verifier, and each one's source; the first source set wins:

1. `adapters.build` in `.agents/aw/atelier.yml` (the repo, which owns every other key).
2. `ATELIER_BUILDER` (the person's Amp setting).
3. `builder:` in `~/.config/atelier/profile.yml` (the person's machine).
4. `aw` when the aw skill is installed, else `session`.

`/atelier init` asks a person for the builder ([`init.md`](./init.md)); never edit the profile for them.
The profile holds only `builder:` (`aw`, `session`, `skill:<name>`, or `command:<cmd>`); any other key prints `CONFIG: invalid`: put it under `Needs you:` and stop.

## Build adapters

| Builder | Build runs | Hand-back |
| --- | --- | --- |
| `aw` | `Skill("aw", "<request>\n\n<build suffix>")`, adding `--no-confirm` under `--unattended` and, under validated `stages.ready.build_review: defer`, `--defer-review-to-ready` | aw's `AW RUN COMPLETE` block, saved as `aw.txt` |
| `session` | this session builds the change and opens the PR | `node "$A/atelier.mjs" handback --write --adapter session --pr <url> --head <sha> --tier <tier> --evidence <kind>=<ref> … --out .agent/<branch>/handback.json` |
| `skill:<name>`, `command:<cmd>` | `Skill("<name>", "<request> <build suffix>")`, or the command in the branch's worktree | as `session`, with `--adapter <builder>` |

Every builder follows the [build suffix](./build-suffix.md).
`--evidence` takes one `<kind>=<ref>` (`review`, `pr`, `quality`, `proof`) per companion that ran.
For any builder but `aw`, run `node "$A/atelier.mjs" handback --check --file .agent/<branch>/handback.json --pr <url> --head <live head>`; `HANDBACK: invalid` → write it again; then pass `--handback-file .agent/<branch>/handback.json` wherever a step says `--aw-file aw.txt`.
`state.mjs` refuses a hand-back from any builder but the configured one.

## Checklist

Run in order; checkpoint steps 2–4 as each passes, so a resume starts at the next ([Step 0](./step0.md) item 7):

```bash
node "$A/atelier.mjs" state --checkpoint --pr <pr-url> --step <companions|sentinel|early-gate> --head <sha> [--aw-file aw.txt]
```

**AW budget (aw builder, Lite and Full).** Before resuming aw or asking it for a repair, read `.agent/<branch>/plan.md` per autonomous-workflow's `rules/attempt-budget.md`.
- Usage unknown, or a new attempt needed with none left → print `BLOCKED: AW budget unknown` or `BLOCKED: AW budget exhausted (<used>/<cap>)`, even when aw has not run this session; put it under `Needs you:` and record Build `hold --kind needs-decision` (no PR: see [Decide](#decide)).
- An unfinished active attempt resumes at the cap through aw; an existing result is closed by aw before any further repair.
- A cap reached after successful work leaves completed proof valid: continue.
- Only aw writes the budget; `--retry` grants no attempts.

1. **Hand-back.** Take the PR URL from aw's `AW RUN COMPLETE` block: its `Delivered:` line or the one-line form (`AW RUN COMPLETE — Lite, PR <url>, …`).
   No block, but `.agent/<branch>/plan.md` and an open PR exist → resume once in that worktree with a bare `Skill("aw", "continue")` (no suffix, no `--no-confirm`); never write the block or skip Build as `existing PR`.
   Still no block, no PR URL, or nothing to resume → Build `failed`, reason = its `Needs you:` line, `no AW RUN COMPLETE block after resume`, or `aw left no plan.md or PR to resume`.
   Bind `PR` and its head, then post the state comment before step 2:

   ```bash
   node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" state --init --pr <pr-url> > state.md
   node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" state --upsert --pr <pr-url> --body-file state.md
   ```

2. **Companions.** Run the early gate once (step 4 judges this output), then check the companions in the target checkout (or pass `--repo-dir`):

   ```bash
   node "$A/atelier.mjs" gate --pr <pr-url> --early > gate.json; echo $? > gate.exit
   node "$A/atelier.mjs" state --companions --aw-file aw.txt [--accept-skip <the user's names>]
   ```
   Required: `review-loop` and `create-pr` on every tier; `quality-pass` and the verifier run (`verify-env.mjs --tier` names it) on Lite and Full.
   Under `stages.ready.build_review: defer`, the entry `review-loop deferred to external Ready review` satisfies the review companion.
   `COMPANIONS: proceed` → checkpoint `companions` with `--aw-file aw.txt`; `COMPANIONS: hold — skipped: <names>` → Build `hold`, `Needs you: run <names> on <pr-url>, or re-run /atelier <pr-url> --accept-skip <names>`.

   ```text
   ✗ Degraded: review-loop skipped (context budget) → Build proceed      # an unreviewed PR walks to the merge
   ✓ Degraded: review-loop skipped (context budget) → Build hold "skipped: review-loop"
   ```

3. **Sentinel.** Only when `.agent/<branch>/checks.yaml` exists (Full); else checkpoint `sentinel`. In the PR's worktree:

   ```bash
   AW_SKILL_DIR="${AW_SKILL_DIR:-$HOME/.claude/skills/autonomous-workflow}"; D=".agent/$(git branch --show-current)"
   node "$AW_SKILL_DIR/scripts/run-checks.mjs" "$D/checks.yaml" --no-write | tail -1
   node "$AW_SKILL_DIR/scripts/run-checks.mjs" "$D/checks.yaml" --statuses
   ```
   | Sentinel | Do |
   | --- | --- |
   | `CHECKS M/M PASS` | checkpoint `sentinel` |
   | `CHECKS p/M FAIL: <ids>`, every id `unsatisfiable` | continue; carry each id into the Build reason and `Needs you:` (`AC-4 unsatisfiable: <why>`) |
   | any other `FAIL` | Build `failed`, reason = the sentinel line |

4. **Early gate.** Judge step 2's `gate.json` (contract and proof shape; not CI, not `--proven`); on a resume or a moved head, run the gate again first.
   Exit 0 → checkpoint `early-gate`. Exit 2 → Build `failed`, reason = its stderr.
   Exit 1 → read the AW budget first, then route by `refused_by`:
   - `contract`: hand the builder the `MERGE_GATE:` and how-to lines; it drafts the contract or marker from measured facts.
   - `proof`: hand the builder the first problem in `proof`; aw admits the work and runs the verifier with `--no-fix` for evidence.
   Rerun `--early` on the new head into `gate.json`; a pass continues; a refusal in a category already repaired once → Build `failed` (proof) or `refuse` (contract), with `--gate-file gate.json`.

   Once the early gate passes, forecast the merge: `node "$A/atelier.mjs" forecast --pr <pr-url>` and keep its `FORECAST:` line.
   It never changes Build's decision: append it to step 6's reason (`; FORECAST: person — …`) and, on `person`, tell the user now, so the review starts while Ready runs ([terminal contract](./terminal-contract.md#needs-you)).
   Exit 2 → one `Degraded: forecast — <stderr>` line.
5. **Repo checks.** `node "$A/atelier.mjs" config --run --at build.after --pr <pr-url>`; `CHECKS: fail`, `human`, or `hold` is Build's decision ([`repo-checks.md`](./repo-checks.md#what-the-result-does)).
6. **Record** Build's decision with `--preflight "<PREFLIGHT line>"` and `--aw-file aw.txt` (its tier sizes [Ready's proof](./ready.md#proof)); write the bus event with `gate.json`'s `user_visible` and `has_flag_contract`; run Ready.

## Decide

| Result | Build decision |
| --- | --- |
| PR named, companions ran or accepted, sentinel, early gate, and `build.after` pass | `proceed` |
| `COMPANIONS: hold` | `hold`, reason `skipped: <names>` |
| a `BLOCKED: AW budget …` line | `hold --kind needs-decision`, reason = that line |
| no hand-back, failing sentinel, second proof refusal, gate exit 2 | `failed`, reason = that line or the failing IDs |
| a second contract refusal | `refuse`, reason from `--gate-file gate.json` |

A Build that fails before a PR exists records nothing: write the bus event, run `node "$A/telemetry.mjs" finish --stage build --decision failed --reason "<r>"`, and stop.
A resumed Build that bound a PR and ended `refuse` or `failed` starts at step 4 without rebuilding.
A resumed `hold` whose reason starts `skipped:` continues at step 3 only when `--accept-skip` names every listed companion (reason `accepted skip: <names> (user)`); otherwise record the same hold.
