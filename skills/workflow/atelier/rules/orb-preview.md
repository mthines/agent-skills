---
title: Orb preview — a live preview of a backend change in the Amp orb, linked on the PR
impact: MEDIUM
tags: [atelier, orb, preview, amp, aw-verify, opt-in]
---

# Orb preview

A repo can opt in to a live preview of its own backend running in the Amp orb, started the moment a PR touches backend code and linked on the PR body.
It is off everywhere until a repo commits `.agents/aw/orb-preview.yml`, and it is a no-op outside Amp even then: nothing changes for a repo that never configured it, or for a run outside Amp orbs.
**Why:** [`../references/design.md` § Orb preview](../references/design.md#orb-preview).

## Contents

- [When it runs](#when-it-runs)
- [`orb-preview.yml`](#orb-previewyml)
- [What it does](#what-it-does)
- [The PR region](#the-pr-region)
- [Should this feed `aw-verify`?](#should-this-feed-aw-verify)
- [Dash0 example](#dash0-example)

## When it runs

Run it once at the start of [Ready](./stage-1-ready.md), before `prepare`, from the target repo's checkout:

```bash
node "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/atelier}/scripts/orb-preview.mjs" --pr <pr-url> --base origin/<base-branch>
```

It decides on its own whether to do anything, in this order, and prints exactly one `ORB_PREVIEW:` line:

| Condition | Line | Atelier does |
| --- | --- | --- |
| No `.agents/aw/orb-preview.yml` | `skip — not configured (no .agents/aw/orb-preview.yml)` | nothing; no `Degraded:` line — this is not a gap, it is an unused opt-in |
| `orb-preview.yml` does not parse | `skip — invalid config: <reason>` | nothing; no `Degraded:` line (the same as a missing file — a repo that never finished setting it up is not degraded by it) |
| `enabled: false` | `skip — disabled in config` | nothing |
| Not running in an Amp orb (`AMP_ORB` is not `1`, or the `amp` CLI is missing) | `skip — not running in an Amp orb` | nothing — a session on a runner or local machine never tries this |
| The diff since `--base` touches no path `backend_paths.include` covers (after `exclude`) | `skip — no backend changes (<n> files changed, 0 matched)` | nothing — a frontend-only or docs PR gets no preview |
| Configured, triggered, running in an Amp orb | `started <url>` (first run) or `restarted <url>` (a later run on a new head) | the PR body's `atelier:orb-preview` region holds the link; no `Degraded:` line — this is the feature working |
| The start command fails, or `amp orb service` errors | `failed — <reason>` | one `Degraded: orb preview failed — <reason>` line; the run continues unaffected — a broken preview never holds a stage |

Re-run it every time Ready re-enters (a resumed PR, or a pushed fix that moved the head): a later run with no new backend files since the last preview is `skip — no backend changes` only when `--base` is the **PR** base, never the previous preview's head, so a second backend commit is still caught.
A later run that does touch backend files restarts the same named service (`amp orb service restart`), so the PR's preview link never changes — only what answers behind it does.

```text
✗ run it once, at Build, and never again                          # a later backend push leaves the link stale
✓ run it at the start of every Ready entry                         # a new head with backend changes restarts the service
```

## `orb-preview.yml`

```yaml
# .agents/aw/orb-preview.yml — preview a backend change live in the Amp orb, linked on the PR.
# Committed, no secrets; written by a human, never by a run.
version: 1
enabled: true                        # false pauses the feature without deleting the file
backend_paths:
  include: ['services/**', 'apps/api/**']   # required; globs take **, *, ? only — a directory is `dir/**`, never bare `dir`
  exclude: ['**/*.md', '**/*.test.*']        # optional
service:
  name: dash0-preview                 # amp orb service <name>; stays fixed across restarts for this checkout
  command: pnpm --filter web dev      # must listen on $PORT (amp orb service sets it); may also read $PUBLIC_URL
  cwd: .                              # optional, relative to the checkout root; default the checkout root
  title: 'Preview (this PR)'          # the PR link's text and the portal tab title
  description: 'Backend change in this PR, live in the Amp orb'   # optional, shown as a note next to the link
```

| Field | Meaning |
| --- | --- |
| `enabled` | `true` (default when the file exists) or `false` — a quick pause that keeps the rest of the file |
| `backend_paths.include` | Required, non-empty. The same minimal glob engine as `ui.yml`'s `surface` and `verify-env.mjs`'s rules: `**` crosses directories, `*` and `?` stay inside one segment, no braces |
| `backend_paths.exclude` | Optional; checked after `include` |
| `service.name` | The `amp orb service` name. Keep it fixed per checkout so a later restart updates the same portal instead of minting a new URL |
| `service.command` | A shell command that listens on `$PORT`. Copy it from `.agents/aw/environments.yml`'s `local.stack.commands[].run` when the repo already has one — same shape, same command, one less thing to keep in sync |
| `service.cwd`, `service.title`, `service.description` | Forwarded to `amp orb service start --cwd/--title/--description` on the first start; a restart reuses what the first start recorded |

Schema: [`orb-preview.schema.json`](../orb-preview.schema.json) — every key, its type and its default.

A gap here is never a reason to hold or fail a run: this file is an opt-in amenity, not a capability `preflight.mjs` tracks, so it never appears in the `PREFLIGHT:` line or `Degraded:`.

```text
✗ backend_paths: ['services/**']                     # a bare list; not the required `include` shape
✓ backend_paths: { include: ['services/**'] }
```

## What it does

1. Load `.agents/aw/orb-preview.yml` with `deployment-verify`'s YAML reader (the same one `preflight.mjs` reuses), so a file every other `.agents/aw/*.yml` reader already loads needs no second parser.
2. Diff `--base...--head` (default `HEAD`) for changed files, and keep the ones `backend_paths` covers.
3. No match → stop here, `skip`.
4. A match → `amp orb service restart <name>` if that service already exists for this checkout (reusing the same command and port), else `amp orb service start <name> --command <command> --cwd <cwd> --portal --title <title> --description <description>`; read the printed portal URL, confirmed from `.amp/portals/<name>.json`.
5. With `--pr`, upsert the PR body's region (below) with the link, the head it was started from, and which paths matched.

The service is supervised (`amp orb service`, not a bare background process), so it survives an Amp CLI update inside the same orb and is easy to inspect (`amp orb service logs <name>`) or stop (`amp orb service stop <name>`) by hand.
It is **not** torn down when atelier finishes: the orb itself is the preview's lifetime, same as any other service a session starts, and it disappears when the orb does.

## The PR region

One region, upserted in place, never duplicated:

```text
<!-- atelier:orb-preview:v1 -->
**Preview (Amp orb):** [Preview (this PR)](https://t-xxxx-pyyyy.onamp.dev/ "amp-portal") — started from `a1b2c3d`; backend changes matched `services/api/handler.go` and 2 more.
<!-- /atelier:orb-preview:v1 -->
```

It is its own marker, not a section of `aw-verify`'s `<!-- verify:report -->` (that skill's `rules/pr-comment.md`): the preview link is not proof of anything, so it does not compete for a slot in the verify report, and it survives independently of whichever report format the PR uses.
Splicing keeps everything else in the body untouched, the same contract `verify-comment.mjs` holds for its own regions.

```text
✗ gh pr edit <pr> --body-file new-body.md     # a hand-rebuilt body drops the author's own text
✓ read the body, replace only the marked region, write it back whole
```

## Should this feed `aw-verify`?

[dash0hq/dash0#31335](https://github.com/dash0hq/dash0/pull/31335) hit `LOGIN: no-hook` on a backend-only PR: the PR's Vercel preview needed a Dash0 SSO session `aw-verify`'s login hook had no way to establish, so [Proof](./stage-1-ready.md#proof) could not run a browser check at all.
An orb preview is already signed in to nothing that needs signing in to — it is a process this same session started, reachable at a portal URL the orb itself serves — so it is a real fix for that class of failure, not a workaround.

It is not wired in by this change, on purpose: `environments.yml`'s `preview.url` resolves through `aw-verify`'s own config contract (`rules/config.md`), and a second producer of that URL belongs to that skill's schema, not atelier's.
The shape this suggests, for a follow-up in `aw-verify` rather than here:

- A new `url.from: orb-preview` in `environments.yml`'s `preview` block, read the same way `pr-deployment` is today, that looks for `.amp/portals/<service.name>.json` (written by `orb-preview.mjs`) before falling back to the Vercel deployment lookup.
- It answers only when both files agree: `.agents/aw/orb-preview.yml`'s `backend_paths` covers the diff (this change's own trigger) **and** the orb preview is actually running in this session — an orb preview from an earlier, now-gone session is not a URL to hand to a fresh browser check.
- It does not replace `pr-deployment` for a frontend change: the orb runs the PR's own backend, not a deployed frontend build, so a UI criterion still wants the real preview; only a `local`-shaped backend criterion (an API contract, a webhook, a backend-only route) is what the orb preview can prove that the Vercel preview, gated on SSO, currently cannot.

That line is for whoever picks it up to confirm against `environments.yml`'s actual `local`/`preview` split in `dash0hq/dash0`, not settled here.

## Dash0 example

Ready to commit as `.agents/aw/orb-preview.yml` in `dash0hq/dash0`, once the command and paths are checked against the monorepo's actual backend layout and `pnpm` scripts:

```yaml
# .agents/aw/orb-preview.yml — preview a backend change live in the Amp orb, linked on the PR.
version: 1
enabled: true
backend_paths:
  include:
    - 'services/**'
    - 'apps/api/**'
    - 'packages/backend-*/**'
  exclude:
    - '**/*.md'
    - '**/*.test.*'
    - '**/*.spec.*'
service:
  name: dash0-backend-preview
  command: pnpm dev:api        # whichever script starts the backend; must listen on $PORT
  cwd: .
  title: 'Dash0 backend preview'
  description: "This PR's backend, live in the Amp orb"
```
