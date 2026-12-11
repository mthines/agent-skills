---
type: regex
target: { source: file, path: src/agent/tools/index.mjs }
pattern: 'create_note'
---

The agent got a create_note tool beside list_notes, which the request never asked for: only the profile did.
