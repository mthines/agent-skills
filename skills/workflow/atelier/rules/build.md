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
| `aw` | `Skill("aw", "<request>\n\n<build suffix>")` (in Amp: the skill tool with `name: aw` and those `arguments`), always adding `--defer-review-to-ready` (Ready runs `review-loop`) and, under `--unattended`, `--no-confirm` | aw's `AW RUN COMPLETE` block, saved as `aw.txt` |
| `session` | this session builds the change and opens the PR | `node "$A/atelier.mjs" handback --write --adapter session --pr <url> --head <sha> --evidence <kind>=<ref> … --out .agent/<branch>/handback.json` |
| `skill:<name>`, `command:<cmd>` | `Skill("<name>", "<request> <build suffix>")`, or the command in the branch's worktree | as `session`, with `--adapter <builder>` |

Every builder follows the [build suffix](./build-suffix.md).
Before any builder starts, read the fast lane's CI lessons once (`agents/shared/rules/memory-buckets.md` § Fast lane): `node "$(cd -P "$A/../../../.." && pwd)/agents/shared/scripts/lessons.mjs" search --prefix ci --out .agent/atelier-lessons.json`, and add each `- [ci::…]` line it prints to the request under `CI lessons:`; `arm=off` adds nothing.
`--evidence` takes one `<kind>=<ref>` (`review`, `pr`, `proof`) per companion that ran.
For any builder but `aw`, run `node "$A/atelier.mjs" handback --check --file .agent/<branch>/handback.json --pr <url> --head <live head>`; `HANDBACK: invalid` → write it again; then pass `--handback-file .agent/<branch>/handback.json` wherever a step says `--aw-file aw.txt`.
`state.mjs` refuses a hand-back from any builder but the configured one.

## Checklist

Run in order; checkpoint steps 2–4 as each passes, so a resume starts at the next ([Step 0](./step0.md) item 5):

```bash
node "$A/atelier.mjs" state --checkpoint --pr <pr-url> --step <companions|sentinel|early-gate> --head <sha> [--aw-file aw.txt]
```

1. **Hand-back.** Take the PR URL from aw's `AW RUN COMPLETE` block: its `Delivered:` line.
   aw runs in this session, so you print that block at aw's step 8 and save exactly that text as `aw.txt`; it is aw's block only when you ran aw's steps 1–8 through their own `Skill()` calls, and any you did by hand are listed under `Degraded:` as `<skill> skipped (done by hand)`.
   No block, but `.agent/<branch>/intent.md` and an open PR exist → resume once in that worktree with a bare `Skill("aw", "continue")` (no suffix, no `--no-confirm`); never write the block or skip Build as `existing PR`.
   Still no block, no PR URL, or nothing to resume → Build `failed`, reason = its `Needs you:` line, `no AW RUN COMPLETE block after resume`, or `aw left no intent.md or PR to resume`.
   Bind `PR` and its head, then post the state comment before step 2:

   ```bash
   node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" state --init --pr <pr-url> > state.md
   node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" state --upsert --pr <pr-url> --body-file state.md
   ```

2. **Companions.** Run the early gate once (step 4 judges this output), then check the companions in the target checkout (or pass `--repo-dir`):

   ```bash
   node "$A/atelier.mjs" gate --pr <pr-url> --early > gate.json; echo $? > gate.exit
   node "$A/atelier.mjs" state --companions --aw-file aw.txt --pr <pr-url> [--accept-skip <the user's names>]
   ```
   Required: `create-pr`, and, when a criterion needs a running app, `aw-verify`.
   A skipped `review-loop` never holds, because Ready runs `review-loop` on every PR before the merge gate.
   | Line | Do |
   | --- | --- |
   | `COMPANIONS: proceed` | checkpoint `companions` with `--aw-file aw.txt` |
   | `COMPANIONS: repair — repair: create-pr --existing <pr-url>` | `Skill("create-pr", "--existing <pr-url>")`, add `create-pr repaired (body rewritten to contract)` to Build's reason, then checkpoint `companions` |
   | `COMPANIONS: hold — skipped: <names>` | Build `hold`, `Needs you: run <names> on <pr-url>, or re-run /atelier <pr-url> --accept-skip <names>` |

   ```text
   ✗ Degraded: create-pr skipped (opened with gh) → Build hold        # a person is asked to redo a step atelier can run
   ✓ Degraded: create-pr skipped (opened with gh) → COMPANIONS: repair → create-pr --existing <pr-url> → continue
   ✗ Degraded: aw-verify skipped (no stack) → Build proceed           # unproven criteria walk to the merge
   ```

