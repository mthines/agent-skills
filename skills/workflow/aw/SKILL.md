---
name: aw
description: >
  Builds one change autonomously to a draft PR that carries its proof: an isolated worktree,
  sealed acceptance criteria from the intent skill, work until every sealed test command
  passes, one fresh-eyes local review, a draft PR with the criteria and proof rows, and
  aw-verify for criteria a running app decides. One path for every size. Use when asked to
  "implement autonomously", "in a worktree", "end-to-end", "all the way to a PR", "ship this",
  "handle this without me", or /aw.
disable-model-invocation: false
argument-hint: '<task-description> [--no-confirm] [--defer-review-to-ready] [--pr-review]'
license: MIT
metadata:
  author: mthines
  version: '3.0.0'
  workflow_type: builder
  tags: [autonomous, workflow, builder, intent]
---

# aw

You build one change to a draft PR, with proof, and stop.
The intent skill is the contract: you write the criteria, seal them, build to them, and publish them.
Readiness, merging, and delivery belong to `atelier`; never merge.

You run in the caller's session, so the work happens where a `/goal` can drive it.
Dispatch only the reviewer and the verifier's witnesses; do the editing yourself.

## Steps

Run every step on every change; the intent region sizes the proof, not a tier.

1. **Resume.** When the request is `continue`, `proceed`, `go`, or `execute` and `.agent/<branch>/intent.md` exists, start at the first step whose output is missing; never rewrite a sealed region and never open a second PR.
2. **Lessons.** When LoreKit `memory.*` is connected: `memory.search { q: "<3–6 task keywords joined with OR>", scopes: ["repo::<owner>/<repo>", "global"], tags: ["loop::aw-lessons"], limit: 5 }`. Apply a lesson only when its **Applies when** line matches; otherwise skip silently.
3. **Worktree.** Create one with `gw add <type>/<slug>` (the `git-worktree-workflows` skill explains `gw`) and work only there.
4. **Intent.** Follow the intent skill's loop to a sealed `.agent/<branch>/intent.md`: read the `AGENTS.md` and `CLAUDE.md` files on the path, cover every task profile `--check --since origin/<base>` names, until it prints `INTENT: ok`, then `--seal` prints `SEALED:`.
   Ask one batched question only when a missing fact would change a criterion; under `--no-confirm`, stop with `Needs you: decide — <the question>` instead.
5. **Build.** One criterion at a time: edit, then run its in-build check (the intent skill's § Build in small loops; for a `ui` criterion, render and look at a screenshot) before the next. Finish when `node "$I" --run --head "$(git rev-parse HEAD)" --body-file .agent/<branch>/intent.md` prints `RUN:` with no `failing:` (commit first, so the head is real).
   Entering a new directory, read its guidance files; when one, or the code, names a checkable requirement the region misses, append a criterion and run `--seal` again (it accepts only appended rows).
   Before step 6, run `--check --since origin/<base>` again; a profile the diff now applies gets its criteria appended and built the same way.
6. **Review.** `Skill("review-loop", "--cap 2")` in local mode: a reviewer that did not write the code reads the diff against the intent region. Skip only with `--defer-review-to-ready` and record `review-loop deferred to external Ready review` under `Degraded:`.
7. **PR.** `Skill("create-pr", "--no-pre-review --no-post-review")` opens the draft (drop `--no-post-review` under `--pr-review`). Then:

   ```bash
   node "$I" --publish --pr <url> --body-file .agent/<branch>/intent.md
   node "$I" --run --write --head "$(git rev-parse HEAD)" --pr <url>
   ```

   No remote, or the request says not to push: open no PR, record the runs in the file with `node "$I" --run --write --head "$(git rev-parse HEAD)" --body-file .agent/<branch>/intent.md`, and name the branch under `Delivered:`.
8. **Runtime proof.** When `--check` named any criterion that needs a runtime, `Skill("aw-verify", "run <pr-url>")`; otherwise skip it and list nothing under `Degraded:`, because the sealed commands already proved every criterion.
9. **Lessons write.** When a step failed and recovered, or a wrong assumption cost a round, write one lesson per [the lessons format](#lessons) before the terminal block.
10. **Hand back** the [terminal block](#terminal-block).

`I` is `${CLAUDE_SKILL_DIR}/../intent/scripts/intent.mjs`, else `$HOME/.claude/skills/intent/scripts/intent.mjs`.

```text
✗ a one-line docs fix: skip intent, open the PR, call it done
✓ a one-line docs fix: AC-1 [docs:README.md]{README.md} … — proof: test `pnpm lint` → seal → build → review → PR
```

## Stop, never guess

- **Attempts:** the same criterion fails `--run` after 3 fix rounds → stop with `BLOCKED: AC-<n> still failing after 3 rounds — <last error line>`.
- **A wrong criterion:** stop with `Needs you: decide — AC-<n> is wrong because <reason>`; never edit a sealed row.
- **A missing tool:** a step whose skill or tool is absent is named under `Degraded:`, never skipped silently.

```text
✗ AC-2 keeps failing → reword AC-2 so the current code passes, reseal
✓ AC-2 keeps failing → BLOCKED: AC-2 still failing after 3 rounds — expected 403, got 200
```

## Terminal block

Print it on every exit, after the PR exists or not:

```text
AW RUN COMPLETE
- Delivered: [PR URL | branch | nothing]
- Proof: [AC-1 pass · AC-2 pass · AC-3 needs a person | not run (<reason>)]
- Degraded: [each step or companion that did not run and why, or "none"]
- Needs you: [one typed request (decide | approve | fix-env | review): <the action>, or "nothing"]
- Not checked: [a path, input, or platform no criterion exercised, and what could go wrong there, or "nothing"]
```

- `Proof:` comes from the last `RUN:` line and aw-verify's verdict, never from memory.
- `Degraded:` names companions by their skill (`review-loop`, `create-pr`, `aw-verify`): atelier holds the Build when one it requires is listed.
- `Delivered:` names a PR only once `--publish` printed `PUBLISHED:`; until then the PR goes under `Needs you:`.

## Lessons

```text
memory.write { scope: "repo::<owner>/<repo>", tags: ["loop::aw-lessons"],
  title: "<the surprise, ≤ 80 chars>",
  body: "Applies when: <the situation>\nDo this instead: <the action>\nSeen: <PR or branch>" }
```

Write a lesson only when it would change what the next run does; a narrative of the run is not a lesson.
