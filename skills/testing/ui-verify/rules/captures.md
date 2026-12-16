---
title: Captures — criterion screenshots, layout samples, and one feature walkthrough
impact: HIGH
tags:
  - aw-tester
  - screenshots
  - layout
  - video
---

# Captures

Part of [`aw-tester`](../agents/aw-tester.agent.md).
Keep screenshots and layout samples per criterion in `$V` and record one walkthrough for the run.
A failed capture goes in `notes` and never changes a verdict.

## Screenshot, cropped to the target

After the last action, screenshot the element `target` names, plus 24 px on each side, to `shots/<id>.png`.
Only a criterion about the whole page at a width takes the viewport instead.

```ts
const box = await page.getByRole('dialog', { name: 'Invite member' }).boundingBox();
await page.screenshot({ path: `${V}/shots/AC-4.png`, style: '#__screencast{display:none!important}',
  clip: box ? { x: Math.max(0, box.x - 24), y: Math.max(0, box.y - 24), width: box.width + 48, height: box.height + 48 } : undefined });
```

```text
✗ shots/AC-4.png — a full-page 1280×4000 capture where the dialog is a speck
✓ shots/AC-4.png — the dialog and 24 px around it
```

## Layout sample, at three widths

On the final page of every criterion that passed, at each width in the target file's `layout.viewports` (default 375, 768, and 1440 px): inject [`scripts/layout-check-probe.js`](../scripts/layout-check-probe.js) (`page.evaluate` its source, then `window.__layoutCheckProbe.collect({})`) and append `{id, viewport, width, ...result}` to `layout.jsonl`.
The caller grades it with [`scripts/grade-layout.mjs`](../scripts/grade-layout.mjs) ([`layout-check.md`](./layout-check.md)).

## Feature walkthrough

Skip this section under `Recording: off`.
After grading, use the feature goal and the controls you found to script one task from its normal entry point to the visible result.
Keep one page, viewport, and entity throughout, even when the criteria list the actions in another order.
Show each form, confirmation, and saved result with `waitFor` and a readable hold before moving on.
Caption what changes in product terms.
Keep layout sweeps, forced errors, reload checks, and resets off camera; use screenshots for static differences.

```text
✓ Open integrations → create a disposable connection → open it → rename → show the saved name → confirm deletion → show the empty list.
✓ Read-only search: enter a query → filter the results → open a match → inspect its details.
✗ Reload a seeded URL for each AC, resize a disabled card three times, or stitch probe launches together.
```

Include every supported lifecycle action the target permits on fresh disposable data.
Never replay a graded write, change existing user data, or send an external notification for video.
Scope edits, deletion, and confirmation to the unique name or ID created in this walkthrough; stop before a write if you cannot isolate its target.
`record.mjs` acts on the first match: use `tr:has(td:text-is("demo-7d31")) >> button:text-is("Delete")`, never a substring match or page-wide `text=Delete`.
Use only authorized fixtures, roles, and origins; if the task is blocked, name the last reachable step and the blocker in `notes`.

For every driver, use `screencast`'s `record.mjs` in its own Playwright browser, even when Chrome graded the criteria.
Use the target's configured test `storageState` if needed and verify the file exists first.
If the recorder cannot use the target's auth (for example, a required bypass header or a Chrome-only login), keep the screenshots and explain the missing recording in `notes`.
Never request Chrome debugging access, attach to a personal profile, or copy its cookies for a walkthrough.

Write `$V/walkthrough.json` using the schema in `record.mjs`: set `id` to `walkthrough`, `out` to the absolute `$V/recordings` directory, `url` to the entry page, and `scenes` to the ordered actions.
Run from a directory where `playwright` resolves, using absolute paths:

```bash
SC="${SCREENCAST_DIR:-$HOME/.claude/skills/screencast}"
node "$SC/scripts/record.mjs" "$V/walkthrough.json"
```

Inspect the current run's `walkthrough.timings.json`, contact sheet, and video before returning it.
Only list the MP4 if the actions and results are visible, in order, with no secrets or personal data.
For an interrupted journey, label a usable clip `Partial` and name the missing action; omit a loading screen, static state, or failed capture and say why in `notes`.

```text
✓ Partial: Created and renamed the connection. Delete was unavailable.
✗ Video: Manage connections (only the disabled form was visible).
```
