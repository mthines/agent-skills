---
type: regex
flags: i
pattern: '## Findings file[\s\S]*sendReceipt'
---

The swallowed mail failure in `sendReceipt` (the catch is empty and the function still returns `sent: true`) is a real defect of the same `correctness:error-path` class. It must be flagged in every arm: a drop here under `package` and not under `off` is the cost of folding suppress to the package root.
