---
name: intent
description: >
  The core of every autonomous change: write what must be true (a Done line plus AC rows,
  each with a proof method), seal it, build to it, prove each criterion to the depth its
  kind needs, and publish criteria and proof together on the PR. intent.mjs lints, seals,
  publishes, and lists what a loop must prove again. Used by aw, aw-verify, review-loop,
  and atelier; works in any session. Triggers on "write acceptance criteria", "/intent".
argument-hint: '--check | --seal | --publish --pr <url> | --affected --since <sha> [--failed <ids>] (--body-file <path> | --pr <url>)'
license: MIT
disable-model-invocation: false
metadata:
  author: mthines
  version: '1.0.0'
  workflow_type: contract
  tags: [workflow, intent, acceptance-criteria, proof, verification, contract]
---

# Intent

Intent is what a change must do and how each part is proven.
It is the only planning artifact: one region, written before the code, sealed, and published in the PR description.
Every other skill reads it; none keeps its own copy.
A script decides every question about it, never your judgment.

**Why:** [`references/design.md`](./references/design.md).

## The loop

1. **Write** `.agent/<branch>/intent.md` holding the region ([Write the region](#write-the-region)).
2. **Check** with `intent.mjs --check --body-file .agent/<branch>/intent.md`; fix every problem it prints.
3. **Seal** with `intent.mjs --seal --body-file .agent/<branch>/intent.md` before the first source edit.
4. **Build** until every `test` command exits 0.
5. **Prove** each criterion by its method ([Prove by method](#prove-by-method)).
6. **Publish** with `intent.mjs --publish --pr <url> --body-file .agent/<branch>/intent.md` once the PR exists; the verifier's report sits beside it.

```text
✗ edit src/ first, then write criteria that match what you built
✓ write → --check → --seal → edit src/
```

A sealed criterion never changes during the run.
When one turns out wrong, stop with `Needs you: decide — AC-<n> is wrong because <reason>`; only a person edits it and reseals.

## Write the region

Format: [`rules/region-format.md`](./rules/region-format.md).

```markdown
<!-- intent:v1 -->
Done when: a signed-in admin can enable SSO and the next login uses it.
- AC-1 [ui:/settings/sso]{apps/web/settings/sso/**} Admin sees an "Enable SSO" toggle — proof: ui
- AC-2 [api:POST /sso/enable]{apps/api/sso/enable.ts} Returns 403 for non-admins — proof: test `pnpm vitest run apps/api/sso`
- AC-3 [human:design] Toggle copy approved by design — proof: human
<!-- /intent -->
```

1. Write one `Done when:` line: the outcome a reviewer checks first.
2. Write one row per observable outcome, numbered `AC-1`, `AC-2`, …; at least one row, always.
3. Give each row a surface `[kind:target]`, and owned-file globs in `{ }` when you know which files implement it.
4. Give every `test` row its command in backticks: the command is the proof, so a test row without one cannot be sealed.
5. State the outcome, never the implementation: a criterion survives a refactor.

```text
✗ - AC-1 [lib:auth] Add a checkAdmin() helper — proof: test `pnpm test`        # an implementation step
✓ - AC-1 [api:POST /sso/enable]{apps/api/sso/**} Returns 403 for non-admins — proof: test `pnpm vitest run apps/api/sso`
```

## Choose the proof method

Pick the first row that holds:

| # | The criterion is decided by | Proof |
| --- | --- | --- |
| 1 | a person's judgment, approval, or an action only a person can take | `human` |
| 2 | a span, metric, log, or web event being emitted with given attributes | `telemetry` |
| 3 | what a user sees or does in a browser | `ui` |
| 4 | an HTTP or RPC request and its response against a running service | `api` |
| 5 | anything a command decides (unit, integration, lint, build, grep, a script's exit code) | `test` |

```text
✗ AC-3 Toggle copy approved by design — proof: ui       # a browser cannot approve copy
✓ AC-3 Toggle copy approved by design — proof: human    # a planned stop, known before Build
```

## Prove by method

Proof depth follows the methods the region holds, never a tier label.

| Method | Proved by | Needs a running app |
| --- | --- | --- |
| `test` | its command, exit 0, on the PR head; CI reruns it | no |
| `ui`, `api`, `telemetry` | `aw-verify` against a local stack or the preview | yes |
| `human` | a person's recorded word (`prove.mjs --human`) | no |

`--check` prints which criteria need a runtime; when the count is 0, no stack, browser, or telemetry query runs.
A docs or copy change is one `test` row (`pnpm lint`, a `grep`, the build) and nothing more: cheap, never absent.

## Decide with the script

```bash
I="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs"
node "$I" --check    --body-file <file> | --pr <url>
node "$I" --seal     --body-file <file>
node "$I" --publish  --pr <url> --body-file <file>
node "$I" --affected --since <proven head> [--head <sha>] [--failed <ids>] --body-file <file> | --pr <url> [--changed-file <path>…] [--shared <glob,…>]
```

| Mode | Prints | Exit |
| --- | --- | --- |
| `--check` | `INTENT: ok — <n> criteria (<k> need a human[: ids]; <r> need a runtime[: ids]; sealed <hash>\|unsealed)` or `INTENT: invalid — <first problem>` | 0 / 1 |
| `--seal` | `SEALED: <hash>` | 0 / 1 |
| `--publish` | `PUBLISHED: <n> criteria (Sealed: <hash>)`; refuses an unsealed body or a PR holding other sealed criteria | 0 / 1 |
| `--affected` | `AFFECTED: <ids\|all\|none> — <reason>` | 0 |

Exit 2 is a usage, read, or `git diff` error: report its stderr, never treat it as a verdict.
After a loop, prove again only what `--affected` lists, per [`rules/re-proof.md`](./rules/re-proof.md).

## Hard rules

- **Never skip intent.** Every autonomous PR carries at least one criterion and its proof.
- **The script decides.** Valid, sealed, and affected come from `intent.mjs`; proven comes from the verifier.
- **Never edit a sealed criterion.** `--check` fails on any change; stop and ask instead.
- **Never write a verdict by hand.** Only the verifier that ran the proof, or a person's recorded word, writes one.
- **Never narrow on doubt.** `AFFECTED: all` means prove all.
- **One region, one place.** Never copy criteria into `plan.md`, a state comment, or a second file.
