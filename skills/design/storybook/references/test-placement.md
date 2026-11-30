# Test placement — why jsdom first

Rationale for [`rules/test-placement.md`](../rules/test-placement.md).

## Cost

- A jsdom test runs in-process in milliseconds and needs no browser download.
- A Storybook play test in browser mode needs Playwright and Chromium, and takes seconds per story.
- A callback, disabled-state, or validation-message check proves the same thing in either environment, so the cheaper one wins.

## What jsdom cannot prove

- No layout engine: `getBoundingClientRect` returns zeros, so positioning, flip, overflow, and truncation are unverifiable.
- No full CSS cascade: `:hover`, `:focus-visible`, `pointer-events`, container queries, and transitions do not behave as in a browser.
- No `ResizeObserver` or `IntersectionObserver` without a stub, and a stub proves the stub.
- Focus across portals and real tab order depend on layout.

These behaviors need a real browser, so they live in Storybook.

## What Storybook adds beyond a browser

The Interactions panel replays a `play` function step by step.
A designer or reviewer can watch "Escape keeps the draft" run against the real component, without reading test code.
That makes a story a living record of a design decision, which a jsdom test does not provide.
The decision contract (`Decision: … Why: …`) keeps that record explicit.

## Alternative that lost

Put every behavior in `.test.stories.tsx` (the previous default).
It runs everything in the browser, so a Button with three logic checks paid for a browser run, and reviewers had to scan logic checks to find the stories that mattered.
