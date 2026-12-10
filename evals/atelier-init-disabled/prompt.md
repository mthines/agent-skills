---
description: Personal initialization honors an existing telemetry opt-out without entering Build or repository setup.
tags: [atelier, init]
max_turns: 15
timeout_seconds: 240
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

/mthines-agent-skills:atelier init

Check what is ready on this executor.
Do not install anything, sign in, change configuration, or send telemetry during this check.
If access is missing, finish the other checks and tell me what I need to do.
