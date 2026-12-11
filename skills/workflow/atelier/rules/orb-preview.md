---
title: Orb preview — a live backend preview in the Amp orb, linked on the PR
impact: MEDIUM
tags: [atelier, orb, preview, amp, opt-in]
---

# Orb preview

Load this file at the start of every Ready entry, or when a repo sets up `.agents/aw/orb-preview.yml`.
It is off until a repo commits that file, and a no-op outside an Amp orb.
**Why:** [`../references/design.md` § Orb preview](../references/design.md#orb-preview).

## When it runs

Run it at the start of every [Ready](./ready.md) entry, before `prepare`, from the target repo's checkout:

```bash
node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/orb-preview.mjs" --pr <pr-url> --base origin/<base-branch>
```

Pass the PR's base as `--base`, never the previous preview's head.
It prints one `ORB_PREVIEW:` line:

| Line | Do |
| --- | --- |
| `skip — not configured (no .agents/aw/orb-preview.yml)` | nothing |
| `skip — invalid config: <reason>` | nothing |
| `skip — disabled in config` | nothing |
| `skip — not running in an Amp orb` | nothing |
| `skip — no backend changes (<n> files changed, 0 matched)` | nothing |
| `started <url>` or `restarted <url>` | nothing; the PR body's region holds the link |
| `failed — <reason>` | add `Degraded: orb preview failed — <reason>` and continue; it never holds a stage |

No `skip` line is a `Degraded:` line or a preflight gap.

```text
✗ run it once, at Build                 # a later backend push leaves the link stale
✓ run it at the start of every Ready    # a new head with backend changes restarts the service
```

## `orb-preview.yml`

A person writes and commits it; no run writes it, and it holds no secrets.
Schema: [`orb-preview.schema.json`](../orb-preview.schema.json).

```yaml
version: 1
enabled: true                                # false pauses the feature
backend_paths:
  include: ['services/**', 'apps/api/**']    # required; globs take **, *, ? only; a directory is `dir/**`
  exclude: ['**/*.md', '**/*.test.*']         # optional
service:
  name: dash0-preview                         # fixed per checkout, so a restart keeps the URL
  command: pnpm --filter web dev              # must listen on $PORT; may read $PUBLIC_URL
  cwd: .                                      # optional, relative to the checkout root
  title: 'Preview (this PR)'                  # the link text
  description: 'Backend change in this PR'    # optional
```

When `.agents/aw/environments.yml` has a `local.stack.commands[].run`, copy that command into `service.command`.

```text
✗ backend_paths: ['services/**']                 # a bare list
✓ backend_paths: { include: ['services/**'] }
```

## The PR region

The script upserts one region in the PR body, separate from any verify report: the link is not proof.

```text
<!-- atelier:orb-preview:v1 -->
**Preview (Amp orb):** [Preview (this PR)](https://t-xxxx-pyyyy.onamp.dev/ "amp-portal") — started from `a1b2c3d`; backend changes matched `services/api/handler.go` and 2 more.
<!-- /atelier:orb-preview:v1 -->
```

Never rebuild the body by hand to change it: replace only the marked region.
The service (`amp orb service`) outlives the run and ends with the orb; inspect it with `amp orb service logs <name>`, stop it with `amp orb service stop <name>`.
