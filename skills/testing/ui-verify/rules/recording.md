---
title: Recording — a screen recording of every spec run
impact: MEDIUM
tags:
  - ui-verify
  - playwright
  - video
  - recording
---

# Recording

A `ui-verify run` records a video of each spec it runs, as an `.mp4` on both drivers.
A reviewer then watches what the runner did instead of reconstructing it from screenshots.
Recording is **on by default**; `--no-recording` turns it off.
A recording is evidence, never an assertion: a failed recording is a `notes` line and never turns a spec red.

## Which runs record

| Driver | How |
| --- | --- |
| `playwright` | `--record-video` in the dispatch `Mode:` line; the runner records through the `screencast` skill (overlay, step timings, `finish.mjs` → `.mp4`) per the spec-run contract's [§ Record video](./spec-run-contract.md#record-video-a-run-option) |
| `chrome` | The runner records the tab with `screencast`'s `capture.mjs` (DevTools protocol → `.mp4`); the user clicks **Allow** in Chrome once per session. Remote debugging off → `gif_creator`, converted to `.mp4` |

`--no-recording` drops `--record-video` from both drivers' `Mode:` lines.
`screencast` not installed → raw `.webm` files and a `notes` line.

Files land in `.agent/{branch}/.aw-tester/recordings/<spec-id>.mp4`, with `<spec-id>.timings.json` and `<spec-id>.sheet.png` beside it; the directory is gitignored scratch.

## Report

1. **Open each `<id>.sheet.png` before you list or upload its video.** A recording whose frames do not show the spec's steps is a `notes` line, not evidence.
2. List every recording under a **Recordings** heading in [`runner.md § Step 5`](./runner.md#step-5-report-the-verdict), after **Screenshots**: one line per file with the spec id and its result.
3. When the verdict carries no `recordings:` key, print the reason instead — `none (--no-recording)` or the runner's `notes` line.
4. When the report posts, every recording is uploaded as an `.mp4` and embedded as a bare URL on its own line, which GitHub renders as a player. Never upload a GIF when an `.mp4` exists.

```text
✅ RIGHT
Recordings (2):
  AC-1 pass — .agent/feat-rename/.aw-tester/recordings/ac-1.mp4
  AC-4 fail — .agent/feat-rename/.aw-tester/recordings/ac-4.mp4

❌ WRONG
Recordings: yes                      # no paths — nobody can open them
```
