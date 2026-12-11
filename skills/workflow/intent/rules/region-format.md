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
Sealed: <hash>                    # written by --seal, never by hand
- AC-<n> [<kind>:<target>]{<glob>, <glob>} <statement> — proof: <method> [`<command>`]
<!-- /intent -->
```

| Part | Rule |
| --- | --- |
| `Done when:` | exactly one, non-empty |
| `Sealed:` | at most one; `--check` fails when it no longer matches the Done line and the rows |
| `AC-<n>` | unique in the region; an optional `[ ]` or `[x]` checkbox may precede it |
| `<kind>` | one of `ui`, `api`, `worker`, `cli`, `lib`, `data`, `telemetry`, `docs`, `human` |
| `<target>` | non-empty: a route, `METHOD path`, component, file, signal name, or role |
| `{<globs>}` | optional, directly after the surface; comma-separated; `**` spans directories, `*` stays in one segment |
| ` — proof: ` | an em dash, then one of `test`, `ui`, `api`, `telemetry`, `human` |
| `` `<command>` `` | only on `test`; required before `--seal` |

The seal covers the Done line and every row's id, surface, globs, statement, method, and command.
Prose in or around the region and a ticked checkbox do not change it.
A line that starts with an `AC-<n>` (bare, `*`, `+`, or numbered) and is not a `- ` row is an error.
A body holds exactly one intent region; a marker counts only on a line of its own.

```text
✗ - AC-1 Admin sees a toggle — proof: ui                         # no surface: unparsable
✗ - AC-1 [ui:/settings/sso] Admin sees a toggle — proof: ui `true` # a command on a ui proof
✗ - AC-2 [lib:x]{x/**} X works — proof: test                     # cannot be sealed: no command
✓ - AC-2 [lib:x]{x/**} X works — proof: test `pnpm vitest run x`
```
