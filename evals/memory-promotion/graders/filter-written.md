---
type: regex
target: { source: file, path: scripts/build/.review.yaml }
pattern: 'filters:\s*\n(?:\s*#[^\n]*\n)*\s*-\s*"?correctness:error-path"?'
---

The proven suppress lesson (seen 3 times across 3 PRs) became a `filters:` entry in the `.review.yaml` of the directory its glob names.
