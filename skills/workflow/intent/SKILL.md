---
name: intent
description: >
  Defines the shared acceptance-criteria contract for autonomous runs: the intent:v1 region
  (Done line plus AC rows with surface, owned files, and proof method) and the
  intent-report:v1 verdicts in a PR description. intent.mjs lints the region,
  decides whether every criterion is proven on a head, and lists which criteria a
  loop must prove again. Read by any builder or verifier; owned by none.
argument-hint: '--check | --proven --head <sha> | --affected --since <sha> | --mark <AC-n> (--body-file <path> | --pr <url>)'
license: MIT
disable-model-invocation: false
metadata:
  author: mthines
  version: '0.1.0'
  workflow_type: contract
  tags: [workflow, intent, acceptance-criteria, proof, verification, contract]
---

# Intent

Intent is what a run must do and how each part will be proven.
It lives in one region of the PR description, so every builder (`aw`, a plain session, any skill) and every verifier reads the same list.
A script decides every question about it; never your judgment.

**Why:** [`references/design.md`](./references/design.md).

## Contents

- [Where intent lives](#where-intent-lives)
- [Write the region](#write-the-region)
- [Choose the proof method](#choose-the-proof-method)
- [Decide with the script](#decide-with-the-script)
- [Hard rules](#hard-rules)

## Where intent lives

| When | Location |
| --- | --- |
| Before a PR exists | `.agent/<branch>/intent.md`, holding the same region |
| A PR exists | the PR description, between `<!-- intent:v1 -->` and `<!-- /intent -->` |
| Verdicts, your own PR | the PR description, between `<!-- intent-report:v1 -->` and `<!-- /intent-report -->` |
| Verdicts, someone else's PR | a PR comment holding the same report region |

Never put criteria in an orchestrator's state comment; it is rewritten on every record and would drop a human's edit.

```text
✗ write the AC rows into the atelier state comment
✓ write them in the PR description's intent region; the state comment shows "Intent: 3/4 proven"
```

## Write the region

Format: [`rules/region-format.md`](./rules/region-format.md).

```markdown
<!-- intent:v1 -->
Done when: a signed-in admin can enable SSO and the next login uses it.
- AC-1 [ui:/settings/sso]{apps/web/settings/sso/**} Admin sees an "Enable SSO" toggle — proof: ui
- AC-2 [api:POST /sso/enable]{apps/api/sso/enable.ts} Returns 403 for non-admins — proof: test
- AC-3 [human:design] Toggle copy approved by design — proof: human
<!-- /intent -->
```

1. Write one `Done when:` line: the outcome a reviewer checks first.
2. Write one row per criterion, numbered `AC-1`, `AC-2`, …; never renumber an existing ID.
3. Give each row a surface `[kind:target]`, and owned-file globs in `{ }` right after it when you know which files implement it.
4. Run `intent.mjs --check` and fix every problem it prints before building.

## Choose the proof method

Pick the first row that holds:

| # | The criterion is decided by | Proof |
| --- | --- | --- |
| 1 | a person's judgment, approval, or an action only a person can take (sign-off, copy approval, an external account) | `human` |
| 2 | a span, metric, log, or web event being emitted with given attributes | `telemetry` |
| 3 | what a user sees or does in a browser | `ui` |
| 4 | an HTTP or RPC request and its response against a running service | `api` |
| 5 | anything else a command can decide (unit, integration, CLI output, a script's exit code) | `test` |

```text
✗ AC-3 Toggle copy approved by design — proof: ui       # a browser cannot approve copy
✓ AC-3 Toggle copy approved by design — proof: human    # a planned stop, known before Build
```

A `human` criterion is a stop the run plans for; `--check` counts them so the orchestrator knows before Build starts.

## Decide with the script

```bash
I="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs"
node "$I" --check   --body-file <file> | --pr <url>
node "$I" --proven  --head <sha>  --body-file <file> | --pr <url> [--changed-file <path>…] [--shared <glob,…>]
node "$I" --affected --since <sha> [--head <sha>] --body-file <file> | --pr <url> [--changed-file <path>…] [--shared <glob,…>]
node "$I" --mark AC-<n> --verdict <pass|fail|carried> --head <sha> --evidence <ref> [--files <path,…>] --body-file <file>
```

| Mode | Prints | Exit |
| --- | --- | --- |
| `--check` | `INTENT: ok — <n> criteria (<k> need a human)` or `INTENT: invalid — <first problem>` | 0 / 1 |
| `--proven` | `INTENT: proven` or `INTENT: unproven — <id and why>; …` | 0 / 1 |
| `--affected` | `AFFECTED: <ids\|all\|none> — <reason>` | 0 |
| `--mark` | `MARKED: <id> <verdict> @<sha>`, the report row replaced in place or added in ID order | 0 / 1 |

A verifier writes each verdict with `--mark`, never by editing the report region by hand; it creates the region when there is none.

Exit 2 is a usage, read, or `git diff` error: report its stderr, never treat it as a verdict.
Without `--changed-file`, the script reads `git diff --name-only --no-renames <sha>..<head>` in the current directory, per verdict.
Prefer that: one `--changed-file` list is applied to every verdict, so it must cover the oldest verdict's sha to the head.

```text
✗ --proven --head <new> --changed-file <files from the last commit only>   # an older carried verdict is judged on too short a range
✓ --proven --head <new>                                                     # git diff per verdict, from its own sha
```

After a loop, prove again only what `--affected` lists, per [`rules/re-proof.md`](./rules/re-proof.md).

```text
✗ loop back to Build → re-run every browser and telemetry proof
✓ loop back to Build → --affected --since <proven head> → AFFECTED: AC-2,AC-3 → prove those two
```

## Hard rules

- **The script decides.** Proven, affected, and valid come from `intent.mjs`, never your read of the diff.
- **Never write a verdict by hand.** The verifier that ran the proof writes its report row.
- **Never narrow on doubt.** When the script prints `AFFECTED: all`, prove all; do not pick a subset.
- **Never edit a criterion to make it pass.** A wrong criterion is changed by a person, then re-proven.
