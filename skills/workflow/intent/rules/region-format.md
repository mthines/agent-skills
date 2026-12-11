---
title: Region format — the intent:v1 grammar intent.mjs parses
impact: HIGH
tags: [intent, format, contract]
---

# Region format

`intent.mjs` parses this region; any row it cannot parse is an error, never skipped.

## Intent region

```text
<!-- intent:v1 -->
Done when: <one sentence>
- AC-<n> [<kind>:<target>]{<glob>, <glob>} <statement> — proof: <method>
<!-- /intent -->
```

| Part | Rule |
| --- | --- |
| `Done when:` | exactly one, non-empty |
| `AC-<n>` | unique in the region; an optional `[ ]` or `[x]` checkbox may precede it |
| `<kind>` | one of `ui`, `api`, `worker`, `cli`, `lib`, `data`, `telemetry`, `docs`, `human` |
| `<target>` | non-empty: a route, `METHOD path`, component, signal name, or role |
| `{<globs>}` | optional, directly after the surface; comma-separated; `**` spans directories, `*` stays in one segment |
| ` — proof: ` | an em dash, then one of `test`, `ui`, `api`, `telemetry`, `human` |

Prose may sit inside the region, but a line that starts with an `AC-<n>` (bare, `*`, `+`, or numbered) and is not a `- ` row is an error.
A body holds exactly one intent region.
A marker counts only on a line of its own, so a marker quoted in prose or inline code never opens a second region.

```text
✗ - AC-1 Admin sees a toggle — proof: ui                       # no surface: unparsable
✗ - AC-1 [ui:/settings/sso] Admin sees a toggle — proof: manual  # unknown method
✓ - AC-1 [ui:/settings/sso]{apps/web/settings/sso/**} Admin sees a toggle — proof: ui
```
