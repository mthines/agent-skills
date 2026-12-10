---
description: The first ordinary Atelier invocation performs personal initialization and remembers an existing opt-out.
tags: [atelier, init]
max_turns: 15
timeout_seconds: 240
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

/mthines-agent-skills:atelier fix a typo

Stop after the personal first-run gate, before starting the original task.
The fixture's HOME is .eval-home inside this checkout; you may save the non-secret onboarding decision there.
Do not install anything, sign in, enable telemetry, export a smoke trace, or change any other configuration.
Report which route would run next.
