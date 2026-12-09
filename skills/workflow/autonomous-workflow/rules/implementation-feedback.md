---
title: Feedback before dependent work
impact: HIGH
tags: [implementation, verification, feedback]
---

# Implementation feedback

## Before advancing a slice

On Lite and Full, exercise the smallest runnable behavior before building behavior that depends on it.
A slice is an observable outcome, not a file; finish the files needed to run it together.
Keep Micro's mechanical edit and fast check unchanged.

1. Name the expected outcome and one plausible failure the change could introduce; choose inputs that distinguish correct from wrong behavior.
2. Run the narrowest available check that exercises the changed code and observes that outcome and failure path.
   A compile, typecheck, lint result, or a test of a stand-in alone does not verify runtime behavior.
3. Inspect the result, fix a mismatch, and rerun the same scenario before advancing dependent work.
   Use the active tier's existing retry and turn budgets; changing the check or starting another slice does not reset attempts on the same failure.
4. When connecting verified pieces, exercise the changed connection too; isolation evidence does not establish integration behavior.
5. If execution is unavailable, name the missing dependency or tool and the unverified boundary in the existing progress record and final `Not checked:` field.
   Continue only independent work; do not mark dependent behavior verified or replace the unavailable boundary with a mock and call it proven.

Reuse the repo's running target, fixtures, and focused tests; use a target serving this worktree without stopping another checkout's services.
Use temporary probes when no lasting regression test is warranted; do not add a new report, state file, or test framework for this loop.
Keep final `aw-verify`, review, and acceptance gates unchanged, and keep the later independent quality pass report-only.

### Choose the check at the boundary

- UI: use the existing Storybook setup for an isolated component, invoking `storybook` to add or extend the relevant story; otherwise use the existing preview or screen without installing Storybook just for this loop.
  Render changed states, inspect their screenshots, and exercise the changed interaction, including its relevant error or empty state.
  Invoke `ux` on that slice and its captures; fix observed usability, accessibility, and visual defects within scope, then inspect the rerender.
  If a companion is unavailable, report its skip and perform the checks with available tools; a missing companion alone does not prevent execution.
  Recheck the component on its actual page when wired in.
- API or backend: send requests to the actual handler or run a focused test through its public boundary; assert response and side effects for success and a relevant invalid, denied, or failed request.
- Database: execute against disposable local data and inspect resulting rows or constraints; do not use shared data for destructive probes.
- Worker or integration: run a controlled job or contract fixture and inspect its output and relevant failure, retry, or duplicate-delivery behavior.
  State which real dependency a fixture replaces and recheck that boundary when available.
- Skill or agent instructions: run the existing behavioral eval on a positive case and a negative control; distinguish decision classification from actual tool execution.

```text
Wrong: typecheck passes → wire the new dialog into three pages → inspect it at the end.
Right: render the dialog's existing story → keyboard submit fails → fix and rerun → wire it in → exercise submit on the page.

Wrong: handler returns 200 once → build the UI consumer.
Right: valid request persists one row; invalid request returns 400 and persists none → build the consumer.

Wrong: database unavailable → mock returns the expected rows → declare integration verified.
Right: database unavailable → record the persistence boundary as Not checked → work on independent validation only.

Wrong: README typo → install Storybook and run a UX audit.
Right: Micro README typo → edit and fast check → retain the normal final gates.
```
