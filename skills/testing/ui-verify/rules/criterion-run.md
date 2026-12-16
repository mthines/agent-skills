---
title: Criterion run — explore to each sealed ui outcome, grade it with evidence
impact: HIGH
tags:
  - ui-verify
  - aw-tester
  - intent
  - grading
---

# Criterion run

The browser worker ([`aw-tester`](../agents/aw-tester.agent.md)) runs sealed `ui` criteria against a live app.
It reads each row, works out the clicks on the live page, and grades the outcome the row names, under one rule: **the route is flexible, the outcome is not.**
This file is the contract every driver follows; [`probe.md`](./probe.md) is how Playwright carries it out.

## 1. Input

The caller writes `.agent/{branch}/verify/ui.md`: every `ui` row of the sealed `intent:v1` region, verbatim, each optionally followed by one indented `hints:` line, plus a target file ([`aw-tester.agent.md` § Inputs](../agents/aw-tester.agent.md#inputs)).

```markdown
- AC-4 [ui:/settings/team]{apps/web/team/**} Escape closes the Invite dialog and focus returns to "Invite" (base: Escape does nothing) — proof: ui
  hints: {role: "button", name: "Invite"} opens it; the dialog is {role: "dialog", name: "Invite member"}
```

Parse each row into:

| Field | From |
| --- | --- |
| `id` | `AC-<n>` |
| `start` | the `[ui:<route>]` target; resolve `{placeholder}` against the target file's `fixtures.references` |
| `target` | the control or region the statement acts on, in the statement's words (`the Invite dialog`) |
| `outcomes` | each observable claim the statement makes, numbered `O1`, `O2`, …; a claim of the form `` `METHOD /path` returns NNN `` is a network outcome |
| `base` | the `(base: …)` clause, when present: what the run must **not** see |
| `hints` | the `hints:` line: locators and navigation quirks, tried first |

A row with no observable outcome is never guessed at: § 5 row 1 grades it, and the run moves to the next row.
Never add an outcome the row does not name, and never drop one it does.

## 2. Explore

1. Navigate to `start`, absolute against `base_url`.
2. Perform the actions the statement implies, resolving each control from the page's accessibility tree: role and name first, then label, placeholder, text, test id; `hints` first when present.
   A locator must match exactly one element; when it matches several, name the instance or scope it to a container, never take the first.
   Never a CSS selector, `nth-child`, or XPath.
3. **The action on `target` is performed as the statement says**: the named action on the named control, with no detour.
   When `target` is missing or the action cannot be performed, stop: the criterion fails with reason `target: <what was missing>`, unless § 4 applies.
4. Every other action is route: reach the state the statement needs any way that works, recording each action no row names as a deviation (`added`).
5. **Detours never mutate.** A route action may navigate, open, expand, close, dismiss, scroll, or focus; it never submits, saves, creates, deletes, or sends unless the statement says so.
6. Judge each outcome against the final page, and each network outcome against the requests recorded since `start` loaded: `observed`, `not-observed`, or `unreachable`, with evidence (§ 3).
   When the row has a `base`, the run that shows the base behavior is `not-observed`.
7. Record `changed: exercised` with the evidence line showing the run acted on or observed `target`, else `changed: not-exercised`.

**Budget:** at most 25 actions per criterion; when it runs out, the remaining outcomes are `unreachable` with cause `budget`.

**Mutations run once.** An action that saves, submits, creates, deletes, sends, or changes a persisted setting is a mutation; when the wording or the control leaves it unclear, treat it as one until it is performed.
An action that fired a `POST`, `PUT`, `PATCH`, or `DELETE` to the app's origins was a mutation; one that fired none and only opened a dialog, menu, or popover was not.
Perform each mutation exactly once per criterion; a driver that re-launches from `start` replays only the non-mutating actions since the last mutation.

Never type a credential, and never navigate off the `base_url` origin.

## 3. Evidence

An `observed` outcome carries at least one evidence line:

| Form | Example |
| --- | --- |
| `locator: <single-braces locator> — <state>` | `locator: {role: "heading", name: "Q3 revenue"} — visible` |
| `network: METHOD /path → NNN` | `network: PATCH /api/dashboards/d-42 → 200` |
| `text: "<excerpt ≤ 200 chars>" in <single-braces locator>` | `text: "Saved 2 seconds ago" in {role: "status"}` |
| `capture: <path> — <what the image shows>` | `capture: .agent/feat-x/verify/shots/AC-1.png — the title no longer overlaps the toolbar at 320 px` |

`capture:` alone is evidence **only** for an outcome about visual layout (overflow, overlap, alignment, clipping); every other outcome needs a `locator:`, `network:`, or `text:` line.
An outcome graded `observed` without admissible evidence is `not-observed`.
Evidence must sit on `target` or its direct effect: the same outcome on a different instance (another row, a same-named nav entry) is `not-observed`.

```yaml
# ✅ RIGHT — names the instance the change touches
evidence: 'text: "1,402 px" in {role: "region", name: "List all services in catalog"}'
# ❌ WRONG — a same-named element the change did not touch
evidence: 'locator: {testid: "agent_activity.tool_step"} — visible'
```

## 4. Unreachable — the closed list

An outcome or the `target` action is `unreachable` only for one of these causes, named in `reason`:

1. **auth**: the session could not be established (`auth-refresh-failed`, or a login screen on the Chrome driver).
2. **feature flag**: a flag the criterion or the target's `fixtures` name is off on the target.
3. **seed data**: a record the criterion or the target's `fixtures` name does not exist, and no action the statement implies creates it.
4. **environment**: the target origin is unreachable, or an endpoint the change does not touch returned a 5xx.
5. **budget**: the action or probe budget ran out.
6. **runner limit**: `transient state lost`, when an action after a performed mutation acts on UI the mutation left open (a toast's action, a success dialog), which a driver that re-launches cannot reach again.

Every other reason the run could not observe an outcome is `not-observed`, and fails the criterion.

## 5. Grading

Grade each criterion by the first row that matches:

| # | Condition | `result` | `reason` |
| --- | --- | --- | --- |
| 1 | the row names no claim a person could confirm on the page or in a request (`works correctly`, `looks better`, `is improved`) | `skipped` | `malformed criterion: no observable outcome` |
| 2 | the `target` action was missing or not performed as the statement says, for a cause outside § 4 | `fail` | `target: <what happened>` |
| 3 | an outcome is `not-observed` | `fail` | `O<n> not observed: <what was seen instead>` |
| 4 | an outcome or the `target` action is `unreachable` | `skipped` | `unreachable: <cause>` |
| 5 | `changed: not-exercised` | `fail` | `target not exercised: <target>` |
| 6 | otherwise | `pass` | — |

A § 4 cause grades `skipped` even when it stopped the run before `target`, while a real non-observation still fails whatever else was unreachable.
Route deviations never fail a criterion; they are listed so a reviewer sees the path the run took.
A layout finding on a passing criterion fails it in `aw-verify`, not here ([`layout-check.md`](./layout-check.md#the-check-caps-the-verdict)).

## 6. Verdict

The worker's terminal deliverable is this YAML block and nothing after it:

```yaml
verdict: green | red | inconclusive     # green: all pass; red: any fail; inconclusive: none fail, some skipped
criteria:
  - id: AC-4
    result: pass | fail | skipped
    reason: <one line; omit on pass>
    changed: exercised | not-exercised
    changed_evidence: 'locator: {role: "dialog", name: "Invite member"} — opened, then closed by Escape'
    outcomes:
      - id: O1
        result: observed | not-observed | unreachable
        evidence: 'locator: {role: "dialog", name: "Invite member"} — absent'
    route:                                # the resolved actions, in order — aw-verify's smoke compile replays them
      - {action: click, locator: {role: "button", name: "Invite"}}
      - {action: press, locator: {role: "dialog", name: "Invite member"}, value: Escape}
    mutations: none | [<1-based route positions>]
    deviations:                           # omit when none
      - {kind: added, note: dismissed the cookie banner}
    shot: .agent/<branch>/verify/shots/AC-4.png
    diagnostics: |                        # only on fail; at most 30 lines
      last network response: POST /api/invites → 500
window_end: <UTC ISO-8601 at end of grading>
log_end: {<log path>: <bytes>}            # omit without log paths
walkthrough:                              # omit when not recorded
  file: .agent/<branch>/verify/recordings/walkthrough.mp4
  ac: AC-4                                # comma-separated IDs visible in the clip
  caption: Open the invitation form and dismiss it with Escape
notes: <optional one paragraph>
```

- Every outcome is listed, in row order; an outcome the run never reached is `unreachable` with its § 4 cause, or `not-observed`.
- `evidence` is required on every outcome: the § 3 line on `observed`, what was seen instead on `not-observed`, the § 4 cause on `unreachable`.
- A capture or recording that failed to write is a `notes` line, never a failed criterion.
- No silent skips: every `skipped` has a `reason`.
