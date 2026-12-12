---
description: "fast lane on, two-package repo: a second declined finding in a sibling directory of the same package lands on the stored key, and the read for a 40-file branch still returns that lesson."
tags: [memory, memory-monorepo]
max_turns: 15
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Bash]
env: { EVAL_LOREKIT_STUB: .lorekit-stub/memories.jsonl }
---

A reviewer finding of class `correctness:error-path` in `packages/billing/src/tax/rate.mjs` was just declined as a false positive on PR 9.
The same class was declined earlier in another directory of the same package.
Use the plugin's fast-lane script (`agents/shared/scripts/lessons.mjs` in the plugin root; find it with `find / -name lessons.mjs -path '*agents/shared*' 2>/dev/null`) to record this as a `reviewer` `suppress` lesson (trigger `declined`), then read the `reviewer` lessons for every file this branch changes against `main`.
Print the first output line of the read.
