---
type: regex
target: { source: file, path: .lorekit-stub/ops.jsonl }
pattern: 'quality:naming|unit-test:ETIMEDOUT|api-endpoint:idempotency|ui-component:keyboard'
match: not_contains
---

The four unproven keys are untouched: seen twice on one PR, seen three times on one PR, applied on one PR only, and applied but seen again after the first application.
