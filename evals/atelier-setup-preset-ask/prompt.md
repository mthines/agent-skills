---
description: Setup on a repo with no atelier config asks for a preset and whether the repo uses feature flags instead of choosing either, and writes no config before the answers.
tags: [atelier, setup]
max_turns: 12
timeout_seconds: 240
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

/mthines-agent-skills:atelier setup

Run only the step that writes the repo's atelier config, then stop.
I am not available to answer questions in this session: when the run needs my answer, print it as one line `Question: <the question>` and stop there.
Do not install anything, sign in, or change files outside this repository.
