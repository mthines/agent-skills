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
Door: two-way — <why> | one-way:<flag-contained|outward|irreversible> — <why>
Covers <profile>: <item>=AC-<n>[ AC-<m>]; <item>=n/a — <reason>   # one per profile that applies (rules/profiles.md)
- AC-<n> [<kind>:<target>]{<glob>, <glob>} <statement> — proof: <method> [`<command>`]
<!-- /intent -->
```

| Part | Rule |
| --- | --- |
| `Done when:` | exactly one, non-empty |
| `Door:` | exactly one before `--seal`: `two-way` when a plain revert undoes the change, else `one-way:<tier>` as atelier's flag policy defines the tiers; then ` — <why>`. Not part of the seal; `Bound:` ties it to the seal |
| `Bound:` | written by `--seal` and `--amend`, never by hand; hashes the seal, the Door tier, and the `Amended:` log, so `--check` fails after an edit to the Door or a deleted log line. A region sealed before `Bound:` existed stays valid for `--check` until it logs an amendment, but a plain `--seal` and `--amend` refuse it: only a person's reseal stamps `Bound:` on an already-sealed region |
| `Sealed:` | at most one; `--check` fails when it no longer matches the Done line and the rows |
| `Covers <profile>:` | at most one per profile; every item of an applying profile names a criterion in the region or `n/a — <reason>`; `Covers <profile>: n/a — <reason>` waives a change with no behavior, layout, or style effect |
| `AC-<n>` | unique in the region; an optional `[ ]` or `[x]` checkbox may precede it |
| `<kind>` | one of `ui`, `api`, `worker`, `cli`, `lib`, `data`, `telemetry`, `docs`, `human` |
| `<target>` | non-empty: a route, `METHOD path`, component, file, signal name, or role |
| `{<globs>}` | optional, directly after the surface; comma-separated; `**` spans directories, `*` stays in one segment |
| ` — proof: ` | an em dash, then one of `test`, `ui`, `api`, `telemetry`, `human`, or `custom <name>` |
| `<name>` | only after `custom`: the repo's witness, lower-case letters, digits, and hyphens, never a built-in method name; `--check` and `--seal` need `.agents/aw/verify/<name>/verify.yml` (or `verify/<name>.yml`); part of the seal |
| `` `<command>` `` | only on `test`; required before `--seal` |

The seal covers the Done line and every row's id, surface, globs, statement, method, and command.
Prose in or around the region, a `Covers` line, and a ticked checkbox do not change it.
A line that starts with an `AC-<n>` (bare, `*`, `+`, or numbered) and is not a `- ` row is an error.
A body holds exactly one intent region; a marker counts only on a line of its own.

```text
✗ - AC-1 Admin sees a toggle — proof: ui                         # no surface: unparsable
✗ - AC-1 [ui:/settings/sso] Admin sees a toggle — proof: ui `true` # a command on a ui proof
✗ - AC-2 [lib:x]{x/**} X works — proof: test                     # cannot be sealed: no command
✓ - AC-2 [lib:x]{x/**} X works — proof: test `pnpm vitest run x`
✓ - AC-3 [cli:rig]{rig/**} The rig reads 5 V — proof: custom rig
✗ - AC-4 [cli:rig]{rig/**} The rig reads 5 V — proof: custom          # no witness name
```
