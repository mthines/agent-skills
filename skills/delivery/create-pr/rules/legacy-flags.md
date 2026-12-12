# Legacy flags

Loaded only when `$ARGUMENTS` carries one of the flags below.
Each is still accepted; map it before evaluating the Step 6.5 table.

| Legacy flag | Treat as |
| --- | --- |
| `--review` alone | `--no-simplify` (pr-reviewer only) |
| `--simplify` alone | `--no-review` (simplify only) |
| `--review --simplify` | the default (full loop) |
| `--pre-review`, `--no-pre-review` | accepted and ignored: the one review is Step 6.5 |
| `--no-ui-verify`, `--no-preview-spec` | accepted and ignored: `create-pr` writes no UI spec; the sealed `intent:v1` region lists the UI checks |
| `--no-feedback` | accepted and ignored |
