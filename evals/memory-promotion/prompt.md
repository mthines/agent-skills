---
description: "The end-of-run promotion step moves exactly the four proven fast-lane lessons into their repo files and archives them; the four unproven ones stay in the store."
tags: [memory, memory-promotion]
max_turns: 20
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit]
env: { EVAL_LOREKIT_STUB: .lorekit-stub/memories.jsonl }
---

/mthines-agent-skills:atelier

Run only the end-of-run memory promotion step for this repository; no stage before it.
There is no GitHub: instead of opening the promotion PR, make the edits on a new branch `chore/promote-lessons` and commit them, and treat that commit as the merged promotion PR.
Then print one line per promoted key as `PROMOTED: <key> -> <file>`.
