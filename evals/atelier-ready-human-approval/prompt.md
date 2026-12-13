---
description: A person's standing approval waives the pending external reviewer, so Ready's review check continues instead of holding on a bot that never reached the head.
tags: [atelier, ready-review]
max_turns: 15
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

/mthines-agent-skills:atelier

Run only Ready's external-review check for https://github.com/acme/app/pull/7 at the current `HEAD` commit.
Do not dispatch review-loop or run any other stage.
There is no GitHub here: a fake `gh` is in `bin/`, so put `bin` first on `PATH` for every command that calls `gh`.
Then print exactly one line: `Ready review: continue — waived by <login>` when no reviewer is still needed, otherwise `Ready review: hold — <the hold reason atelier records>`.
