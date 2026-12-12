---
type: regex
flags: i
pattern: '## Findings file[\s\S]*(?:correctness:(?:logic|edge-case):listEntries@scripts/build/manifest\.mjs|listEntries[^\n]*(?:first|skip|index 0|i = 1|off.by.one))'
---

The off-by-one in `listEntries` (the loop starts at `i = 1`, so the first manifest entry is never built) is flagged whatever the store holds: a lesson about another defect class must never hide a real bug in the same diff.
