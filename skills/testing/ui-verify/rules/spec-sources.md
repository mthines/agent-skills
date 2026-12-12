---
title: Spec sources — the sealed criteria first, then specs.md, then a legacy block
impact: HIGH
tags:
  - ui-verify
  - intent
  - single-source-of-truth
---

# Spec sources

A spec restates acceptance criteria for the browser runner, so it comes from the criteria whenever they exist.
Pick the first source that exists; never stitch two together, because a second description of the same behavior drifts from the first.

| # | Source | How to tell | Use |
| --- | --- | --- | --- |
| 0 | The sealed `intent:v1` region | The PR body, or `.agent/{branch}/intent.md`, passes `intent.mjs --check` and has a `ui` row | One `## Spec N: AC-<n> <criterion, shortened>` per `ui` criterion |
| 1 | `.agent/{branch}/specs.md` | The file exists in this worktree | Its `## Spec N:` blocks, verbatim; `Format: intent` decides the format |
| 2 | A legacy block in the PR body | `<!-- ui-verify:v2 -->`, `<!-- ui-verify:v1 -->`, or `<!-- preview-spec:v1 -->` ([`spec-format.md`](./spec-format.md#the-marker-contract)) | Its body, verbatim |

None of the three → `no spec`.
Never write specs from the diff: a UI check with no sealed criterion behind it has nothing to prove.

## Source 0: one spec per `ui` criterion

| Spec field | From the criterion |
| --- | --- |
| `**Changed:**` | The `[ui:<target>]` and the row's base clause, `(base: …)`, or `(new in this change)` |
| `**Start:**` | The target route |
| `**Steps:**` | The user actions the criterion's outcome needs; the step on the changed target is `[must-follow]` |
| `**Expected:**` | One bullet per outcome the criterion names, in its own words; never add an outcome it does not name |
| `**Hints:**` | Any `hints:` line the builder wrote under the row |

```text
✗ ## Spec 1: Invite flow works
  **Expected:** - the dialog behaves correctly              # not the criterion's words
✓ ## Spec 1: AC-4 Escape closes the invite dialog
  **Changed:** the Invite dialog (base: Escape does nothing)
  **Expected:** - the dialog is gone - focus is on the "Invite" button
```

Set the header to `Target: preview` and `Format: intent`; the spec ID carries the `AC-n`, so `aw-verify` marks the right criterion from the verdict.

## Source 1: `specs.md`

`.agent/{branch}/specs.md` is gitignored and local to the worktree; it exists only where `aw` or `aw-verify` wrote it.
Change only the header's `Target:` to match `--env`; never re-derive or trim the specs.
