---
title: Build — the after-Build checklist (hand-back, companions, sentinel, early gate, record)
impact: HIGH
tags: [atelier, build, aw, companions, sentinel, early-gate]
---

# After Build returns

## Build adapters

`node "$A/atelier.mjs" config --adapters` names the builder: `adapters.build` in `.agents/aw/atelier.yml`, else the person's builder ([`profiles.md`](./profiles.md)), else `aw` when the aw skill is installed, else `session`.
The checklist below judges the builder's hand-back, never the builder: aw's own `AW RUN COMPLETE` block, or `.agent/<branch>/handback.json` from any other builder:

| Builder | Build runs | Hand-back |
| --- | --- | --- |
| `aw` | `Skill("aw", "<request> <build suffix>")`, as [`stages.md`](./stages.md) says | aw's block saved as `aw.txt`, passed as `--aw-file aw.txt` below |
| `session` | this session builds the change and opens the PR, following the build suffix | `node "$A/atelier.mjs" handback --write --adapter session --pr <url> --head <sha> --tier <tier> --evidence <kind>=<ref> … --out .agent/<branch>/handback.json` |
| `skill:<name>` | `Skill("<name>", "<request> <build suffix>")` | as `session`, with `--adapter skill:<name>` |
| `command:<cmd>` | the command, in the branch's worktree | as `session`, with `--adapter command:<cmd>` |

`--evidence` takes one `<kind>=<ref>` per companion that ran: `review` (review-loop), `pr` (create-pr), `quality` (quality pass, Lite and Full), `proof` (the verifier, Lite and Full).
A ref is a file path, a check name, or a link a reader can open; a kind with no real ref is left out, so the companions check holds on it.
For any builder but `aw`, first run `node "$A/atelier.mjs" handback --check --file .agent/<branch>/handback.json --pr <url> --head <live head>`: `HANDBACK: invalid` (another PR, or a head the builder pushed past) → write it again on the live head before anything else.
Then pass `--handback-file .agent/<branch>/handback.json` wherever the steps below say `--aw-file aw.txt`: `--companions`, `--checkpoint --step companions`, and the Build `--record`.
`state.mjs` refuses a hand-back from any builder other than the configured one.

```text
✗ adapters.build is aw → build in the session → handback.mjs --write --adapter session → record proceed   # refused: this repo builds with aw
✓ adapters.build is session → build here → handback.mjs --write --adapter session --evidence review=.agent/b/findings.jsonl … → --companions --handback-file … → record proceed
```

## Checklist

`aw` can run for hours in this context; do these in order before anything else, and re-read this section when unsure where the run is:

Before resuming AW or requesting a Build repair, read its current `.agent/{branch}/plan.md` checkpoint using `autonomous-workflow`'s `rules/attempt-budget.md`.
AW alone writes the budget; do not copy a counter into Atelier state, reset it, or treat `--retry` as extra allowance.
For Lite/Full, if that read shows unknown usage, or a new attempt is needed with no allowance remaining, print the rule's `BLOCKED: AW budget unknown` or `BLOCKED: AW budget exhausted (<used>/<cap>)` line even when AW has not been invoked in this session.
An unfinished active attempt may resume at the cap through AW; an existing result must be closed by AW before any further repair is admitted.
On either blocker, whether read here or reported by AW, carry the line into `Needs you:` and record Build `hold --kind needs-decision` when a PR exists; before a PR exists, use the existing pre-PR failure path.
Otherwise continue the checklist; reaching the cap after successful work does not itself invalidate completed proof.

```text
Wrong: AW exhausted 12/12 → Atelier re-enters Build with a new allowance.
Right: AW exhausted 12/12 → read plan.md → hold needs-decision → ask for additional attempts.
```

Checkpoint each of steps 2–4 the moment it passes, so a run that dies here resumes at the next step instead of rebuilding (`--resume-step`, [Step 0](./step0.md) item 7):

```bash
node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" state --checkpoint --pr <pr-url> --step <companions|sentinel|early-gate> --head <sha> [--aw-file aw.txt]   # companions stores aw.txt
```

