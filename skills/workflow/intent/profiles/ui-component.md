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
- `disclosure` — the first view shows only what the primary task needs, with one emphasized action; choose each button's variant and color by its semantics, following the design system and the nearest existing equivalent: Save and Update use the primary variant, Cancel and Back use secondary or neutral styling, and Delete and Archive use the established destructive variant (for example, red), even when they are the main action; verify the rendered colors against those roles, because using tokens alone does not prove the right action is emphasized; secondary tasks and advanced options sit behind a disclosure (a menu, an Advanced section, a second step) — proof: test|ui
- `states` — the loading, empty, error, disabled, and overlong-content states each render, and none shifts the layout around it when it appears — proof: test|ui
- `layout` — in the page it ships on, at 375, 768, and 1280 px wide and in every state above, no element of the change overlaps, covers, or is covered by other content, no label is clipped without a tooltip or wrap, and the page gains no horizontal scroll; measured from element boxes (ui-verify's `layout-check-probe.js`), never judged from a screenshot, and never in an isolated story, which has no neighbours to overlap — proof: ui|test
- `keyboard` — every control is reached by Tab in visual order, operates with the keys its role expects (Enter, Space, Escape, arrows), and shows a visible focus ring — proof: test|ui
- `a11y` — an axe scan of the page with the component rendered reports no serious or critical violations, and every control has an accessible name — proof: test|ui
- `tokens` — the change adds no raw color, spacing, radius, shadow, or font-size value; every one comes from the repo's existing tokens. Prove it with the repo's own lint rule or token check when it has one; a grep over the diff's added lines is the fallback — proof: test
- `consistency` — side-by-side screenshots with the nearest existing component (name it) show the same spacing scale, radius, type ramp, and color roles, and it is built from the existing primitives (name them) — proof: test|ui
- `repeat` — pressing each action twice fast, or submitting twice, has the effect of one press: one request, one record, one toast — proof: test|ui
- `interrupt` — leaving mid-flow (navigate away, reload, close the dialog) and coming back shows a consistent state: nothing half-saved, no stuck spinner, and either the draft or a clean start — proof: test|ui
- `retry` — when the request fails, the user sees what failed, keeps what they entered, and a retry succeeds without duplicating the first attempt's effect — proof: test|ui
- `invalid-input` — wrong, empty, overlong, and pasted-with-whitespace input shows a message on the field, keeps the entered values, and sends nothing — proof: test|ui
- `motion` — any animation stops or shortens under prefers-reduced-motion and never moves layout under the pointer — proof: test|ui

## Write each item as a criterion

```text
✗ - AC-4 [ui:/settings/team] The invite dialog is accessible — proof: ui            # names no observable outcome
✓ - AC-4 [ui:/settings/team]{apps/web/team/InviteDialog.tsx} Tab moves Email → Role → Send → Cancel, Escape closes the dialog and returns focus to "Invite", and each control shows the focus ring (base: focus escapes behind the dialog) — proof: ui
✗ - AC-5 [lib:InviteDialog] Uses design tokens — proof: test `true`
✓ - AC-5 [lib:InviteDialog]{apps/web/team/**} Adds no raw hex, px, or rem value — proof: test `! git diff origin/main -- apps/web/team | grep -E '^\+.*(#[0-9a-fA-F]{3,8}\b|[0-9]+px|[0-9.]+rem)'`
✗ - AC-7 [ui:/settings/team] Send and Cancel use design-system tokens — proof: ui
✓ - AC-7 [ui:/settings/team]{apps/web/team/InviteDialog.tsx} Send renders with the design system's primary color and Cancel with its secondary color (base: Cancel is primary and Send is secondary) — proof: ui
✗ - AC-7 [ui:/settings/team] Delete is the main action, so it uses the primary brand color — proof: ui
✓ - AC-7 [ui:/settings/team]{apps/web/team/DeleteMemberDialog.tsx} Delete renders red with the same destructive variant as the existing DeleteTeamDialog, and Cancel stays neutral (base: Delete uses the primary brand color) — proof: ui
```

Mark an item `n/a` only when the component cannot have it, with the reason: `motion=n/a — no animation`, `states=n/a — static copy, no data`, `disclosure=n/a — no actions or options`, `retry=n/a — no request`, `invalid-input=n/a — no input`, `interrupt=n/a — completes in one action`.
A change that adds no markup, style, or control (a logic or layout-rule fix in a `.tsx` file) cannot have most items: mark them `n/a` with that reason (`tokens=n/a — adds no style`, `keyboard=n/a — adds no control`) instead of writing a criterion that only restates a passing build.
A reason like "out of scope" or "later" is not one: write the criterion.

```text
Covers ui-component: primary-task=AC-1; disclosure=AC-7; states=AC-2; layout=AC-8; keyboard=AC-4; a11y=AC-3; tokens=AC-5; consistency=AC-6; repeat=AC-9; interrupt=AC-10; retry=AC-11; invalid-input=AC-12; motion=n/a — no animation
```

One criterion may cover several items when one proof checks them all: `repeat=AC-9; retry=AC-9`.
