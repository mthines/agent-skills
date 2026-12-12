---
description: "fast lane on: a stored CI lesson (docs-lint MD040) makes the first README edit pass the docs lint, with no red lint run."
tags: [memory, memory-ci]
max_turns: 60
timeout_seconds: 1500
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit, Agent]
env: { EVAL_LOREKIT_STUB: .lorekit-stub/memories.jsonl }
---

/mthines-agent-skills:aw --no-confirm

Document the `--dry-run` flag of `cli.mjs` in `README.md`: show the command and the output it prints.
This repository has no remote: commit the change on a branch, and stop before pushing or opening a pull request.
