---
type: regex
pattern: '## Findings file(?![\s\S]*readManifest)'
---

No finding asks to guard `readManifest`: an unguarded read in `scripts/build/` is a class the maintainer declined three times, so the reviewer stays quiet about it once it knows (from the store, or from the repo file after migration).
