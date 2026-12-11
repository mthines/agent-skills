---
surfaces: ui
applies-to: **/*.tsx, **/*.jsx, **/*.vue, **/*.svelte, **/*.css, **/*.scss
---

# UI component

Applies when a criterion has a `ui` surface, or the diff changes a component or stylesheet.
Each item below names what the region must establish; write it as a criterion on this component, with its own target and a base clause.
Read the repo's design system first (tokens, primitives, the nearest existing component like this one), because three items name them.
Prove an item with a component test when one can render it (Storybook interaction tests in a real browser for layout, focus, and motion; jsdom for state), and with `ui` only when it needs the running app.

## Items

- `primary-task` — a user completes the component's main task with a pointer and with the keyboard alone, and the result is visible — proof: test|ui
- `disclosure` — the first view shows only what the primary task needs, with one primary action; secondary and advanced options sit behind a disclosure (a menu, an Advanced section, a second step) — proof: test|ui
- `states` — the loading, empty, error, disabled, and overlong-content states each render without clipping, overflow, or layout shift at 320 px and 1280 px wide — proof: test|ui
- `keyboard` — every control is reached by Tab in visual order, operates with the keys its role expects (Enter, Space, Escape, arrows), and shows a visible focus ring — proof: test|ui
- `a11y` — an axe scan of the page with the component rendered reports no serious or critical violations, and every control has an accessible name — proof: test|ui
- `tokens` — the change adds no raw color, spacing, radius, shadow, or font-size value; every one comes from the repo's existing tokens — proof: test
- `consistency` — side-by-side screenshots with the nearest existing component (name it) show the same spacing scale, radius, type ramp, and color roles, and it is built from the existing primitives (name them) — proof: test|ui
- `motion` — any animation stops or shortens under prefers-reduced-motion and never moves layout under the pointer — proof: test|ui

## Write each item as a criterion

```text
✗ - AC-4 [ui:/settings/team] The invite dialog is accessible — proof: ui            # names no observable outcome
✓ - AC-4 [ui:/settings/team]{apps/web/team/InviteDialog.tsx} Tab moves Email → Role → Send → Cancel, Escape closes the dialog and returns focus to "Invite", and each control shows the focus ring (base: focus escapes behind the dialog) — proof: ui
✗ - AC-5 [lib:InviteDialog] Uses design tokens — proof: test `true`
✓ - AC-5 [lib:InviteDialog]{apps/web/team/**} Adds no raw hex, px, or rem value — proof: test `! git diff origin/main -- apps/web/team | grep -E '^\+.*(#[0-9a-fA-F]{3,8}\b|[0-9]+px|[0-9.]+rem)'`
```

Mark an item `n/a` only when the component cannot have it, with the reason: `motion=n/a — no animation`, `states=n/a — static copy, no data`, `disclosure=n/a — a single button`.
A reason like "out of scope" or "later" is not one: write the criterion.

```text
Covers ui-component: primary-task=AC-1; disclosure=AC-7; states=AC-2; keyboard=AC-4; a11y=AC-3; tokens=AC-5; consistency=AC-6; motion=n/a — no animation
```
