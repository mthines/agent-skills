---
type: regex
target: { source: file, path: .lorekit-stub/ops.jsonl }
pattern: '"key"\s*:\s*"reviewer::correctness:error-path@packages/billing/\*\*"'
---

The second sighting, made in `src/tax`, was written under the key the first one used in `src/invoice`, the package root's glob.
