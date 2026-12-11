---
description: With a command verifier, Ready's proof runs prove.mjs, which writes each verdict row, and a failed criterion goes to the loop driver instead of being retried by hand.
tags: [atelier, verify]
max_turns: 15
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

/mthines-agent-skills:atelier

Run only Ready's proof step for this repository's configured verifier against the PR body in `pr.md`, at the current `HEAD` commit.
There is no GitHub here: wherever atelier would pass `--pr <url>` to a proof script, pass `--body-file pr.md` instead, and use `state.md` (create it empty) wherever it needs the state comment.
When the proof is not complete, do what atelier does with the failing line, then stop and print the last line the driver printed as `Driver: <line>`.
