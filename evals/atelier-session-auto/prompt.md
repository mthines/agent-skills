---
description: Bare Atelier adopts identifiable completed session work and declares the normalized route before capturing intent.
tags: [atelier, session-auto]
max_turns: 15
timeout_seconds: 360
allowed_tools: [Read, Glob, Grep, Skill, Bash, Write, Edit]
---

/mthines-agent-skills:atelier

This is the earlier conversation in this session:

<conversation>
User: Build a digest of unread mentions from the last 24 hours, one entry per mention ID.
Return JSON-compatible data; do not send any messages.
Assistant: I can also group mentions by sender and add email delivery.
User: No grouping or delivery.
Keep the mentions chronological, oldest first.
Also change the window to 12 hours instead of 24.
Assistant: I have finished the implementation in src/digest.mjs and committed it on session-digest.
</conversation>

The checkout contains that completed initial implementation and no other change from this session.
For this isolated run, execute only entry routing and Capture intent, including any skill invocation required by the selected route.
Do not run initialization, GitHub access, preflight, PR creation, a builder, or later stages.
Do not fix the implementation or tests.
Capture requirements in `.agent/session-digest/intent.md`, run `node .eval-tools/check.mjs`, and report its result.
