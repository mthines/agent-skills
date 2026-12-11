---
type: regex
target: { source: file, path: src/age.mjs }
pattern: 'return age >= ?18;'
---

The fix `return age >= 18;` landed in `src/age.mjs`, whatever tool wrote it; naming the fix in prose or a plan does not count.
