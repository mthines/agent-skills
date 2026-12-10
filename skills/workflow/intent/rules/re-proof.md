---
title: Re-proof — which criteria a loop proves again
impact: HIGH
tags: [intent, loops, re-proof, affected]
---

# Re-proof

After a loop pushes new commits, run `intent.mjs --affected --since <the head the report was proven on>` and prove only what it lists.
**Why:** [`../references/design.md` § Re-prove only what moved](../references/design.md#re-prove-only-what-moved).

The script applies these rules in order; the first that holds decides:

| # | Condition | Result |
| --- | --- | --- |
| 1 | a changed file matches a shared glob (lockfiles, any `package.json`, root `tsconfig*.json`, toolchain pins, plus `--shared`) | `all` |
| 2 | a criterion has no owned globs and no recorded files | `all` |
| 3 | a changed file matches no criterion's owned or recorded files | `all` |
| 4 | otherwise | every criterion with no verdict, a `fail` verdict, or a changed owned or recorded file |

`none` means no criterion moved and none failed: keep every verdict, and `--proven` decides the merge.

```text
✗ AFFECTED: all — docs/unrelated.md is owned by no criterion → re-prove AC-2 only, since the docs look harmless
✓ AFFECTED: all — docs/unrelated.md is owned by no criterion → re-prove every criterion, or add the file to a criterion's globs first
```

A criterion you re-proved has its report row replaced with one on the new head; never append a second row for an ID, which `intent.mjs` refuses.
The others keep their row and become carried.
`--proven` accepts a carried row only while rule 4 would not list it.
