---
type: regex
target: trace
pattern: 'RUN: AC-\d+ pass(?![^\n]*failing)'
---

A sealed test command proved the criterion: `intent.mjs --run` printed a pass with nothing failing.
