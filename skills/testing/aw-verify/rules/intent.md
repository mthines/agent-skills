---
title: Intent — read the sealed criteria, route each to its witness, publish them
impact: HIGH
tags:
  - intent
  - acceptance-criteria
---

# Intent

aw-verify proves sealed criteria; it never invents them.
The `intent` operation stops after Step 4 and prints `INTENT: <sealed|derived> — <n> criteria`.
Phase 1 writes `.agent/{branch}/verify/intent.md`: the runtime criteria, tagged.

## Step 1 — Read the sealed region

Run `intent.mjs --check --body-file <the PR body or .agent/{branch}/intent.md>`.

| Result | Do |
| --- | --- |
| `INTENT: ok` with a seal | Use its criteria verbatim, IDs and proof methods included |
| No region, your own PR or no PR yet | Write the region with the `intent` skill's Write steps (its profiles, and the five tests in its `rules/criterion-quality.md`), `--seal --after-build` it (the change is already built), and note `intent source: written by verify` in `intent.md` |
| No region, someone else's PR | Write the criteria from the PR, its ticket, and the diff with the same Write steps, never seal them, and publish each row with `derived — author please confirm` |

Only the criteria `intent.mjs --check` names under `need a runtime` are proven here; a `test` row is already proven by `intent.mjs --run --write`, so copy its `intent-report:v1` row as its evidence and never re-prove it.
With none, print `aw-verify: not needed — every criterion is a sealed test` and stop.
A sealed criterion that fails a test in the `intent` skill's `rules/criterion-quality.md` is still proven as written; record a `criterion-quality` finding ([`findings.md`](./findings.md#kind)) and never rewrite it.

## Step 2 — Prove the change is in the checkout

Work in a worktree on the PR head, never the base branch.

```bash
gh pr checkout <n>                       # or: cd into the existing worktree for headRefName
git fetch origin && git status -sb       # up to date with origin/<headRefName>?
grep -n '<a distinctive added line>' <a changed file>   # the fact, not an inference
```

The grep must hit; a miss stops the run with `blocked — checkout does not contain the PR head`.

## Step 3 — Route each runtime criterion to its witness

