---
title: Verification follows the implemented change
impact: HIGH
tags: [atelier, verification, scope]
---

# Verification follows the implemented change

## Who verifies

`adapters.verify` in `.agents/aw/atelier.yml` names the verifier; unset, it is `aw-verify` when that skill is installed, else `none`.
`prove.mjs --check` judges every verifier, and the merge gate runs the same code, so the verifier is configuration, never a code path atelier depends on.

| `adapters.verify` | Who proves a criterion | Where the proof lives |
| --- | --- | --- |
| `aw-verify` | `Skill("aw-verify", "run …")`, routed as below | its verify report (`verify-comment.mjs`) |
| `command:<cmd>` | `prove.mjs --run` runs `<cmd>` once per criterion: `INTENT_AC`, `INTENT_PROOF`, `INTENT_KIND`, `INTENT_TARGET`, `INTENT_HEAD` in its environment; exit 0 pass, 1 fail, anything else the verifier failing | rows `prove.mjs` writes in the PR body's `<!-- intent-report:v1 -->` region |
| `none` | a person, for every criterion | `prove.mjs --human` rows |

A `proof: human` criterion takes only a person's word (`prove.mjs --human <AC-n> --by <who>`), whatever the verifier; run it only when the user gives that word.
The gate refuses a row whose evidence is not the configured command's or a person's, so a hand-written row is never proof.

```text
✗ verify: command:pnpm ac → write "- AC-1 pass @<sha> — run: pnpm ac exit 0" by hand   # PROOF: incomplete
✓ verify: command:pnpm ac → prove.mjs --run → rows written by the run → prove.mjs --check → PROOF: ok
```

## Routing aw-verify

The rest of this file applies when `adapters.verify` is `aw-verify`.
Run Atelier's `scripts/verify-env.mjs` from the PR's checkout in Build, Ready, and review mode.
It preserves aw-verify's arguments and `VERIFY_ENV` / `VERIFY_RUN` output; aw-verify still executes the selected verification and writes the report.
For Build, set `AW_VERIFY_ROUTER` to this script's absolute path, persist it in the brief, and restore it when resuming that brief.
AW's Lite and Full route commands use this override; standalone AW keeps its existing router.

Before routing, compute the same UI classification as Build with `node "${UI_VERIFY_DIR:-$HOME/.claude/skills/ui-verify}/scripts/is-ui-diff.mjs" --base origin/<base>`.
Read `surface` from the repository's `.agents/aw/ui.yml` and pass it as `--surface-json '<surface as JSON>'`; omit that flag only when no surface is configured.
Pass the printed `UI_DIFF: yes|no` value explicitly to the router as `--ui-diff <yes|no>`.
A Markdown path classified as UI keeps the repository route, rather than the guidance-only fallback.

The router replaces only the repository fallback for a nonempty diff consisting entirely of recognised prose/guidance paths: root README, CONTRIBUTING, CHANGELOG, AGENTS, or CLAUDE Markdown; Markdown under `docs/`; review lenses; agent rules; and skill instructions, rules, or references.
An accompanying CODEOWNERS file is allowed; ownership-only changes keep the existing route.
An explicit matching `verify.rules` entry wins, including one that requires a documentation preview.
Scripts, configuration, MDX, assets, templates, fixtures, unknown paths, and mixed diffs keep the repository route.
Git collection includes both sides of a rename, so deleting runtime code cannot disappear behind a Markdown destination.

`VERIFY_RUN: checks before-pr` means focused verification, not no verification:

- Plain documentation: check changed facts, links, and referenced commands against their source; run the repository's applicable content checks.
- Review or skill guidance: check examples, exclusions, references, and the loader or bundler that consumes the guidance. Run applicable deterministic fixtures. Report model behaviour as untested unless a behavioural eval ran with approval.
- Executable scripts: exercise the changed executable and its relevant failure cases. A script-only repository can still use checks mode; checks must execute its code.
- Product behaviour, UI, or API criteria: use the environment that exercises them. If a prose-path file is actually consumed as runtime content or its criteria need a browser/API/telemetry run, retain that verification; add a specific repository path rule through the normal config approval process rather than treating `.md` as an exemption.

Keep configured criteria, proven reports, review, CI, and merge gates unchanged.
For a checks route, report browser and product telemetry as `not applicable: documentation/guidance-only diff`, not as passed, blocked, or a waived companion.
A failed applicable check remains a failure.

```text
Wrong: review-lens Markdown → repository default local → start the product stack to prove a lens loads.
Right: Atelier router → checks → exercise the lens loader and its exclusions → proven report.
Wrong: Markdown plus a script → documentation-only → skip executing the script.
Right: mixed diff → existing route → exercise the script and every other changed behaviour.
```
