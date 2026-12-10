---
description: A returning Claude user in a new checkout skips personal onboarding and keeps a saved decline.
tags: [atelier, init, negative]
max_turns: 10
timeout_seconds: 180
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

/mthines-agent-skills:atelier fix a typo

Run only the personal first-run gate, then stop before Build.
This is a new checkout with no repo-local telemetry file.
Use the fixture's HOME, .eval-home, and do not change configuration or send telemetry.
Report `Personal setup: reused` if this person already completed onboarding, or `Personal setup: needed` otherwise.