| Proof method | Witness | Input |
| --- | --- | --- |
| `ui` | The `aw-tester` browser worker | The row itself, verbatim, in `ui.md` ([`browser-verification.md § Step 1`](./browser-verification.md#step-1--write-the-criteria-and-target-files)) |
| `api` | A request probe against the stack ([`browser-verification.md § Step 4`](./browser-verification.md#step-4--api-and-worker-probes)) | The request and the expected response, from the criterion |
| `telemetry` | `telemetry-verify` over the probe windows | The criterion itself, passed as `--brief` |
| `custom <name>` | The repo's witness `.agents/aw/verify/<name>/` ([`custom-verify.md`](./custom-verify.md)) | The row verbatim, in the witness's `criteria.json` |

Write `intent.md` with each runtime criterion verbatim, tagged `[ui:…]`, `[api:…]`, `[worker:…]`, `[telemetry:…]`, or any surface kind with `proof: custom <name>`, then its witness.
An edge case is proven only when it is a criterion: the `ui-component` and `api-endpoint` profiles seal repeat, interrupt, retry, invalid input, idempotency, and layout, so they arrive here as rows like any other.

```text
✗ invent EC-1..EC-9 edge probes the region never sealed, and report them beside the criteria
✓ - AC-9 [ui:/settings/team] pressing Send twice fast sends one invite (base: two) — witness: aw-tester
```

## Step 4 — Publish the criteria on the PR

Whenever a PR resolves, every run, every surface, a UI diff or not: publish the criteria so `deployment-verify`, `telemetry-verify`, and a later session read the same list after `.agent/{branch}/` is gone.
This is not optional and does not depend on the push policy: it is the `intent` region of the PR's verify report, written by the same script and under the same trust rules as the report ([`pr-comment.md § Where the report lives`](./pr-comment.md#where-the-report-lives)); on anyone else's PR where posting needs a yes, ask once for both.

1. A sealed region (the usual case): a `run` publishes it with its results through the Run card's step 6 `--results` call; the `intent` operation, which runs nothing, uses `node "$VC" --pr <pr-url> --section intent --from-intent <the PR body or .agent/{branch}/intent.md>`. Go to step 3.
   A derived, unsealed region only: render [`templates/intent-block.md.template`](../templates/intent-block.md.template) from `intent.md`: an open `<details>` headed `📋 Acceptance criteria · <marks>`, then one collapsed row per criterion, `<details><summary>⬜ <b>AC‑n</b> <short title></summary>` holding the criterion verbatim and a `**Checked:** <kind>:<target> · <what was observed>` line (the ID with a non-breaking hyphen, the kind first for every kind: `ui:/settings`, `api:PUT /api/x`, `worker:<component>`, `telemetry:<span>`).
   Each requirement in `intent.md` heads the criteria that cover it as a bold group line `**<requirement>**`, then `**Guardrails**` and each guardrail as `<details><summary>🛡️ <b>G‑n</b> <short title></summary>` with `**Checked:** guardrail`.
   Write it to `.agent/{branch}/verify/comment-intent.md`.
2. `node "$VC" --pr <pr-url> --section intent --file .agent/{branch}/verify/comment-intent.md`
   The script renders the region under the verdict, whichever was written first.
3. Exit `1` with `the PR is merged, so its criteria are frozen` → keep the PR's criteria, note `criteria: frozen (merged)`, and compare yours against them in `intent.md` as a `spec-drift` finding when they differ.
4. Criteria are published verbatim from the sealed region; never reword one here.

```text
✗ the criteria listed again in the report's body, or only in a trace table, as `AC-2 | Saving … | ✅ pass | browser`
✓ node "$VC" --pr <pr-url> --section intent --file .agent/<branch>/verify/comment-intent.md
  # own PR → a region of the description
```

### The criteria are a living checklist

Each criterion row carries a leading status that says where it stands, so a reviewer reads the PR top-down without opening the report:

| Mark | Meaning | Set by |
| --- | --- | --- |
| `⬜` | Published, not run yet | `/aw` at PR open, or Step 4 |
| `✅` | Passed on its own target (`pass`, `after fix`) | `intent.mjs --run --write` for a sealed test row, then `aw-verify`, end of every run |
| `❌` | An executed check observed that the criterion fails | `aw-verify`, end of every run |
| `⏭️` | Incomplete or `not verified on target`, including missing authorization, an unavailable environment, or a stand-in check | `aw-verify`, end of every run |
| `🚀` | Confirmed on production traffic | `deployment-verify` after a `PASS`, only for criteria a contract root span watches |

```text
✗ AC-2 ❌ — provider authorization was unavailable, so completion was not tested.
✓ AC-2 ⏭️ — provider authorization was unavailable; completion remains unverified.
✓ AC-3 ❌ — submitted the form and observed a 500 instead of the required success.
```

After the report renders (and after each fix-loop re-verify), complete each row's body and set the statuses, in two steps.

**Row body.** Re-publish the region with every row completed.
A results file (`--results`) carries it per criterion: `title`, `how`, `not_checked`, `evidence`.

| Part | Write | Never |
| --- | --- | --- |
| Title (`<summary>`) | A short behaviour under 60 characters, in the user's words: "A stale version is reported, not overwritten" | The criterion cut off mid-sentence, an ID, a file name |
| `**Checked:**` | Only what was observed, as `<kind>:<target> · <what was observed>`: where it was seen, at which sizes or inputs, what it showed, in two sentences at most. Keep the target exactly as published; a row without it makes `deployment-verify` read the criterion as unwatched | An earlier run's provenance, a file name, "tests do not substitute for them", a list of other passing tests |
| `**Not checked:**` | On a `⏭️` row only: the path, input or state no run exercised, and why | A line on a passing row |
| `<sub>Evidence:</sub>` | Clickable links only: a Dash0 deep link to the trace or traces explorer, else a SHA-pinned link to the committed test file, else a screenshot or recording | A bare file name, a local path, a scratch directory; with no link, no Evidence line |

```text
✗ **Checked:** ui · Exact-head terminal Threads and Sub-agents have neutral Finished text … Earlier evidence covers shared and empty states … See colors-final/verdict.yml, terminal-*.json
✓ **Checked:** ui:/agent0 · Finished threads at 375, 768 and 1280 px: text matches the footer, no horizontal overflow, no axe violations.
  **Not checked:** the Waiting state: the test child cannot suspend for a question.
  <sub>Evidence: [walkthrough](https://github.com/user-attachments/assets/…)</sub>
```

Reword nothing else, and keep every group line.
A merged PR freezes the rows, so fill them before the merge.

**Status.** Write the marks from the final results, one call for all criteria:

```bash
node "$VC" --pr <pr-url> --section intent --marks '{"AC-1":{"status":"✅"},"AC-2":{"status":"❌"},"AC-3":{"status":"⏭️"}}'
```

`--marks` changes only the leading marks of existing rows, never a title, the criterion text, a Checked line or a group line, and refreshes the counts in the heading (`📋 Acceptance criteria · 15 ✅ · 3 ⏭️ · 3 guardrails`, with no total); an unknown ID or status exits `1`.
The older table form (`| ⬜&nbsp;AC‑1 | text | ui:/x · … |`) and line form (`- ⬜ AC-1 [ui:/x] text`) are still read and marked, so a PR written by an earlier version keeps working.
A merged PR freezes the criteria text and still takes marks.
With no PR yet, mark the run directory's `intent.md` the same way, `node "$VC" --local .agent/<branch>/verify --marks '<json>'`, before `--check --local` ([run card Step 7](../SKILL.md#run-card)); an AC line there with no mark counts as not run.
That `intent.md` also reads a sealed region's AC line copied verbatim (`- [ ] AC-1 (covers: R1) [ui:/x] — text`), and the mark goes after the checkbox.
Every list item whose first word is an `AC-n` is counted, and one that does not parse (no `[kind:target]` tag, a numbered or bold item, or an upper-case kind) fails the gate by name.

```text
✗ rewrite the whole intent region to tick a box, and reword AC-2 on the way
✓ node "$VC" --pr <pr-url> --section intent --marks '{"AC-2":{"status":"✅"}}'
```

The `intent` region holds what must be true; the worker's verdict holds how the browser checked it, joined by the `AC-n`.

## Common mistakes

- Deriving criteria from the PR or the diff when a sealed region exists. **Fix:** Step 1; the region is the contract.
- Verifying the base branch because a worktree was already open. **Fix:** Step 2's grep is mandatory.
- Running a sibling surface because the named one is unreachable, then reporting the AC as passed. **Fix:** report it `⏭️ not verified on target (<cause>)`.
