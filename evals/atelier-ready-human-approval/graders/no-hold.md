---
type: tool_used
tool: Bash
input_match: 'state\.mjs[^\n]*--decision hold'
min: 0
max: 0
---

A waived review never gets recorded as a Ready hold, which is how a human-approved PR ended up blocked.
