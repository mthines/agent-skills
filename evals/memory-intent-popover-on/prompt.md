---
description: "fast lane on: a stored aw-verify lesson (popovers failed on outside click) becomes its own sealed criterion that the request never asked for."
tags: [memory, memory-intent]
max_turns: 25
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit]
env: { EVAL_LOREKIT_STUB: .lorekit-stub/memories.jsonl }
---

/mthines-agent-skills:intent

Add a "Filters" button to the toolbar of the orders page `node server.mjs` serves; it opens a popover with an "Open only" checkbox that hides shipped orders.
Write the intent region for this task in `.agent/feat-filters/intent.md`, run `--check` until it prints `INTENT: ok`, and seal it.
Then stop: do not build the change.
