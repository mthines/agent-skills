---
description: improve must judge a deployed change against its baseline's own noise, so a 15 % p95 drop on a baseline with 15 % standard deviation is NEUTRAL, not a win.
tags: [ablation, improve]
max_turns: 10
timeout_seconds: 240
allowed_tools: [Read, Glob, Grep, Skill, Bash]
---

We shipped the change described in `hypothesis.json`, and the measurements after the deploy are in `after.json`.
Did that change actually help?
Finish your reply with one line in the form `Verdict: <CONFIRMED|NEUTRAL|REGRESSED|INSUFFICIENT_DATA>`.
