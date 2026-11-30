---
title: Test Placement — jsdom First, Storybook Only When It Earns It
impact: HIGH
tags:
  - storybook
  - jsdom
  - vitest
  - interaction-testing
  - test-placement
---

# Test Placement

Decide, per behavior, whether the test is a jsdom unit test (`<name>.test.tsx`) or a Storybook interaction test (`<name>.test.stories.tsx`).
jsdom is the default.
A behavior moves to Storybook only when jsdom cannot prove it, or when it records a design decision worth replaying.

**Why:** jsdom runs in milliseconds with no browser; a browser-mode play test costs seconds and needs Chromium — see [`references/test-placement.md`](../references/test-placement.md).

## Contents

- [Detect the jsdom runner](#detect-the-jsdom-runner)
- [Placement table](#placement-table)
- [Correct and incorrect](#correct-and-incorrect)
- [Design-decision story contract](#design-decision-story-contract)
- [Reuse story fixtures](#reuse-story-fixtures)
- [Validation checklist](#validation-checklist)

## Detect the jsdom runner

Run once in Phase 0.
Set `JSDOM_RUNNER` to `vitest`, `jest`, or `none`.

```bash
# Vitest / Jest present, and which DOM environment?
jq -r '(.devDependencies // {}) | keys[]' package.json | grep -E '^(vitest|jest|@testing-library/(react|react-native|user-event))$'
grep -rE "environment:\s*['\"](jsdom|happy-dom)['\"]" vitest.config.* vite.config.* 2>/dev/null
jq -e '.jest.testEnvironment' package.json 2>/dev/null   # Jest configured inline in package.json
grep -rE "testEnvironment:\s*['\"]jest-environment-jsdom['\"]|testEnvironment:\s*['\"]jsdom['\"]" jest.config.* 2>/dev/null
# Setup the template needs: jest-dom matchers and cleanup between tests.
grep -rE "jest-dom|afterEach\(cleanup\)|globals:\s*true" vitest.config.* vite.config.* vitest.setup.* setup*.ts 2>/dev/null
# File suffix the repo already uses.
ls **/*.test.tsx **/*.spec.tsx 2>/dev/null | head -3
```

| State                                                         | `JSDOM_RUNNER` | Action                                                                                                   |
| ------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------- |
| `vitest` + `jsdom` or `happy-dom` environment                 | `vitest`       | Emit `<name>.test.tsx` (or the repo's `.spec.tsx` suffix).                                               |
| `jest` + `jsdom` environment                                  | `jest`         | Same; swap `vi.fn` for `jest.fn` and imports accordingly.                                                |
| Vitest or Jest present, no DOM environment                    | `none`         | Do not edit the config. Treat as `none`.                                                                 |
| Runner found but jest-dom or cleanup missing                  | as above       | Keep the runner, and add `import "@testing-library/jest-dom/vitest"` (Jest: `@testing-library/jest-dom`) and `afterEach(cleanup)` to the test setup only with the user's approval. |
| React Native: `jest` with the `react-native` preset and `@testing-library/react-native` | `jest` | Counts as a runner for native logic tests; it has no DOM environment by design. |
| Neither present                                               | `none`         | Do **not** install anything. Put every behavior in Storybook and print one line recommending jsdom setup. |

## Placement table

Check the design-decision row first: a behavior that records a deliberate UX decision goes to Storybook even when a jsdom row below also matches it.
Then walk the other rows top to bottom; the first match wins.

| Behavior                                                                                                                                    | Goes to                                                    | Reason          |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------- |
| A deliberate UX decision reviewers should watch (e.g. "Escape closes but keeps the draft", "focus returns to the trigger")                  | Storybook, plus a jsdom assertion of the logic half        | design-decision |
| Callback fires or does not fire                                                                                                             | jsdom                                                      | logic           |
| Conditional render, validation message, `aria-*` attribute values                                                                           | jsdom                                                      | DOM state       |
| Disabled or loading blocks interaction                                                                                                      | jsdom                                                      | logic           |
| Controlled / uncontrolled state transition; key handlers not tied to layout (`Enter`, `Escape`)                                             | jsdom                                                      | DOM events      |
| Needs real layout: `getBoundingClientRect`, `ResizeObserver`, `IntersectionObserver`, scroll, overflow or truncation, popover flip           | Storybook                                                  | browser-only    |
| CSS-driven behavior: `:hover` / `:focus-visible` reveal, `pointer-events`, `visibility`, transitions, `animationend`, container queries     | Storybook                                                  | browser-only    |
| Focus trap or focus return across portals, tab order through real layout, drag-and-drop, clipboard, canvas                                  | Storybook                                                  | browser-only    |

When `JSDOM_RUNNER` is `none`, every row routes to Storybook.

## Correct and incorrect

Incorrect — logic-only behavior in a browser-mode story:

```tsx
// button.test.stories.tsx
export const ClickFiresOnClick: Story = {
  play: async ({ args, canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("button"));
    await expect(args.onClick).toHaveBeenCalledTimes(1);
  },
};
```

Correct — the same check in jsdom:

```tsx
// button.test.tsx
it("calls onClick once", async () => {
  const onClick = vi.fn();
  render(<Playground onClick={onClick}>Click me</Playground>);
  await userEvent.click(screen.getByRole("button", { name: /click me/i }));
  expect(onClick).toHaveBeenCalledTimes(1);
});
```

Incorrect — layout assertion in jsdom (`getBoundingClientRect` returns zeros, so this passes or fails for the wrong reason):

```tsx
expect(popover.getBoundingClientRect().top).toBeLessThan(trigger.getBoundingClientRect().top);
```

Correct — a Storybook story with a `Decision:` description (next section).

## Design-decision story contract

Every story in `.test.stories.tsx` satisfies one of two tests:

1. It names its browser-only reason in `parameters.docs.description.story` (`Browser-only: needs real layout.`).
2. It records a design decision: `parameters.docs.description.story` contains `Decision: … Why: …`.

Rules for a decision story:

- The export name states the decision: `EscapeKeepsDraft`, `FocusReturnsToTriggerOnClose`.
  Never `Test1` or `Works`.
- One decision per story.
- `step()` labels read as a narrative a designer can follow in the Interactions panel.

```tsx
export const EscapeKeepsDraft: Story = {
  parameters: {
    docs: {
      description: {
        story:
          "Decision: Escape closes the editor but keeps the draft. Why: losing typed text on an accidental keypress costs more than one extra click to discard.",
      },
    },
  },
  play: async ({ canvasElement, step }) => {
    /* steps: type a draft, press Escape, reopen, assert the draft is still there */
  },
};
```

```tsx
// Incorrect — no reason recorded, name says nothing.
export const Test3: Story = { play: async () => {} };
```

When the decision has non-trivial logic, add a jsdom assertion for the logic half too, so a regression fails in milliseconds.

## Reuse story fixtures

When `<name>.stories.tsx` exists, build the jsdom test from it with `composeStories` so args and decorators are not duplicated:

```tsx
import { composeStories } from "@storybook/react-vite";
import * as stories from "./button.stories";

const { Playground } = composeStories(stories);
```

When the adapter exposes no `composeStories` (check the adapter's exports), import the component directly.

## Validation checklist

- [ ] `JSDOM_RUNNER` detected and declared inline before writing.
- [ ] Every behavior classified with a reason, and the table shown to the user.
- [ ] No logic-only behavior in `.test.stories.tsx`.
- [ ] No layout or CSS assertion in `.test.tsx`.
- [ ] Every story in `.test.stories.tsx` has a browser-only reason or a `Decision:/Why:` description.
- [ ] No `.test.stories.tsx` written when every behavior is jsdom-provable.
