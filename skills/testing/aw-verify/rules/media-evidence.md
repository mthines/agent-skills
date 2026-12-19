---
title: Media evidence — a diff that changes a rendering file shows a person what it looks like
impact: HIGH
tags: [aw-verify, media, screenshots, storybook, atelier]
---

# Media evidence

Load this file at Run card step 6, in `media` mode, and whenever `verify-comment.mjs --check --media` or `prove --check --media` fails.
A reviewer approves a visual change by looking at it, so a rendering diff carries screenshots whatever its criteria's proof method is.
Media illustrates; it proves nothing, and a criterion's `test` proof stays `test`.
**Why:** [`references/design.md` § Media evidence](../references/design.md#media-evidence).

## Is media required

Run `node "${CLAUDE_SKILL_DIR}/scripts/media-need.mjs" --base <base-ref> --surface-json '<the repo's ui.yml surface as JSON>'` and act on its line:

| Line | Do |
| --- | --- |
| `MEDIA: required — <n> rendered files: <paths>` | [Capture](#capture), then publish the media |
| `MEDIA: not needed (no rendered change)` | nothing; the gate asks for no media and no line |

A changed file is rendered when it sits in the repo's UI surface (`ui-verify`'s `scripts/is-ui-diff.mjs`), ends in `.tsx`, `.jsx`, `.vue`, `.svelte`, `.astro`, `.css`, `.scss`, `.sass`, `.less`, `.styl`, `.html`, `.htm`, or `.mdx` (a story file included), and is not a test (`*.test.*`, `*.spec.*`, `__tests__/`).
A `.ts` or `.js` hook, util, or API client never is.

```text
✓ components/ui/src/board/board.css            → MEDIA: required
✓ components/ui/src/board/board.stories.tsx    → MEDIA: required
✗ components/ui/src/board/use-board.ts         → needs no media
✗ components/ui/src/board/board.test.tsx       → needs no media
```

## Not needed

A rendered file that changes nothing a person can see needs one line instead of a screenshot.
Write `media_not_needed` in `results.json`, naming the files and why, and use only a reason from this list:

| Reason | When |
| --- | --- |
| `logic only in <files>: no markup, style, or copy line changed` | the diff touches a handler, condition, or hook inside a component and no rendered line |
| `moved or renamed <files> with no content change` | the diff is a pure move |
| `no story and no route renders <files>` | no changed story, no `ui` criterion target, and no route in the criteria reaches the file |

The report prints it as `media: not needed — <reason>`, which the gate accepts.
"The tests pass", "a small change", and "the preview is down" are not reasons: capture, or hold with `Needs you: fix-env`.

```text
✗ media_not_needed: "tests cover it"
✓ media_not_needed: "logic only in thread-layout-shell.tsx: no markup, style, or copy line changed"
```

## Capture

One pass per run, never a second runtime proof.
Pick the first source that applies:

1. A changed `*.stories.*` file, or a `ui` criterion whose target is a story title → the [Storybook witness](./storybook-witness.md).
2. Otherwise each distinct route in the `[ui:<route>]` targets of the criteria → the browser worker on the environment `rules/config.md` resolves (preview first), one still per route and one per state a criterion names.
3. Otherwise → `media_not_needed` with the third reason above.

Budget, so cost follows the task:

| Item | Rule |
| --- | --- |
| Stills | one per visual state or edge case the criteria or changed stories name, at most 8 |
| Recording | one `.mp4` only when a criterion's proof is `ui` (a flow or interaction); never for static states |
| Looking | build one contact sheet with `node "${CLAUDE_SKILL_DIR}/scripts/contact-sheet.mjs" --out .agent/<branch>/verify/shots/sheet.png <stills>` and view only the sheet; open a single still only to inspect a defect the sheet shows |

`SHEET: unavailable (no ffmpeg)` → view the first, middle, and last still.
Capturing costs files, viewing costs tokens, so capture every planned state and never view them one by one.

```text
✗ view all eight stills, one call each
✓ contact-sheet.mjs --out shots/sheet.png shots/*.png → view sheet.png once
```

## Publish

Each capture becomes a `media` item in `results.json`: `{ "file": "<path>", "ac": "AC-n", "caption": "<state>", "link": "<live URL>" }`.
`link` is the Storybook story or route a reviewer can open; the report makes it the caption's link.
`verify-comment.mjs --results` uploads every file, stamps ` · AC-n · <sha>` on each caption, and keeps the strip's shape: one recording, two thumbnails, the rest under `+N more`.
Upload follows the `attach-media` skill; on an Amp orb its `amp-publish.sh` runs by itself after GitHub's 404.

## Gate

```bash
node "${CLAUDE_SKILL_DIR}/scripts/verify-comment.mjs" --pr <pr-url> --check [--ui] --media --media-fresh --repo-dir .
```

`--media` fails a PR whose diff changes a rendering file when the `aggregate` holds no screenshot or recording and no `media: not needed — <reason>` line.
An upload that failed leaves the region with no media, so it fails too: fix the upload and post again.
Atelier's merge gate prints `media_required` and refuses on the same rule (`prove --check --media`).

```text
✗ the report says "screenshot not attached (upload failed: 404)" and the PR merges
✓ the upload runs through amp-publish.sh, the screenshots are in the strip, the gate prints `report complete`
```