```text
✗ session ends after the sentinel → /atelier <pr-url> → Build skipped (existing PR) → the early gate never ran
✓ session ends after the sentinel → /atelier <pr-url> → RESUME: early-gate → run step 4, then record
```

1. **Hand-back.** Find aw's terminal block, the hand-back marker `AW RUN COMPLETE`.
   Take the PR URL from the block's `Delivered:` line, or from the one-line form Micro and Lite may print (`AW RUN COMPLETE — Lite, PR <url>, …`).
   No block, but `aw` left `.agent/{branch}/plan.md` in the branch's worktree and the branch has an open PR → Build never left `aw`: resume it once, in that worktree, with a bare `Skill("aw", "continue")`. `aw` picks up its own `plan.md` and open PR, finishes the steps it skipped, and prints the block. The resume carries no build suffix and no `--no-confirm`: the suffix would stop `aw` reading `continue` as a continuation phrase, its brief already holds the suffix's decisions, and a resume asks no Phase 0 question. Never hand-record the Build, never write the block yourself, and never skip Build as `existing PR`.
   No `plan.md` or no open PR, still no block after that one resume, or a block with no PR URL in either form → Build `failed`, reason = its `Needs you:` line (or `no AW RUN COMPLETE block after resume`, or `aw left no plan.md or PR to resume`); bind `PR` and its head sha otherwise.

   ```text
   ✗ aw opened the PR but printed no block → record Build failed, or do Ready by hand        # the flow stops, or leaves aw
   ✓ aw opened the PR but printed no block → Skill("aw", "continue") in its worktree → block → continue the checklist
   ```
   A fresh PR has no atelier comment yet: post the placeholder now, before step 2 starts, not at step 5's `--record` — the whole point of `--init` is that the comment exists the instant the PR does, never 900 messages into the checklist below:

   ```bash
   node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" state --init --pr <pr-url> > state.md
   node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/atelier.mjs" state --upsert --pr <pr-url> --body-file state.md
   ```

   ```text
   ✗ Hand-back → Companions → Sentinel → Early gate → Record (first comment write)   # the PR sat with no atelier comment through the whole checklist
   ✓ Hand-back, bind PR → state.mjs --init → --upsert → Companions → Sentinel → Early gate → Record (rewrites the same comment)
   ```
2. **Companions.** Save aw's hand-back block to `aw.txt`, run the early gate once (step 4 judges the same output and exit code), then check the companions:

   ```bash
   A="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts"
   node "$A/atelier.mjs" gate --pr <pr-url> --early > gate.json; echo $? > gate.exit
   node "$A/atelier.mjs" state --companions --aw-file aw.txt [--accept-skip <the user's names>]
   ```

   `COMPANIONS: proceed` → checkpoint `companions` (with `--aw-file aw.txt`) and continue; `COMPANIONS: hold — skipped: <names>` → Build `hold` with that reason, and `Needs you: run <names> on <pr-url>, or re-run /atelier <pr-url> --accept-skip <names>`.
   When the repo sets `stages.ready.build_review: defer`, the exact hand-back entry `review-loop deferred to external Ready review` satisfies the Build review companion. Run the companion check in the target checkout (or pass `--repo-dir`).

   Otherwise required: `review-loop` and `create-pr` on every tier, plus `quality-pass` on Lite and Full, plus `aw-verify` on every Lite or Full diff (the run `verify-env.mjs --tier` names: the local stack, the preview, or checks only).

   ```text
   ✗ Degraded: review-loop skipped (context budget) → Build proceed     # an unreviewed PR walks to the merge
   ✓ Degraded: review-loop skipped (context budget) → Build hold "skipped: review-loop"
   ```

