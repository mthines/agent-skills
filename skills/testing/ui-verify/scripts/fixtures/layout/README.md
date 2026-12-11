# Layout check fixtures

Ten static pages, each isolating one thing [`layout-check-probe.js`](../../layout-check-probe.js) must get right.
`prove-regression.mjs` beside this file runs the real probe against every one of them in a headless Chrome and asserts the expected verdict — the end-to-end proof that the check catches the regression it was built for, not just a unit test of the grading thresholds (`grade-layout.mjs --self-test` is that unit test, run by L1 `G114` on every PR).

| Fixture | What it reproduces | Expected |
| --- | --- | --- |
| `breadcrumb-overlap.html` | [dash0hq/dash0#30955](https://github.com/dash0hq/dash0/pull/30955): a "Managed agent" tag pulled left with a negative margin lands on top of the agent name at a common width | `overlap` finding |
| `breadcrumb-fixed.html` | The same breadcrumb with the margin bug removed | clean |
| `tooltip-overlay.html` | A `role="tooltip"` that intentionally overlaps the label it annotates | clean — built-in overlay roles are excluded before grading, never flagged |
| `overflow.html` | A flex row of nav items wider than the viewport, no wrapping | `overflow` finding at 375px, clean at 1440px |
| `clipped.html` | `text-overflow: ellipsis` with no `title`, `aria-label`, or tooltip fallback | `clipped` finding |
| `clipped-with-title.html` | The same truncation with a `title` attribute carrying the full text | clean — a fallback exists, so the meaning is not hidden |
| `button-over-content.html` | A floating button positioned on top of a paragraph | `overlap` finding |
| `scrolled-list.html` | Rows below their scroll container's box, geometrically over a footer | clean — the container clips them |
| `veiled.html` | Two overlapping labels under an opaque veil with no text | clean — the user sees neither |
| `sr-only.html` | A screen-reader-only label over its visible sibling | clean — 1 px is never seen |

## Running the proof

```bash
node skills/testing/ui-verify/scripts/fixtures/layout/prove-regression.mjs
```

Needs a local Chrome or Chromium (`CHROME_BIN`, or one of the common install paths the script checks). Not part of `node scripts/eval/l1.mjs` — a live browser is too heavy and too environment-dependent for the free, deterministic L1 gate; `grade-layout.mjs --self-test` covers the grading logic there instead, over canned probe output shaped like this proof's real results.