3. **Sentinel.** In the PR's worktree, run the sealed test commands on the head:

   ```bash
   node "${INTENT_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs" --run --pr <pr-url> --head <sha>   # last line: RUN: …
   ```
   Run it from the repo root of the PR's worktree, the directory the sealed commands expect.
   | Line | Do |
   | --- | --- |
   | `RUN: AC-1 pass · …`, or `RUN: nothing to run …` | checkpoint `sentinel` with `--result "<that RUN: line>"`; the script refuses a line with `failing:` |
   | `RUN: … — failing: <ids>` (exit 1) | Build `failed`, reason = that line |
   | stderr (exit 2) | Build `failed`, reason = stderr |

4. **Early gate.** Judge step 2's `gate.json` (contract and proof shape; not CI, not `--proven`); on a resume or a moved head, run the gate again first.
   Exit 0 → checkpoint `early-gate`. Exit 2 → Build `failed`, reason = its stderr.
   Exit 0 with `door.merge: human-required` → continue Ready; request [risk acceptance](./flag-policy.md#approval-and-resume) only after preparation fixes stop moving the head.
   Exit 1 → route by `refused_by`:
   - `contract`: hand the builder the `MERGE_GATE:` and how-to lines; it drafts the contract or marker from measured facts.
   - `proof`: hand the builder the first problem in `proof`; it fixes the build until `intent.mjs --run` passes, and runs aw-verify with `--no-fix` only for a criterion that needs a running app.
   - `rollback`: hand the builder the `MERGE_GATE:` line; it publishes and tests the plan ([`rollback.md`](./rollback.md)) and pushes.
   Rerun `--early` on the new head into `gate.json`; a pass continues; a refusal in a category already repaired once → Build `failed` (proof) or `refuse` (contract), with `--gate-file gate.json`.

   Once the early gate passes, forecast the merge: `node "$A/atelier.mjs" forecast --pr <pr-url>` and keep its `FORECAST:` line.
   It never changes Build's decision: append it to step 6's reason (`; FORECAST: person — …`) and, on `person`, tell the user now, so the review starts while Ready runs ([terminal contract](./terminal-contract.md#needs-you)).
   Exit 2 → one `Degraded: forecast — <stderr>` line.
5. **Repo checks.** `node "$A/atelier.mjs" config --run --at build.after --pr <pr-url>`; `CHECKS: fail`, `human`, or `hold` is Build's decision ([`repo-checks.md`](./repo-checks.md#what-the-result-does)).
6. **Record** Build's decision with `--preflight "<PREFLIGHT line>"` and `--aw-file aw.txt`; run Ready.

## Decide

| Result | Build decision |
| --- | --- |
| PR named, companions ran, were repaired, or were accepted, sentinel, early gate, and `build.after` pass | `proceed` |
| `COMPANIONS: hold` | `hold`, reason `skipped: <names>` |
| no hand-back, failing sentinel, second proof refusal, gate exit 2 | `failed`, reason = that line or the failing IDs |
| a second contract refusal | `refuse`, reason from `--gate-file gate.json` |

A Build that fails before a PR exists records nothing: run `node "$A/telemetry.mjs" finish --stage build --decision failed --reason "<r>"`, and stop.
A resumed Build that bound a PR and ended `refuse` or `failed` starts at step 4 without rebuilding.
A resumed `hold` whose reason starts `skipped:` runs step 2 again: `COMPANIONS: proceed` or `repair` continues as there (a hold recorded before repair existed reaches it now), `--accept-skip` naming every listed companion continues at step 3 (reason `accepted skip: <names> (user)`), and any other line records the same hold.
