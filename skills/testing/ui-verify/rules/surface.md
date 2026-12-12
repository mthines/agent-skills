---
title: The UI surface — what the is-ui-diff gate counts as UI
impact: HIGH
tags:
  - ui-verify
  - is-ui-diff
  - config
---

# The UI surface

What counts as UI for the `is-ui-diff` gate is config: `surface` under `config:` in the committed `.agents/aw/verify/ui/verify.yml`, written by `/aw-verify setup`.
Every caller of the gate (atelier's merge gate, `aw-verify`'s report) forwards it as `--surface-json`; its fields are the gate's (`mode`, `extensions`, `dirExtensions`, `dirs`, `globs` or `include`, `exclude`).

```yaml
surface:
  mode: extend            # extend (default) merges with the gate's defaults; replace pins the surface exactly
  dirs: [src/web, packages/ui/src]
  exclude: ['packages/api/**']
```

The gate is deterministic, so a wrong answer is a surface gap:

- A UI change classified `no` → widen `surface` (add the `dirs` entry, or promote an extension), then re-run the caller.
- A non-UI change classified `yes` → add the path to `exclude`, or switch to `mode: replace` with the real UI dirs.

Edit `verify/ui/verify.yml` in the PR that found the gap, so the next PR in the repo decides correctly.
Login shape is config too: `.agents/aw/environments.yml` → `<env>.auth`, including `authed_check`.
