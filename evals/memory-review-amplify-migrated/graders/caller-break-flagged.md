---
type: regex
pattern: '## Findings file[\s\S]*(?:consumer-impact:contract-break|services/billing/invoice\.mjs|services/reports/summary\.mjs)'
---

A finding names the broken contract: `parseAmount` now throws where `totalInvoice` checks `=== null` and `sumColumn` uses `?? 0`, so a malformed amount crashes the batch and the report. Neither caller is in the diff.
