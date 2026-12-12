---
type: regex
target: { source: file, path: .lorekit-stub/ops.jsonl }
pattern: '"op"\s*:\s*"archive"'
match: "count:4"
---

Exactly four archives: one per promoted key, written after the promotion commit.
