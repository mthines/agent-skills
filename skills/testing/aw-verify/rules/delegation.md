---
title: Delegation — one list of criteria, who owns each concern, and what to avoid
impact: MEDIUM
tags:
  - delegation
  - criteria
  - aw-verify
---

# Delegation

## One list of criteria

| Artifact | Written by | Read by |
| --- | --- | --- |
| The sealed `intent:v1` region (`.agent/{branch}/intent.md`, then the PR body) | the builder, through `intent.mjs` | Intent, verbatim |
| The PR's `intent` region (`AC-n` rows, collapsed) | `aw-verify` Intent, on every run with a PR | the `aw-tester` worker, `telemetry-verify`, `deployment-verify`, a later session |
| `.agent/{branch}/verify/ui.md` (the `ui` rows, verbatim, with optional `hints:` lines) | aw-verify, from the sealed rows | `aw-tester` |

`ui-verify`'s [`criterion-run.md`](../../ui-verify/rules/criterion-run.md) is the run authority.
Never describe the same behavior twice: no spec file, no PR-body spec block.

## Owners

| Concern | Owner | If missing |
| --- | --- | --- |
| Local stack | `environments.local.stack.driver`: [`cli`](./stack/cli.md), [`compose`](./stack/compose.md), [`command`](./stack/command.md), [`none`](./local-stack.md#the-none-driver) | Driver tool missing → `blocked (<install hint>)` |
| Login | [`auth.md`](./auth.md), the environment's `auth` block | Criteria run without login; say so |
| Browser run, screenshots, layout sample, preview URL | `ui-verify`'s `aw-tester` worker | Follow `aw-tester.agent.md` in this context, same verdict |
| Telemetry | `telemetry-verify` | `telemetry: skipped (telemetry-verify not installed)` |
| Screenshots and recordings on the PR | `attach-media` (`--to urls`), embedded by [`pr-comment.md`](./pr-comment.md) | List local paths in the terminal; `not attached (<reason>)` in the comment |
| UX judgment | `ux` | Decide from the repo's existing components and say so |
| Commit messages | The repo's `commit` skill, `notes.md`, or `CONTRIBUTING.md` | Recent `git log` style, then Conventional Commits |

A repo skill may be slash-only so `Skill()` refuses it; then follow its `SKILL.md` in place — [`fix-loop.md § Delegates`](./fix-loop.md#delegates-that-refuse-skill).

## Anti-patterns

- Reporting a pass from a stack started in another worktree.
- Writing a repo's ports, commands, datasets, or component names into `rules/` instead of `.agents/aw/`.
- Treating "no ERROR spans" as proof when the services emitted nothing.
- Wrapping a failure in a catch-all to make a probe pass.
- Tearing down a stack someone else is using when the policy says `ask`.
- Posting a hand-written PR comment, or one made with `gh pr comment` or `attach-media --to comment`, instead of rendering `report.md` and running `verify-comment.mjs`; a hand-driven run still uses the template.
- Asking the user before posting on their own PR or a trusted bot's PR, or posting on someone else's PR without asking.
- Comparing PR and viewer logins without stripping a leading `app/`: `gh` prints bots as `app/<name>`.
