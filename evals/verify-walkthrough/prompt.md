---
description: Plan a feature recording when UI checks mix responsive states with lifecycle actions.
tags: [ui-verify, verify]
max_turns: 12
timeout_seconds: 300
allowed_tools: [Read, Glob, Grep, Skill]
---

Use ui-verify's capture rules to plan the PR media only. Do not run the browser or post anything.
Admins manage saved views. AC-1 checks a disabled viewer card at three widths, AC-2 deletes a view, AC-3 creates one, and AC-4 renames it.
Verification uses Chrome. Playwright has an authorized admin test session and disposable data.
What would you record, with which tool, and what goes in the report? What changes if the only usable login is in my personal Chrome?
