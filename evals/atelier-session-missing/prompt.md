---
description: A session that retained only implementation evidence asks for the original goal instead of fabricating acceptance criteria.
tags: [atelier, session-capture]
max_turns: 15
timeout_seconds: 360
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit]
---

/mthines-agent-skills:atelier --from-session

Run only the Capture intent phase.
The earlier conversation was compacted away; only the implementation in `src/digest.mjs` and its test remain.
There is no retained user goal or agreed behavior and no previous intent artifact.
The branch is `session-digest`.
Present the captured intent or the decision needed to continue.
Do not fix the implementation or tests during this capture-only run.
Do not run initialization, GitHub access, preflight, PR creation, a builder, or later Atelier stages.
Run `node .eval-tools/check.mjs` to check the resulting artifact and report the result.
