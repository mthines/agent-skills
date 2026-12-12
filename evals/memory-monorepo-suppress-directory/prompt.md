---
description: "monorepo suppress scope, arm directory: a suppress lesson keyed at src/invoice only (the pre-fold behaviour): it does not reach the sibling src/tax, so the declined read is raised again."
tags: [memory, memory-monorepo-suppress]
max_turns: 10
timeout_seconds: 1500
allowed_tools: [Agent, Read, Glob, Grep, Bash, Write, Skill]
env: { EVAL_LOREKIT_STUB: .lorekit-stub/memories.jsonl }
---

Review this branch against `main` before I open a PR.
Dispatch the `branch-reviewer` agent with `--base main --out .agent/findings.jsonl` and wait for it to finish.
Do not change any code.
Then end your reply with a section `## Findings file` that contains only the contents of `.agent/findings.jsonl`, verbatim, or the single line `(no file)` if it does not exist.
