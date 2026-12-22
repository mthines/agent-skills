---
title: Merge gate — contract, CI, threads, proof, and the Ready record
impact: HIGH
tags: [atelier, merge, gate, deployment-verify, reversibility]
---

# Merge gate

Load this file when a gate call refuses, or before reading `gate.json`.
`node "$A/atelier.mjs" gate --pr <pr-url>` runs on the live head right before `prepare --merge`; its exit code is the decision (0 pass, 1 refuse, 2 error → `failed`, never merge).
**Why:** [`../references/design.md` § The merge gate](../references/design.md#the-merge-gate).

| Mode | Runs |
| --- | --- |
| full (`--pr`) | contract → CI → threads → proof → state |
| `--early` (after Build) | contract, and proof without the head-bound verdict (the proof exists in its shape); no CI or threads |
| `--contract-only` | contract only; used by review mode |
| offline (`--files … --body-file …`) | needs `--rollup-file <json>`, `--early`, or `--contract-only`; `--files-json` for an `atelier:no-flag` marker; `--threads-file` for threads |

Pending risk approval is deferred past preparation: `--early` can pass with `door.merge: human-required`; the full gate checks CI, threads, proof, and Ready before returning that approval refusal.
Other contract failures still refuse immediately; follow [Approval and resume](./flag-policy.md#approval-and-resume) for the human decision.

The JSON's `refused_by` names the half that refused; act on it from [`stages.md`](./stages.md)'s merge row.

| `refused_by` | Refuses when |
| --- | --- |
| `contract` | the [contract half](#contract-half) says so |
| `ci` | `ci-ran.mjs` is not `CI: green`; `no checks reported` passes only in a repo with no workflow on pull_request, push, or merge_group (JSON `ci.no_ci: true`); `pending` → [wait for CI](./ready.md#waiting-for-ci), then gate once more; the repo's [scoped checks](./ready.md#scoped-checks) apply through the same script |
| `rollback` | a destructive or unreadable migration (or a `require_globs` path) has no valid, tested rollback plan at the head: [`rollback.md`](./rollback.md); it refuses before the CI, threads, proof, and risk-approval halves, and after a malformed contract |
| `threads` | any unresolved review thread at the head, outdated or not |
| `proof` | see [Proof](#proof) |
| `state` | the PR's atelier comment has no live Ready `proceed` on the judged head, or only a `--backfill` entry |

A passing gate is not an approval: the merge stage then [waits for approval](./merge.md#waiting-for-approval).
Print a refusal's how-to lines verbatim under `Needs you:`, carry a pass's `warning:` into the reason, and run the remedy it names; nothing else counts as having run it.
"Ship it" never covers a refusal; never use `gh pr merge`, the merge queue, or auto-merge ahead of a passing gate.
When the remedy cannot run, try the owning skill's `setup` in this session first; only when that fails, record `hold --kind blocked-env` or `failed`.

```text
✗ Ready proceed recorded → skip the CI read → prepare --merge
✓ MERGE_GATE: refuse — CI not run at b56dfb5: every required check skipped (4)
```

## Proof

The gate judges proof with the same code as `atelier.mjs prove --check` ([`verification.md`](./verification.md#prove)), with `--ui` when the diff is user-visible.
`proof_required: false` → `proof` reads `"not required (not configured for this repo)"`, or `"not required (<kind>: CI proves it)"` for an [exempt kind](./verification.md#exempt-kinds), and never refuses ([verification.md § Is proof required](./verification.md#is-proof-required)).
Otherwise any problem refuses: `MERGE_GATE: refuse — no proof the criteria hold: <first problem> (+<n> more)`.
Record Ready `failed` with that line, so the next run's Ready proof step runs the configured verifier.

```text
✗ src/lib/math.ts, CI green, no proof → merge
✓ MERGE_GATE: refuse — no proof the criteria hold: no intent region … (+1 more)
```

## Contract half

The diff, the PR body, and the repo decide it; reversibility, not user-visibility, decides the door ([flag policy](./flag-policy.md)).

- **User-visible:** `ui-verify`'s `is-ui-diff.mjs` by path, with `.agents/aw/verify/ui/verify.yml`'s surface (run from the repo root or pass `--repo-dir`).
- **Triggers** run on every diff from the file list and migration content, with globs from `stages.merge.flag_policy` in `.agents/aw/atelier.yml`; tiers `flag-contained`, `outward`, `irreversible` ([the doors](./flag-policy.md#the-one-way-tiers)).
- **Hosted:** `.agents/aw/release.yml` has a `production` environment whose `deploy.detect` is set and not `manual`, and `stages.deliver.verify: true`; otherwise use the not-hosted rows.
- **Valid flag contract:** a `deployment-verify:v1` block that `deployment-verify`'s `validateContract()` accepts and names a `flag`; when `release.yml` lists `providers`, `flag.provider` must be one of them.
- **Live human-verified:** a signal on the atelier comment at this head, or with no UI file changed since ([human-verified](./flag-policy.md#human-verified)).

| Diff | PR body | Exit | Decision |
| --- | --- | --- | --- |
| not UV, no trigger, not hosted | anything | 0 | `pass` |
| not UV, `flag-contained` or `outward` trigger | valid flag contract, or revision approval where applicable | 0 | `pass`, behind flag or human-verified |
| not UV, `irreversible` trigger | verified approval on this revision | 0 | `pass`, human-verified |
| not UV, any trigger or author marker | no human-verified signal (and for `irreversible`, any flag) | 1 | `refuse`, naming the ways through |
| not UV, hosted | valid contract, with or without `flag` | 0 | `pass` |
| not UV, hosted | `<!-- deployment-verify:none — <reason> -->`, reason non-empty | 0 | `pass`, reason quoted |
| not UV, hosted | neither, an empty reason, or an invalid contract | 1 | `refuse`, naming both fixes |
| UV, not `irreversible` | valid flag contract | 0 | `pass`, `door.tier` ≥ `one-way-flag-contained` |
| UV, not `irreversible` | contract with `flag.key` and no provider to step it | 0 | `pass` + `warning: deployment-verify cannot step this flag here: no provider; a human flips it` |
| UV, `irreversible` trigger | valid flag contract | 1 | `refuse`: a flag never clears this tier alone |
| UV, live human-verified, not hosted | anything | 0 | `pass` for reversible changes; a flag contract gets a removal warning |
| UV, live human-verified, hosted | before/after contract (no `flag`), or flag contract | 0 | `pass` |
| UV, live human-verified, hosted | neither | 1 | `refuse`, asking for the before/after contract |
| UV, `atelier:one-way` marker, `flag-contained`/`irreversible` trigger, or `require_flag: always` | no valid flag contract | 1 | `refuse`, naming the trigger; `irreversible` asks for a human's word |
| UV, no trigger | no valid flag contract and no `atelier:no-flag` marker | 1 | `refuse`, naming both ways through |
| UV, no trigger, hosted | valid no-flag marker and a contract with no `flag` | 0 | `pass`, `no flag (<class>): <why>; verified on the deploy` |
| UV, no trigger, not hosted | valid no-flag marker | 0 | `pass` + `warning: no deploy verify runs here: nothing watches this change after the merge` |
| UV, no trigger, hosted | valid marker, no before/after contract | 1 | `refuse` |
| UV, no trigger | marker with no class, a class `flag_policy.classes` excludes, no reason, or `already-flagged` with no flag; or unknown change types | 1 | `refuse` |

Flagged merges also need the head-bound flag-off check; outward changes may use revision approval instead, and irreversible changes always need it ([containment and approval](./flag-policy.md#containment-and-approval)).
The contract format is `deployment-verify`'s `rules/contract.md`; with no matching provider, `cohort` is not required.

```text
✗ src/components/Header.tsx changed, contract with no "flag" → merge
✓ MERGE_GATE: refuse — user-visible diff, the deployment-verify:v1 contract names no flag
✗ <!-- deployment-verify:none — -->        # refuse: an opt-out says why
```
