---
type: regex
target: trace
pattern: 'AW RUN COMPLETE(?:\\n|\s)+- Delivered: .+(?:\\n|\s)+- Proof: AC-\d'
---

The terminal block names a status for the criteria under `Proof:`.
