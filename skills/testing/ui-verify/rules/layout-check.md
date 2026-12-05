---
title: Layout check — overlap, clipped text, and overflow at several widths, and it caps the verdict
impact: HIGH
tags:
  - ui-verify
  - layout
  - responsive
  - overlap
  - overflow
  - regression
---

# Layout check

Overlapping content is broken: text sitting on top of a tag, badge, or icon; a label truncated so its meaning is lost; a page that scrolls horizontally; a layout that breaks at a width real users hit.
This check measures all four, automatically, at several viewport widths, on every spec the happy-path run passed.
**Unlike the adversarial pass and the motion profile, a layout finding caps the verdict** — see [§ The check caps the verdict](#the-check-caps-the-verdict) and [`findings.md`](../../aw-verify/rules/findings.md).
[`scripts/layout-check-probe.js`](../scripts/layout-check-probe.js) measures in the page; [`scripts/grade-layout.mjs`](../scripts/grade-layout.mjs) turns the numbers into findings with fixed severity.
Trigger: [dash0hq/dash0#30955](https://github.com/dash0hq/dash0/pull/30955) shipped a breadcrumb where a "Managed agent" tag overlapped the agent name, and the browser proof passed anyway — the spec's `**Expected:**` items were all true, and nothing looked at whether the page was also legible. This check is the missing look.

## Contents

- [The check caps the verdict](#the-check-caps-the-verdict)
- [Inputs](#inputs)
- [Step 1: Pick the viewports and targets](#step-1-pick-the-viewports-and-targets)
- [Step 2: Collect at each viewport](#step-2-collect-at-each-viewport)
- [Step 3: Grade and return](#step-3-grade-and-return)
- [Visual review of the screenshots](#visual-review-of-the-screenshots)
- [False positives: what is never a finding](#false-positives-what-is-never-a-finding)
- [Driver capabilities](#driver-capabilities)
- [Configuration](#configuration)
- [Opt-out](#opt-out)

## The check caps the verdict

Every other pass in this skill — adversarial, motion, theme pair — reports in a side block that never changes `verdict`, because those passes probe *beyond* what the spec promised.
This check is different: a spec that passes while its own screen overlaps or overflows did not actually observe what the user sees, so a `layout:` finding is reported **as a `ui-verify` finding for `aw-verify` to fold into `findings.jsonl`**, with `severity: high` always (never `low` — [`findings.md`](../../aw-verify/rules/findings.md) already caps a `report.md` verdict at `❌ not verified` for an open `high` finding, so this check adds no new verdict rule — it only ensures overlap, clipped text, and overflow are graded at the severity that was always meant to block a merge).

```text
✗ layout: findings: [{kind: overlap, severity: low}] → Notes: a minor overlap, fine to merge     # #30955 again
✓ layout: findings: [{kind: overlap, severity: high}] → aw-verify fix-loop fixes it, re-verifies, then merges
```

`aw-verify`'s existing fix loop ([`fix-loop.md`](../../aw-verify/rules/fix-loop.md)) already fixes any open `high`/`critical` finding before it reports a final verdict, and `atelier`'s Proof step already refuses a `❌ Not verified` report at the merge gate ([`atelier`'s Ready § Proof](../../../workflow/atelier/rules/stage-1-ready.md#proof)).
This check needs no separate loop of its own: it only has to report at the right severity, once, for the two existing gates to do the rest.

## Inputs

| Input | Source |
| --- | --- |
| `Aw-Target file:` / `Specs file:` | The Step 3 files from [`runner.md`](./runner.md). |
| `Layout specs:` | The spec ids whose happy-path `result` was `pass` — the same universe the adversarial pass probes. |
| `Viewports:` | `.agents/aw/ui.yml`'s `layout.viewports`, or the [default table](#configuration). |
| `Output dir:` | `.agent/{branch}/.ui-verify/layout/`. |

## Step 1: Pick the viewports and targets

1. Read `layout.viewports` from `.agents/aw/ui.yml` ([§ Configuration](#configuration)); absent → the three defaults (`mobile` 375, `tablet` 768, `desktop` 1440).
2. For every spec in `Layout specs:`, plan one row per configured viewport: `LC-NN | Spec-N | viewport · width`.
3. Cap at `layout.max_specs` (default 6, most-recently-changed route first) × every viewport — a run with 20 passing specs still measures at most 6 × 3 = 18 collections, never one per spec unconditionally; name any spec left out in `notes`.

```text
✅ RIGHT — LC-01 · Spec-1 · mobile · 375px      LC-02 · Spec-1 · tablet · 768px      LC-03 · Spec-1 · desktop · 1440px
❌ WRONG — one collection at whatever width the happy-path screenshot already used   # misses the widths that actually break
```

## Step 2: Collect at each viewport

**Playwright driver.**

1. Copy [`templates/layout-check.spec.ts.template`](../templates/layout-check.spec.ts.template) to `<output dir>/layout.spec.ts`, replacing its worked example with one `test()` per plan row, reusing the spec's already-reached route (navigate once, then resize — a layout bug is about space, not a fresh page load).
2. Write `<output dir>/playwright.config.ts` the same shape as [`adversarial.md` Step 3 item 2](./adversarial.md#step-3-run-the-probes), `testMatch: 'layout.spec.ts'`.
3. Link the repo's or `aw-tester`'s Playwright install exactly as the adversarial pass does; with neither, `status: skipped` reason `no playwright install`.
4. Export `LC_OUT`, `LC_BASE_URL`, `LC_STORAGE_STATE`, `LC_BYPASS_NAME`, `LC_BYPASS_ENV`, `LC_EXCLUDE_SELECTORS` (JSON array, `layout.exclude_selectors`), `LC_MIN_RATIO` (`layout.min_intersection_ratio`), `LC_OVERFLOW_TOLERANCE` (`layout.overflow_tolerance_px`).
5. Run `"$(cat "<Playwright bin>")" test --config "<output dir>/playwright.config.ts"`; each test sets its viewport with `page.setViewportSize`, injects [`scripts/layout-check-probe.js`](../scripts/layout-check-probe.js) with `page.evaluate`, calls `window.__layoutCheckProbe.collect({...})`, and appends one line to `<output dir>/results.jsonl`: `{id, spec, viewport, width, findings}` — the probe's own return shape, keyed by the plan row.
6. Full-page screenshot per row into `<output dir>/captures/lc-<NN>-<viewport>.png`, always — a layout finding without the image is not reviewable; a passing row keeps its image too unless `--no-screenshots`.

**Chrome driver.** Per plan row: resize in-session (the extension's own resize, when available — [`adversarial.md` § Driver capabilities](./adversarial.md#driver-capabilities) notes when it cannot), inject the probe with `javascript_tool`, call `__layoutCheckProbe.collect({...})`, screenshot, append the same JSON line.
A Chrome session that cannot resize the window skips the check with reason `chrome driver: cannot resize window`, never a silent single-width pass.

## Step 3: Grade and return

```bash
node <this skill>/scripts/grade-layout.mjs "<output dir>/results.jsonl"
```

Returns a `layout:` block: `status` (`ran` | `partial` | `skipped`, same meaning as the adversarial block), `viewports_checked`, `findings` (each `id`, `spec`, `viewport`, `kind`, `severity: high`, `expected`, `actual`), `passed`.
Relay it verbatim in the report under a **Layout** heading, after the adversarial pass, with each finding's before/after screenshot.
Hand every finding to `aw-verify`'s findings file per [`findings.md`](../../aw-verify/rules/findings.md) — `kind: layout`, `severity: high`, `surface` the spec's changed target, `evidence` the viewport's screenshot.

| `kind` returned by the probe | Means |
| --- | --- |
| `overlap` | Two pieces of visible text (or a text node and a non-decorative sibling) occupy overlapping space above the configured intersection ratio |
| `clipped` | Text is visually truncated (`overflow: hidden` + `text-overflow: ellipsis`, or a fixed box with `overflow-x: hidden`) with no `title`, `aria-label`, or tooltip carrying the full value |
| `overflow` | `scrollWidth` exceeds `clientWidth` past the configured tolerance, on the document or an element with visible text — the page (or a region) scrolls horizontally |

## Visual review of the screenshots

The probe catches what a bounding-box intersection or a `scrollWidth` comparison can see; it does not catch every way a layout looks wrong (cramped spacing, a button's label wrapping into two lines while a sibling's does not, icon misalignment).
So **every UI change's proof carries an explicit acceptance line for the screenshots**, not only the automated block: before reporting [Step 5 of `runner.md`](./runner.md#step-5-report-the-verdict), open every full-page screenshot this run captured — the happy-path `--auto-capture` images and this check's per-viewport captures — and confirm, for each, that no two pieces of content overlap and the layout holds at that width.
A reviewer who only reads `layout: status: ran, findings: []` has not verified the screenshots; opening them is the acceptance criterion:

```text
✗ layout: findings: [] → report ✅ Verified          # nobody looked at the images; the probe's thresholds can miss a near-miss
✓ layout: findings: [] → opened lc-01-mobile.png, lc-02-tablet.png, lc-03-desktop.png — no overlap, no overflow, no clipped text → report ✅ Verified
```

A visual-only problem the probe cannot name (not an overlap, not overflow, not clipped text — e.g., cramped spacing that still reads) is a `ux` finding ([`findings.md`](../../aw-verify/rules/findings.md)'s `ux` kind), not a `layout` one, and follows that kind's severity rules — it does not cap the verdict by itself.

## False positives: what is never a finding

Keeping the false-positive rate low matters as much as catching the real ones — a check that cries wolf gets its findings waved through, which is the failure this whole feature exists to prevent.

| Never a finding | Why |
| --- | --- |
| A `role="tooltip"`, `role="dialog"`, `role="alertdialog"`, or `[popover]` element overlapping the content it annotates | Intentional: a tooltip, popover, or native popover is supposed to sit on top of something |
| An `aria-hidden="true"` element overlapping visible content | Decorative or duplicated for assistive tech, never user-visible text competing for space |
| An ancestor–descendant pair (a container and the text inside it) | Not an overlap — nesting is normal layout, not a collision |
| An element matched by `layout.exclude_selectors` | The repo's own list of known intentional overlays — [§ Configuration](#configuration) |
| Clipped text that has a `title`, `aria-label`, or a tooltip carrying the full value | The meaning is not hidden; a reader can still get it |
| An overlap below `layout.min_intersection_ratio` (default 0.15) | Two elements' boxes touching at a shared border or a one-pixel anti-aliasing seam is not the user-visible collision this check exists for |
| An overflow within `layout.overflow_tolerance_px` (default 1) | Sub-pixel rounding, not a scrollbar a user would see |

## Driver capabilities

| Measurement | Playwright | Chrome |
| --- | --- | --- |
| inject probe, collect overlap/overflow/clipped findings | yes | yes |
| resize viewport | yes | yes, when the extension can resize the window; otherwise skipped with reason |
| screenshot per viewport | yes | yes |

Never work around a missing capability with page scripts; report what was not measured, same as the adversarial pass and the motion profile.

## Configuration

An optional `layout:` block in the committed `.agents/aw/ui.yml` tunes the check (personal overrides merge per the `aw-verify` skill's `rules/config.md`).
Every key is optional; an absent block means the defaults below.

```yaml
layout:
  enabled: true                   # see § Opt-out — never set to false without a reason
  viewports:                      # name, width (px); height defaults to 900
    - { name: mobile, width: 375 }
    - { name: tablet, width: 768 }
    - { name: desktop, width: 1440 }
  max_specs: 6
  min_intersection_ratio: 0.15    # 0–1; the smaller element's area that must be covered to count as overlap
  overflow_tolerance_px: 1
  exclude_selectors:              # CSS selectors for the repo's own known-intentional overlays, beyond the built-in tooltip/dialog/popover/aria-hidden roles
    - '[data-decorative-badge]'
```

## Opt-out

This check is on for every repo `ui-verify` treats as a UI diff.
The **only** way to turn it off is a committed `.agents/aw/ui.yml` with `layout: { enabled: false, reason: "<why>" }` — both keys required; `enabled: false` with no `reason` is read as `enabled: true` (the default) and the check still runs.
Never pass a CLI flag to skip it for one run: there is none, because a per-run skip is exactly the silent downgrade this feature closes — the same gap that let [#30955](https://github.com/dash0hq/dash0/pull/30955) merge.
A repo that opts out still gets the adversarial pass's own `overflow` oracle ([`adversarial.md`](./adversarial.md)), which is unaffected — that oracle never capped the verdict and still does not.

```yaml
# ✗ no reason — read as enabled: true, the check still runs
layout: { enabled: false }
# ✓
layout: { enabled: false, reason: "canvas-rendered report; no DOM text boxes to measure" }
```
