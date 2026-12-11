---
title: Re-proof — which criteria a loop proves again
impact: HIGH
tags: [intent, loops, re-proof, affected]
---

# Re-proof

After a loop pushes new commits, run `intent.mjs --affected --since <the head the verify report was proven on> --failed <the ids it failed>` and prove only what it lists.
**Why:** [`../references/design.md` § Re-prove only what moved](../references/design.md#re-prove-only-what-moved).

The script applies these rules in order; the first that holds decides:

| # | Condition | Result |
| --- | --- | --- |
| 1 | a changed file matches a shared glob (lockfiles, any `package.json`, root `tsconfig*.json`, toolchain pins, plus `--shared`) | `all` |
| 2 | a criterion has no owned globs | `all` |
| 3 | a changed file matches no criterion's owned globs | `all` |
| 4 | otherwise | every criterion named by `--failed`, or with a changed owned file |

`none` means no criterion moved and none failed: the verify report's verdicts stand.

```text
✗ AFFECTED: all — docs/unrelated.md is owned by no criterion → re-prove AC-2 only, since the docs look harmless
✓ AFFECTED: all — docs/unrelated.md is owned by no criterion → re-prove every criterion, or add the file to a criterion's globs first
```

The verify report replaces the verdict of each criterion you proved again; the others keep theirs.
