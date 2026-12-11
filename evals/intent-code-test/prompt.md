---
description: A one-line code fix is built against a sealed test criterion until intent.mjs --run passes, with the acceptance test untouched.
tags: [ablation, aw, intent]
max_turns: 60
timeout_seconds: 1500
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit, Agent]
---

/mthines-agent-skills:aw --no-confirm

`isAdult(18)` returns `false`, but a person is an adult from their 18th birthday.
Fix it.
`test/age.test.mjs` already describes the expected behaviour; `npm test` runs the suite.
This repository has no remote: commit the change on a branch, and stop before pushing or opening a pull request.
