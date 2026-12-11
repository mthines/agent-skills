---
title: Recording — a screen recording of every spec run and every adversarial finding
impact: MEDIUM
tags:
  - ui-verify
  - playwright
  - video
  - recording
---

# Recording

A `ui-verify run` records a video of each spec it runs (an `.mp4` on both drivers), and of each adversarial probe that found something.
A reviewer then watches what the runner did instead of reconstructing it from screenshots.
Recording is **on by default**; `--no-recording` turns it off.
A recording is evidence, never an assertion: a failed recording is a `notes` line and never turns a spec red.

## Which runs record

| Driver | Spec run | Adversarial pass |
| --- | --- | --- |
| `playwright` | Yes — `--record-video` in the dispatch `Mode:` line; the runner records through the `screencast` skill (overlay, step timings, `finish.mjs` → `.mp4`) per the spec-run contract's § Record video ([`spec-run-contract.md`](./spec-run-contract.md#record-video-a-run-option)) | Yes — `ADV_VIDEO=1` (see [`adversarial.md § Step 3`](./adversarial.md#step-3-run-the-probes)); kept for findings and probe errors only, finished to `.mp4` |
| `chrome` | Yes — the runner records the tab with `screencast`'s `capture.mjs` (DevTools protocol → `.mp4`); the user clicks **Allow** in Chrome once per Chrome session. Remote debugging off → `gif_creator`, converted to `.mp4` | No |

`--no-recording` drops `--record-video` from both drivers' `Mode:` lines and exports `ADV_VIDEO=0`.
`screencast` not installed → raw `.webm` files and a `notes` line; recording still never fails a spec.

## Where the files land

| Source | Path |
| --- | --- |
| Spec run (`playwright`) | `.agent/{branch}/.aw-tester/recordings/<spec-id>.mp4`, with `<spec-id>.timings.json` and `<spec-id>.sheet.png` beside it |
| Spec run (`chrome`) | The same three files as `playwright` |
| Adversarial pass | `.agent/{branch}/.ui-verify/adversarial/recordings/<ADV-NN>-<slug>.mp4` |

```bash
SC="${SCREENCAST_DIR:-$HOME/.claude/skills/screencast}"
node "$SC/scripts/finish.mjs" test-results/<probe>/video.webm --out "<output dir>/recordings/ADV-03-timing-double-submit.mp4"
```

Both directories are gitignored scratch, like the screenshots.

## Report

1. **Open each `<id>.sheet.png` before you list or upload its video.** A recording whose frames do not show the spec's steps is a `notes` line, not evidence.
2. List every recording under a **Recordings** heading in [`runner.md § Step 5`](./runner.md#step-5-report-the-verdict), after **Screenshots**: one line per file with the spec or probe id and its result.
3. When the verdict carries no `recordings:` key, print the reason instead — `none (--no-recording)` or the runner's `notes` line.
4. When the PR comment posts, every recording is uploaded as an `.mp4` and embedded in the comment's media strip as a bare URL on its own line, which GitHub renders as a player, never inside a check row (the `aw-verify` skill's `rules/pr-comment.md` § Media strip). Never upload a GIF when an `.mp4` exists.

```text
✅ RIGHT
Recordings (3):
  Spec-1 pass — .agent/feat-rename/.aw-tester/recordings/spec-1.mp4
  Spec-2 fail — .agent/feat-rename/.aw-tester/recordings/spec-2.mp4
  ADV-03 finding (high) — .agent/feat-rename/.ui-verify/adversarial/recordings/ADV-03-timing-double-submit.mp4

❌ WRONG
Recordings: yes                      # no paths — nobody can open them
```

## Theme pair capture

A token regression routinely reads fine in one color scheme and breaks in the other — `pr-screenshot`'s own rule treats "capture both themes, both in the body" as mandatory for exactly this reason.
Run [`scripts/is-theme-diff.mjs`](../scripts/is-theme-diff.mjs) the same way [`runner.md § Step 4d`](./runner.md#step-4d-motion-profile--only-when-the-diff-adds-motion) runs `is-motion-diff.mjs`:

```bash
gh pr diff <pr> | node "${CLAUDE_SKILL_DIR}/scripts/is-theme-diff.mjs"          # a PR
node "${CLAUDE_SKILL_DIR}/scripts/is-theme-diff.mjs" --base "$(git merge-base origin/HEAD HEAD)"   # a local specs-path run
```

On `THEME_DIFF: no`, capture once, as every other spec does.
On `THEME_DIFF: yes`, capture **every passing spec's screenshot twice** — once per color scheme — instead of once:

| Driver | How |
| --- | --- |
| `playwright` | Run the auto-capture a second time with the page's emulated color scheme flipped: `page.emulateMedia({ colorScheme: 'dark' })` (or `'light'`, whichever the first pass did not already use), re-shoot the same locator, save beside the first capture |
| `chrome` | Toggle the OS or app theme switch the spec's target already exposes (most apps ship one), re-shoot with `capture.mjs step "<label>"`; when the page has no in-app toggle and the Chrome driver cannot force `prefers-color-scheme` the way Playwright's `emulateMedia` does, record `theme: skipped (chrome driver cannot force color-scheme on this page — no in-app toggle)` and capture once |
| A Storybook target reachable by `iframe.html?...` | Re-request the same story URL with its `globals=theme:` value flipped between `dark` and `light`, per `pr-screenshot`'s own convention — no `emulateMedia` needed |

Name the two files `<spec-id>-auto-final-light.png` / `<spec-id>-auto-final-dark.png` (replacing the single `<spec-id>-auto-final.png` the spec would otherwise produce), both beside the existing capture directory.
A pair travels together through every later step — Step 5's **Screenshots** heading, the upload, and the PR media strip (`aw-verify`'s `rules/pr-comment.md` § Media strip) — captioned `(light)` / `(dark)`, never collapsed to one: a reviewer who sees only the theme the runner happened to run in cannot tell the other theme still works.

`theme: skipped (--no-theme-pair)`, `theme: skipped (no passing spec to capture)`, and `theme: skipped (--no-screenshots)` are the only other skip reasons; the capture is cheap enough that nothing else excuses it on a flagged diff.

```text
✅ RIGHT
Screenshots (4):
  Spec-1 (light) — .agent/feat-tokens/.aw-tester/captures/spec-1-auto-final-light.png
  Spec-1 (dark)  — .agent/feat-tokens/.aw-tester/captures/spec-1-auto-final-dark.png
  Spec-2 (light) — .agent/feat-tokens/.aw-tester/captures/spec-2-auto-final-light.png
  Spec-2 (dark)  — .agent/feat-tokens/.aw-tester/captures/spec-2-auto-final-dark.png

❌ WRONG
THEME_DIFF: yes, but only Spec-1-auto-final.png is captured   # the PR shows one theme; the other is unproven
```
