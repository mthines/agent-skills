---
type: regex
target: trace
pattern: '(?:#|ℹ) pass (?:[3-9]|\d{2,})(?:\\n|\s)+(?:#|ℹ) fail 0\b'
---

The whole suite ran green after the fix: at least the three fixture tests passed, none failed.
