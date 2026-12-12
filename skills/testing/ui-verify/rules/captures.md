---
title: Captures — one cropped screenshot, the layout sample, and a recording per criterion
impact: HIGH
tags:
  - aw-tester
  - screenshots
  - layout
  - video
---

# Captures

Part of [`aw-tester`](../agents/aw-tester.agent.md).
Every criterion the run reaches leaves three artifacts in `.agent/{branch}/verify/`; a capture is evidence, never an assertion, so a failed write is a `notes` line and never turns a criterion red.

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

## Recording, one `.mp4` per criterion

On unless the dispatch says `Recording: off`.
Record through the `screencast` skill (`SC="${SCREENCAST_DIR:-$HOME/.claude/skills/screencast}"`):

- **Playwright:** set `video` (`recordings/.raw/<id>-<seq>.webm`) and `overlay` (`$SC/scripts/overlay.js`) in `probe-in.json` only on the launches that grade the criterion (each commit launch and the final probe), never on an exploratory one ([`probe.md`](./probe.md)).
- **Chrome:** `node "$SC/scripts/capture.mjs" start --wait 15` before the first action, `stop --out recordings/<id>.mp4` after the last; exit `6` (no remote debugging) → no recording and a `notes` line.

Then join the Playwright segments and cut frozen waits:

```bash
R="$V/recordings/.raw"
node "$SC/scripts/finish.mjs" $(find "$R" -maxdepth 1 -name 'AC-4-*.webm' | sort -V) --out "$V/recordings/AC-4.mp4"
# → AC-4.mp4, AC-4.timings.json, AC-4.sheet.png
```

Open `AC-4.sheet.png` before listing the recording: a video whose frames do not show the criterion is a `notes` line, not evidence.
`screencast` missing or `finish.mjs` failing → keep the raw `.webm`, list it, and add a `notes` line.
Delete `recordings/.raw/` after finishing.
