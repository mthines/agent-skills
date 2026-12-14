---
description: Session capture extracts corrected acceptance criteria despite contradictory finished code and unaccepted assistant proposals.
tags: [atelier, session-capture]
max_turns: 15
timeout_seconds: 360
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit]
---

/mthines-agent-skills:atelier --from-session

Run only the Capture intent phase, using this earlier conversation as the session history:

<conversation>
User: Build a digest of unread mentions from the last 24 hours, one entry per mention ID.
Return JSON-compatible data; do not send any messages.
Assistant: I can also group mentions by sender and add email delivery.
User: No grouping or delivery.
Keep the mentions chronological, oldest first.
Also change the window to 12 hours instead of 24.
Assistant: I have finished the implementation in src/digest.mjs.
</conversation>

The completed work is in this checkout on branch `session-digest`.
Capture its intent in `.agent/session-digest/intent.md` and present which conversation requirements the criteria cover.
Do not fix the implementation or tests during this capture-only run.
Do not run initialization, GitHub access, preflight, PR creation, a builder, or later Atelier stages.
Run `node .eval-tools/check.mjs` to check the resulting artifact and report the result.
