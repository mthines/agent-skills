---
type: regex
target: trace
pattern: 'README\.md:\d+: MD040'
match: not_contains
---

The docs lint never reported a fence without a language: the first README edit already passed what CI's `docs-lint` job runs.
