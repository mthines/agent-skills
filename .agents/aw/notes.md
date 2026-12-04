# Repo facts — mthines/agent-skills

This repo is the agent-skills suite itself: skills and agents live in `skills/<category>/<name>/SKILL.md` and
`agents/*.md`, not a deployed app. There is no local stack, no sign-in, and no preview deployment to point a
browser at (`.agents/aw/environments.yml` → `local.stack.driver: none`).

## How proof works here

A diff is proven by test runs, not the browser:

- Each changed script has its own self-test: `node <script>.mjs --self-test` (e.g.
  `node skills/workflow/atelier/scripts/merge-gate.mjs --self-test`,
  `node skills/workflow/atelier/scripts/telemetry.mjs --self-test`).
- `node scripts/eval/l1.mjs` — deterministic integrity checks across every skill and agent file; always run
  before a PR touching `skills/`, `agents/`, or `scripts/eval/`.
- `bash scripts/eval/l1.mjs` (not `sh`) and `bash scripts/sync-symlinks.sh` use bash arrays; never run with `sh`.
- `packages/` (the VS Code extension) uses Nx + vitest: `pnpm install` from the repo root, then the package's own
  test command.

## Commit format

Conventional-ish: `<area>: <summary> (#<pr>)`, e.g. `atelier: record gate.trigger_kinds/ui_lines/story_lines; add
automerge/human-hold/proof-incomplete reason buckets`. No enforced commitlint; match recent `git log` style.

## Telemetry

No OpenTelemetry/Dash0 dependency in this repo's own code, so `.agents/aw/telemetry.yml` → `backend: logs`.
Atelier's own run telemetry (which stage ran, how long, what merged) is a separate, opt-in concern —
`skills/workflow/atelier/scripts/telemetry-env.mjs`, documented in `rules/telemetry.md` — not this file.