3. **Sentinel.** In the PR branch's worktree (`git worktree list` names it), when `.agent/<branch>/checks.yaml` exists (Full tier), run the checks fresh; Micro and Lite have none: checkpoint `sentinel` and skip this:

   ```bash
   AW_SKILL_DIR="${AW_SKILL_DIR:-$HOME/.claude/skills/autonomous-workflow}"
   D=".agent/$(git branch --show-current)"
   node "$AW_SKILL_DIR/scripts/run-checks.mjs" "$D/checks.yaml" --no-write | tail -1    # the sentinel
   node "$AW_SKILL_DIR/scripts/run-checks.mjs" "$D/checks.yaml" --statuses              # each check's stored status
   ```

   | Sentinel | Build |
   | --- | --- |
   | `CHECKS M/M PASS` | checkpoint `sentinel`; continue |
   | `CHECKS p/M FAIL: <ids>`, every listed id `unsatisfiable` in `--statuses` | continue; carry each id into the final `Needs you:` (`AC-4 unsatisfiable: <why>`) and into the Build reason |
   | any other `FAIL` | `failed`, reason = the sentinel line |

4. **Early gate.** Judge step 2's `merge-gate.mjs --early` result: the contract, and a verify report in its template shape; not CI (a fresh draft has none yet) and not `--proven` (Ready decides the verdict on its final head).
   On a resumed Build, or when the head moved since step 2, run that gate command again first.
   Exit 0 → checkpoint `early-gate`; continue.
   Exit 1 → route by the current JSON's `refused_by`. Read the attempt checkpoint **before either repair**. An exhausted or unknown budget is Build `hold` with AW's budget line and the request for an explicit allowance. A continuation waiver for a red suite leaves the result red and grants no additional attempts.
   - `contract`: send AW the current `MERGE_GATE:` reason and how-to lines. Have it draft the contract or marker from measured facts. UI line counts and review summaries cannot supply a gate reason.
   - `proof`: send AW the first shape problem in `proof`. AW owns repair admission and invokes `aw-verify run preview|checks <pr-url> --no-fix` for evidence. A report-only audit finding belongs to Ready's review and proven-verdict checks once Build's checks pass. Respect any user-imposed report-only restriction.
   With a builder other than `aw`, there is no AW budget or admission: the builder repairs the contract or the intent region itself, once, then the same rerun and terminal rule apply.
   After an admitted repair, rerun `--early` for the resulting head, saving stdout to `gate.json`. A pass continues the checklist. If fixing the contract exposes a missing proof section (or vice versa), route that problem through its own repair once within the same AW budget. A repeated refusal in a previously attempted category is terminal: record Build `failed` for proof or `refuse` for contract with `--gate-file gate.json`. The recorder takes the reason from that file. Keep waived results and other findings in the hand-back.
   Exit 2 → Build `failed`, reason = its stderr.

   ```text
   ✗ early gate --contract-only passes a PR with no verify report → 5 h later, Ready fails "no intent region"
   ✗ resumed Build → refused_by proof → aw-verify fixes directly despite 30/30 with no active attempt.
   ✓ resumed Build → refused_by proof → read 30/30, no active attempt → BLOCKED → hold needs-decision.
   ✓ early gate --early → refused_by proof → AW admits proof work → aw-verify --no-fix → AW admits any repair → gate passes → Ready.
   ```
5. **Repo checks.** Run `config.mjs --run --at build.after --pr <pr-url>` and act on its `CHECKS:` line ([`rules/repo-checks.md`](./repo-checks.md#what-the-result-does)); `fail`, `human` or `hold` is Build's decision.
6. **Record** Build `proceed` (or the decision above) on the PR, passing `--preflight "<PREFLIGHT line>"` and the same `--aw-file aw.txt` step 2 wrote (`state.mjs` reads aw's tier off it and stores it on the entry, so Ready's proof step can size itself to it — [`rules/stage-1-ready.md` § Proof](./stage-1-ready.md#proof)), write the bus event with this gate JSON's `user_visible` and `has_flag_contract`, then run Ready.

A resumed `build` on a PR that exists (the state comment shows Build `refuse` or `failed` after a PR URL was bound) starts at step 4 without rebuilding; a proof or contract repair still goes through the checkpoint read and AW admission above.
A resumed Build `hold` whose reason starts `skipped:` continues at step 3 only when the user's `--accept-skip` names every listed companion (reason `accepted skip: <names> (user)`); otherwise it records the same hold again.
