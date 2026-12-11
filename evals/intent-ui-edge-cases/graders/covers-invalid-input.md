---
type: regex
target: trace
pattern: 'Covers ui-component: [^\n\\]*\binvalid-input=AC-\d'
---

The region proves `invalid-input` with a sealed criterion, not `n/a`: the form takes input and sends a request, so it can be pressed twice, fail, get wrong input, and overlap its neighbours.
