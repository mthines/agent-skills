---
title: Region format — the intent:v1 and intent-report:v1 grammar intent.mjs parses
impact: HIGH
tags: [intent, format, contract]
---

# Region format

`intent.mjs` parses these two regions; any row it cannot parse is an error, never skipped.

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
A body holds exactly one intent region and at most one report region; put an example inside a fenced block only when it does not repeat the opening marker.

```text
✗ - AC-1 Admin sees a toggle — proof: ui                       # no surface: unparsable
✗ - AC-1 [ui:/settings/sso] Admin sees a toggle — proof: manual  # unknown method
✓ - AC-1 [ui:/settings/sso]{apps/web/settings/sso/**} Admin sees a toggle — proof: ui
```

## Report region

```text
<!-- intent-report:v1 -->
- AC-<n> <pass|fail|carried> @<sha> — evidence: <ref> — files: <path>, <path>
<!-- /intent-report -->
```

| Part | Rule |
| --- | --- |
| verdict | `pass`, `fail`, or `carried` |
| `@<sha>` | the head the proof ran on, 7–40 hex characters |
| `evidence:` | a link, check name, or report anchor; `none` counts as no evidence |
| `files:` | the files the proof exercised, or `none`; `--affected` treats them like owned globs |

A verdict whose `@<sha>` is not the judged head is carried: it counts only when none of its files changed since that sha ([`re-proof.md`](./re-proof.md)).
