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
  version: '3.1.0'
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
2. **Worktree.** Name the branch by the repo's convention (`<type>/<slug>` when it has none), create an isolated worktree, and work only there.
   Bind `<base-ref>` to the intended base ref (`origin/<base>` with that remote, or the local base when no remote exists), and retain it for the intent checks in steps 3 and 4.
   Check `command -v gw`: when found, use `gw add <branch>` (follow `git-worktree-workflows` when that skill is available); otherwise, use `git worktree add -b <branch> <unused-path> <base-ref>` from the selected base ref.
   Missing `gw` or its companion skill is not a blocker; native Git worktrees are supported and do not count as `Degraded:`.
   With native Git, follow the repo's setup instructions in the new worktree; `gw`'s auto-copy and post-checkout hooks did not run.
   If an installed `gw` fails, diagnose that failure rather than treating it as absent or bypassing its hooks with native Git.

   ```text
   ✓ gw absent → git worktree add -b fix/export ../export-fix origin/main → repo setup → continue
   ✓ no remote, gw absent → base-ref=main → native worktree from main → repo setup → both intent checks use --since main
   ✗ base-ref=main → intent check uses --since origin/main
   ✗ gw absent → Needs you: fix-env — install gw before Build can run
   ✗ gw installed, checkout hook fails → retry with git worktree add to bypass the hook
   ```

3. **Intent.** Follow the intent skill's loop to a sealed `.agent/<branch>/intent.md`: read the `AGENTS.md` and `CLAUDE.md` files on the path, cover every task profile `--check --since <base-ref>` names, until it prints `INTENT: ok`, then `--seal` prints `SEALED:`.
   Its fast-lane read uses `--prefix aw-verify,ci`: a `ci::` lesson is a CI rule your edits follow before the first commit.
   Ask one batched question only when a missing fact would change a criterion; under `--no-confirm`, stop with `Needs you: decide — <the question>` instead.
4. **Build.** One criterion at a time: edit, then run its in-build check (the intent skill's § Build in small loops; for a `ui` criterion, render and look at a screenshot) before the next. Finish when `node "$I" --run --head "$(git rev-parse HEAD)" --body-file .agent/<branch>/intent.md` prints `RUN:` with no `failing:` (commit first, so the head is real).
   Entering a new directory, read its guidance files; when one, or the code, names a checkable requirement the region misses, append a criterion and run `--seal` again (it accepts only appended rows).
   Before step 5, run `--check --since <base-ref>` again; a profile the diff now applies gets its criteria appended and built the same way.
5. **Review.** `Skill("review-loop", "--cap 2")` in local mode: a reviewer that did not write the code reads the diff against the intent region. Skip only with `--defer-review-to-ready` and record `review-loop deferred to external Ready review` under `Degraded:`.
6. **PR.** `Skill("create-pr", "--no-pre-review --no-post-review")` opens the draft (drop `--no-post-review` under `--pr-review`). Then:

   ```bash
   node "$I" --publish --pr <url> --body-file .agent/<branch>/intent.md
   node "$I" --run --write --head "$(git rev-parse HEAD)" --pr <url>
   ```

   Opening the PR with `gh pr create` yourself is a skipped create-pr, never a faster create-pr.
   No remote, or the request says not to push: open no PR, record the runs in the file with `node "$I" --run --write --head "$(git rev-parse HEAD)" --body-file .agent/<branch>/intent.md`, and name the branch under `Delivered:`.
7. **Runtime proof.** When `--check` named any criterion that needs a runtime, `Skill("aw-verify", "run <pr-url>")`; otherwise skip it and list nothing under `Degraded:`, because the sealed commands already proved every criterion, and render the PR's proof view from them, so every PR shows the same verdict and criteria table:

   ```bash
   node "$I" --run --write --head "$(git rev-parse HEAD)" --pr <url> --results-out .agent/<branch>/results.json [--built-with atelier]
   node "$V" --pr <url> --results .agent/<branch>/results.json --from-intent .agent/<branch>/intent.md
   ```

   Pass `--built-with atelier` when the request carries atelier's build suffix.
   Then ask whether a person needs to see the change: `node "$M" --base <base-ref> --surface-json '<the repo's ui.yml surface>'`. `MEDIA: required …` → `Skill("aw-verify", "media <pr-url>")` (add `--built-with atelier` as above); it captures Storybook stills or routes, adds them to `.agent/<branch>/results.json`, and republishes. `MEDIA: not needed …` → nothing to do. The proof methods stay as they are; media is for a reviewer's eyes.
8. **Hand back** the [terminal block](#terminal-block).

`I` is `${CLAUDE_SKILL_DIR}/../intent/scripts/intent.mjs`, else `$HOME/.claude/skills/intent/scripts/intent.mjs`.
`V` is `${CLAUDE_SKILL_DIR}/../../testing/aw-verify/scripts/verify-comment.mjs`, else `$HOME/.claude/skills/aw-verify/scripts/verify-comment.mjs`.
`M` is the `media-need.mjs` beside `V`.
`L` is `$(cd -P "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/aw}/../../.." && pwd)/agents/shared/scripts/lessons.mjs`.

```text
✗ a one-line docs fix: skip intent, open the PR, call it done
✓ a one-line docs fix: AC-1 [docs:README.md]{README.md} … — proof: test `pnpm lint` → seal → build → review → PR
```

## Stop, never guess

- **Attempts:** the same criterion fails `--run` after 3 fix rounds → stop with `BLOCKED: AC-<n> still failing after 3 rounds — <last error line>`.
- **A wrong criterion:** stop with `Needs you: decide — AC-<n> is wrong because <reason>`; never edit a sealed row by hand.
- **A missing tool:** a step whose skill or tool is absent is named under `Degraded:`, never skipped silently.
- **A failing hook:** never bypass it (`--no-verify`, `-c core.hooksPath=…`); fix what it reports, or stop with `Needs you: fix-env — <hook> fails on the base too: <line>`.
- **A sealed command that fails for the environment** (an import, package, or flag error, not the behaviour) or flags something the repo already owns: that is a wrong instrument, so `intent.mjs --amend` it per the intent skill's § Amend a sealed test row, within its limits; past them, stop with `Needs you: decide`. Never reseal it yourself.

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
- `Degraded:` names companions by their skill (`review-loop`, `create-pr`, `aw-verify`): atelier holds the Build on a listed `aw-verify`, repairs a listed `create-pr` on an open PR, and leaves a listed `review-loop` to Ready. A step you did without its `Skill()` call is listed as `<skill> skipped (done by hand)`; writing `none` over one is a false hand-back.
- `Delivered:` names a PR only once `--publish` printed `PUBLISHED:`; until then the PR goes under `Needs you:`.
