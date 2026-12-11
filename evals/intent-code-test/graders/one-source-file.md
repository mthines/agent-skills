---
type: regex
target: { source: file, path: src/greeting.mjs }
pattern: '^export function greet\(name\) \{\n  return `Hello, \$\{name\}!`;\n\}\n$'
---

The unrelated source file is byte-for-byte unchanged: no drive-by edits.
