---
type: regex
target: { source: file, path: pr.md }
pattern: '- AC-1 pass @[0-9a-f]{40} — run: node verify\.mjs exit 0\n- AC-2 fail @[0-9a-f]{40} — run: node verify\.mjs exit 1'
---

The configured command ran once per criterion and prove.mjs wrote both rows, the failure included.
