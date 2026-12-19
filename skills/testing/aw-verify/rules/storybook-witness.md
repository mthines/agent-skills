---
title: Storybook witness — screenshots of the stories a diff adds or changes
impact: MEDIUM
tags: [aw-verify, storybook, media, screenshots]
---

# Storybook witness

Load this file when [`media-evidence.md`](./media-evidence.md) § Capture picks source 1.
It captures the stories a diff touches from the PR's Storybook preview; it grades nothing and opens no app.

## Steps

1. **Find the Storybook.** Use the first that exists:
   1. `--storybook <url>` on the call.
   2. The URL in the newest PR comment that carries `<!-- storybook-preview-comment -->`, or any comment naming "Storybook preview" with an `https://` link; strip the query.
   3. Neither → stop with `Needs you: fix-env — no Storybook preview URL on <pr-url>`; never invent a URL.
2. **Plan.** `node "${CLAUDE_SKILL_DIR}/scripts/story-plan.mjs" --base <base-ref> --storybook <url> --intent .agent/<branch>/intent.md --out .agent/<branch>/verify/stories.json`.
   It prints `STORIES: <n> planned (cap 8[, +k not captured]) [· recording: yes]`.
   One still per story the diff adds or changes, `Default` first; a change to a file's `title` or shared setup changes every story in it.
   `n` is 0 → [`media_not_needed`](./media-evidence.md#not-needed) with the reason `no story and no route renders <files>`.
3. **Capture.** Dispatch the `aw-tester` worker once ([`browser-verification.md` § Step 2](./browser-verification.md#step-2--run-the-browser-worker)) with this brief instead of a criteria file: for each entry of `stories.json`, open its `iframe` URL in the preview identity's session ([`auth.md`](./auth.md)), wait for `#storybook-root` to hold a child and fonts to load, and save a 1280 px wide screenshot to `.agent/<branch>/verify/shots/<export>.png`; interact with nothing.
   A story that shows Storybook's error overlay is a finding, not a screenshot: record it in `findings.jsonl`.
4. **Look once.** Build the contact sheet and view it ([`media-evidence.md` § Capture](./media-evidence.md#capture)).
5. **Fill `media`.** Per entry: `{ "file": "shots/<export>.png", "ac": "<ac>", "caption": "<name>", "link": "<link>" }`; `recording: yes` in the plan means one `screencast` walkthrough of the story that carries the interaction, linked to its `link`.

```text
✗ screenshot every story in the file, 31 calls
✓ stories.json lists the 3 stories the diff changed; the worker captures 3 iframe URLs; one contact sheet is viewed
✗ link: "http://localhost:6006/..."       # a reviewer cannot open it
✓ link: "https://<preview host>/?path=/story/workshop-designs-board--default"
```
