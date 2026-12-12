---
title: Review config — .agents/review/config.yaml profile, filters, and path instructions
impact: MEDIUM
tags:
  - pr-reviewer
  - configuration
  - profile
---

# Review config

`pr-reviewer` supports per-repo (and per-subtree) configuration via a review config file.
The config surface is deliberately small — one profile knob, one noise-suppressor list, one path-scoped guidance list — so that the most common customizations require minimal YAML authorship.

**Default config location:** the repo-level default config lives at `.agents/review/config.yaml`, beside the team lenses in `.agents/review/lenses/`.
For back-compat, when it is absent the deprecated `.github/review.yaml` is read, then the deprecated root `.review.yaml`; both are still read, never recommended.
Per-subtree overrides are still named `<subtree>/.review.yaml` (the root was the pollution concern, not deep directories).

**Back-compat & defaults:** with no repo-level config at any of the three paths (subtree files may still exist), configuration resolves to `profile: balanced`. The `medium`-tier confidence bar stays **75** (today's default for a typical finding) and the inline placement cap stays 5 per file, no filters, no path instructions. Severity-aware bars are on by default and fan out around the 75 anchor (high/critical lower, low higher); a flat `per_comment_confidence_threshold` override restores the uniform 75 with no fan-out.
The config surface itself introduces no behaviour change: with no config file, `pr-reviewer` posts the same inline comments it always did, and the threshold is still 75.

**One deliberate exception, introduced with placement (Step 2.9b):** the Step 3 terminal report has no per-file cap (local output, no posting cost) in either relation, so an absent config now reports *more* findings on a large branch than it used to.
That is a widening, never a suppression — the terminal report prints every finding that clears confidence.
Nothing that clears the confidence threshold is hidden in either relation: the cap governs inline placement on the posted review only, and overflow is deferred to the review body (`rubric-composition.md § Placement (Step 2.9b)`).

---

## Contents

- [Config schema](#config-schema)
- [Profile knob](#profile-knob)
- [Filters](#filters)
- [Path instructions](#path-instructions)
- [Hierarchical discovery](#hierarchical-discovery)
- [Config loading step](#config-loading-step)
- [Run-level knobs](#run-level-knobs)
- [Integration with per-comment-confidence.md](#integration-with-per-comment-confidencemd)
- [High-stakes paths](#high-stakes-paths)
- [Standards](#standards)
- [What this rule does not do](#what-this-rule-does-not-do)

---

## Config schema

```yaml
# .agents/review/config.yaml  (recommended; the deprecated .github/review.yaml and root
# .review.yaml are still read, in that order, when it is absent)
# All fields are optional. With none of the three, configuration defaults to profile: balanced.

profile: chill | balanced | assertive   # default: balanced

models:                                  # the model axis, independent of depth
  workers: haiku                         # the model the caller gives the intent and other-finders worker
                                         # sub-agents: opus | sonnet | haiku | a full claude-* id.
                                         # Omit for the caller's own model. The reviewer's own model is
                                         # not set here: it is `--model` on /pr-review, else the agent's
                                         # `model: opus`.

severity_thresholds:                     # DEFAULT — values shown are the `balanced` defaults.
  critical: 65                           # The reviewer tiers every finding via
  high: 70                               # agents/shared/rules/severity.md and gates it on the
  medium: 75                             # matching bar. `medium` anchors the profile's
  low: 85                                # historical flat threshold; high/critical get a
                                         # lower bar (surface more), low a higher one.
                                         # A flat per_comment_confidence_threshold: N
                                         # override collapses all tiers back to N.

critical: always                         # auto (default) | always — `always` engages the critical
                                         # rubric (adversarial pre-mortem) on every run, not only
                                         # when the auto-engage heuristic fires. --no-critical on
                                         # the invocation still suppresses it. There is no `off`.
                                         # See rubric-composition.md § Auto-engage heuristics

impact_image: true                       # false (default) | true — `true` adds the impact-map
                                         # diagram to the report on PRs wide enough to earn it.
                                         # Costs a second impact-map pass, a browser render, and an
                                         # upload per run. --impact-image on prepare-review.mjs
                                         # turns it on for one run. See
                                         # agents/pr-reviewer/rules/posting.md § The impact image

high_stakes_paths:                       # repo-specific critical paths (regex, case-insensitive)
  - "(^|/)ledger(/|$)"                   # EXTENDS the built-in list (auth, payments, migrations,
  - "(^|/)provisioning(/|$)"             # infra, secrets, …) owned by
                                         # agents/pr-reviewer/scripts/classify-shape.mjs — it can
                                         # add paths, never remove built-ins. A delta touching a
                                         # match always upgrades to a full review (§ High-stakes paths).

filters:                                 # declarative suppressors, applied after verification
  - naming-nits                          # a category name
  - defensive-null-checks-in-safe-contexts
  - quality:maintainability@scripts/eval/golden/**   # finder:defect-class@glob (what /pr-review remember writes)
  # see § Filters below

path_instructions:                       # path-scoped guidance
  - path: "src/migrations/**"
    instruction: "Flag any irreversible schema change without a rollback path."
  - path: "src/billing/**"
    instruction: "Always engage critical lens for money-touching code."

lenses:                                  # review lenses to load for files under this config's directory
  - ai-engineering                       # a built-in lens, or a repo lens in .agents/review/lenses/<name>.md
  - payments-idempotency                 # (rubric-composition.md § Review lenses)
```

---

## Profile knob

`profile` is a single knob that maps to three correlated settings.
`balanced`'s `medium` tier equals today's default (75); severity fans the other tiers out around it by default.

| Profile | Generation aggression | Confidence bar — critical / high / **medium** / low | Inline placement cap per file |
| --- | --- | --- | --- |
| `chill` | Low — only high-confidence, high-severity findings | 75 / 85 / 90 / 95 | 3 |
| `balanced` | Medium — today's defaults | 65 / 70 / **75** / 85 | **5** |
| `assertive` | High — include lower-confidence and lower-severity findings | 60 / 65 / 70 / 85 | 7 |

The **medium** column is each profile's historical single threshold (`chill` 90, `balanced` **75**, `assertive` 70); severity fans the bar out around it by default. A flat `per_comment_confidence_threshold: N` override collapses all four tiers back to `N` (pre-severity behavior).

The cap column governs **placement only** — how many findings are posted as inline comments per file on the Step 4 review. It applies to every run; `pr-reviewer` runs the identical pipeline and posts in both relations (`rubric-composition.md § Placement (Step 2.9b)`).
It never discards a finding: overflow is deferred to the review body.
The confidence threshold is the only setting that decides whether a finding is reported at all, which is why the Step 3 terminal report (local output, no posting cost) has no cap in any profile.

The `balanced` row in the table is the definition of today's defaults — if any default changes in the agents, update this row to match and bump the config schema version.

`assertive` operationalizes Bugbot's "we turned aggression UP" insight as an explicit opt-in: lower threshold, more inline slots.
Use only in repos with high author trust in automated review (experienced team, high review culture).

`chill` is the inverse: conservative for repos where false positives are especially costly (public APIs, security-sensitive code, solo maintainer projects).

---

## Severity-aware thresholds (default)

`severity_thresholds` refines the single per-comment bar into one bar per severity tier,
and it is **on by default** — the goal is that what the reviewer surfaces is what an
author actually wants to react on.

`pr-reviewer` tiers every finding with [`severity.md`](./severity.md) in the same pass as
the confidence rating (never a separate per-finding call),
then uses `severity_thresholds[tier]` as the effective threshold in
`per-comment-confidence.md`. The `medium` tier anchors the profile's historical bar
(**75** for `balanced`), so a typical finding is gated exactly as before; `critical` /
`high` get a lower bar so a probable serious bug surfaces even at moderate confidence,
and `low` gets a higher bar so trivia needs near-certainty or is deferred. Set the map
explicitly to tune it, or set a flat `per_comment_confidence_threshold: N` to collapse
all tiers back to the pre-severity uniform bar.

```yaml
severity_thresholds:
  critical: 65
  high: 70
  medium: 75   # equals the balanced flat default
  low: 85
```

Two invariants keep this from re-deriving policy the severity rule deliberately does
not own:

- The **numbers live here**, not in [`severity.md`](./severity.md) — it emits the tier only.
- The tier also drives the `(blocking)` decoration (`critical` / `high` ⇒ `(blocking)`),
  per [`severity.md`](./severity.md) § Mapping to a reviewer's blocking flag — **except** a
  tier raised only by the Step 2 path floor, which stays non-blocking (see that section).

---

## Filters

`filters:` is a declarative list of category names that suppress entire classes of findings before they reach the confidence gate.
This is Diamond's first-class noise-suppressor mechanism — a filter entry drops any finding the agent would have produced in that category, without touching the detection logic.

| Filter name | What it suppresses |
| --- | --- |
| `naming-nits` | Any finding whose sole substance is a name/identifier rename suggestion |
| `defensive-null-checks-in-safe-contexts` | Null-check suggestions in code paths where type narrowing or static analysis guarantees non-null |
| `import-ordering` | Suggestions about import order when the file does not already enforce a convention |
| `trailing-commas` | Trailing comma style suggestions |
| `prefer-const-over-let` | `const`/`let` preference findings where `let` is not mutated |

Teams add their own filter names to this list; `pr-reviewer` treats any unknown filter name as a tag to match against the finding's category annotation.
Unknown filter names do not error — they are simply never matched until a rubric produces a finding tagged with that name.

An entry of the form `finder:defect-class@glob` suppresses one finding class on matching paths.
`finder` and `defect-class` are values from the `FINDERS` and `DEFECT_CLASSES` enums in [`fingerprint.mjs`](../../pr-reviewer/scripts/fingerprint.mjs); `glob` matches the finding's repo-relative path.
`/pr-review remember` writes this form.

```yaml
filters:
  - quality:maintainability@scripts/eval/golden/**   # ✓ drops quality/maintainability findings under that folder
  - correctness:nil-deref@src/legacy/*.ts            # ✓ one class, one set of files
  - stop being picky                                 # ✗ matches nothing: not a category tag and not finder:class@glob
```

Two classes are never filtered, whatever the entry says: a finding decorated `(blocking)`, and a `standards` finding that cites a governing doc.
A blocker is a defect, not a preference, and a governing doc is the repository's own rule.

A finding dropped by a filter is logged:

```
[filter] DROP src/foo.ts:42 — category "naming-nits" suppressed by review config
```

Filters apply after verification, so a filter never hides a candidate nobody checked.
Filters are counted in the Quality Gate summary: `Filter drops: N`.

---

## Path instructions

`path_instructions:` is an ordered list of glob → instruction pairs.
When a finding targets a file matching a glob, the instruction is prepended to that finding's `Evidence` input at the `per-comment-confidence` (2.7) step, giving the confidence skill additional context for scoring.

Path instructions do NOT:
- Change confidence thresholds.
- Override filter suppressions (a filtered finding stays filtered regardless of path instructions).
- Enable new rubrics (use `lenses:` or `--with` for that — [`rubric-composition.md` § Review lenses](./rubric-composition.md#review-lenses)).

```yaml
path_instructions:
  - path: "packages/auth/**"
    instruction: "Treat any missing permission check as a blocker, not a suggestion."
  - path: "*.test.ts"
    instruction: "Flag test assertions that do not actually exercise the behavior described in the test name."
```

---

## Hierarchical discovery

Subtree config files are discovered by traversing **upward** from the changed file toward the repo root, collecting all `<dir>/.review.yaml` files found along the path.
The repo-level default (`.agents/review/config.yaml`, else the deprecated `.github/review.yaml` or root `.review.yaml`) is then prepended as the lowest-precedence base.
This is Bugbot's model: a subtree can add filters and path instructions for its own files without affecting the whole repo, but it never changes a run-level knob ([§ Run-level knobs](#run-level-knobs)).

### Merge precedence

The agent resolves each changed file's per-file fields by merging all discovered files, **closer-to-the-changed-file first**; the run-level knobs are never merged (table below):

```
.agents/review/config.yaml        ← lowest precedence (repo-level default base)
                                     (else the deprecated .github/review.yaml, else ./.review.yaml)
<subdir>/.review.yaml             ← adds per-file fields for files under <subdir>/
<subdir>/<nested>/.review.yaml    ← adds to both for files under <nested>/
```

Merge rules by field:

| Field | Merge rule |
| --- | --- |
| `profile`, `severity_thresholds`, `per_comment_confidence_threshold`, `models`, `critical`, `impact_image` | **Base only, never subtree-merged** — run-level knobs, read once from the repo-level config at the PR's base commit ([§ Run-level knobs](#run-level-knobs)); a subtree `.review.yaml` that sets one is ignored. |
| `filters` | **Union** — filters from all files in the hierarchy apply; a closer file cannot un-filter a category from the base |
| `path_instructions` | **Concatenation** — all instructions from all files apply, with closer-file instructions listed first |
| `lenses` | **Union** — every lens named by any file in the hierarchy loads for that config's files; a closer file cannot remove a lens the base names. Read at the base commit with the lens files themselves (`.agents/review/lenses/`), by [`select-lenses.mjs`](../../pr-reviewer/scripts/select-lenses.mjs) |

Example: `.agents/review/config.yaml` sets `profile: chill`, and `src/payments/.review.yaml` sets `profile: assertive` and adds `naming-nits` to `filters:`.
Every file, including those under `src/payments/`, is reviewed at `chill`, because a subtree `profile` is ignored.
Only files under `src/payments/` drop `naming-nits` findings, because `filters` is a per-file union.

### Loading algorithm

For each changed file path `P`:

1. Split `P` into its directory components.
2. Walk upward from the file's directory toward the repo root, collecting each `<dir>/.review.yaml` found.
3. Stop at the repo root (do not cross the `.git` directory boundary).
4. Prepend the repo-level default as the lowest-precedence base: `.agents/review/config.yaml`, else the deprecated `.github/review.yaml`, else the deprecated root `.review.yaml`.
5. Merge the collected configs in precedence order (default base last).
6. Apply the merged per-file fields to this file's findings.
   Never take a run-level knob from this merge; read it from `context.reviewConfig` ([§ Run-level knobs](#run-level-knobs)).

Run this once per changed file at the start of Step 1 (change-scope understanding), not per finding.

---

## Config loading step

`pr-reviewer` loads the effective config **before Step 2 (Review)**.
Add this step immediately after Step 1.6 (lens loading), labelled **Step 1.7: Load review config**.

```bash
# Step 1.7 — Load review config
CHANGED_FILES=$(git diff --name-only origin/main...HEAD 2>/dev/null || \
  gh api repos/$REPO/pulls/$PR_NUMBER/files --jq '.[].filename')

declare -A FILE_CONFIGS  # path → effective filters / path_instructions (run-level knobs: § Run-level knobs)

for f in $CHANGED_FILES; do
  # Subtree overrides (unchanged): walk up collecting <dir>/.review.yaml
  dir=$(dirname "$f")
  configs=()
  while [[ "$dir" != "." && "$dir" != "/" ]]; do
    [[ -f "$dir/.review.yaml" ]] && configs=("$dir/.review.yaml" "${configs[@]}")
    dir=$(dirname "$dir")
  done
  # Root/default base: .agents/review/config.yaml, else the deprecated .github/review.yaml, else ./.review.yaml
  for base in ".agents/review/config.yaml" ".github/review.yaml" ".review.yaml"; do
    if [[ -f "$base" ]]; then configs=("$base" "${configs[@]}"); break; fi
  done
  # configs is now base-first (lowest precedence first) — merge filters / path_instructions later
  FILE_CONFIGS["$f"]="${configs[*]}"
done

# An empty chain means no filters and no path instructions for that file.
# profile and the confidence thresholds are never read from this chain: take them from
# context.reviewConfig (§ Run-level knobs). With no base config the run defaults to profile: balanced.
```

The effective config is consumed by:

- `per-comment-confidence.md` (2.7) — its bars come from `context.reviewConfig` ([§ Run-level knobs](#run-level-knobs)), applied by `finalize.mjs`, never from the per-file chain above.
- The filter evaluation (Step 2.5, after verification) — drops findings in suppressed categories and `finder:class@glob` entries.
- The path-instruction injection at `per-comment-confidence.md` (2.7) — appends instruction to Evidence.

## Run-level knobs

`profile`, `severity_thresholds`, `per_comment_confidence_threshold`, `models`, `critical`, and `impact_image` govern the whole run, not one file's findings.
`prepare-review.mjs` resolves them once, from the repo-level config (`.agents/review/config.yaml`, else the deprecated `.github/review.yaml` or root `.review.yaml`) **at the PR's base commit**, and writes them to `context.reviewConfig`.
**Why:** read from the head, a PR could lower its own review bar by editing the file it is reviewed under.

| Key | Values | Applied by | Beaten by |
| --- | --- | --- | --- |
| `profile` | `chill` / `balanced` / `assertive` | `finalize.mjs` — confidence bars and per-file inline cap | `severity_thresholds` (that tier's bar), `per_comment_confidence_threshold` (every bar); the cap stays the profile's |
| `severity_thresholds` | block-style map of `critical` / `high` / `medium` / `low` → 0–100 | `finalize.mjs` — a named tier replaces the profile's bar for that tier only | `per_comment_confidence_threshold` |
| `per_comment_confidence_threshold` | 0–100 | `finalize.mjs` — one bar for every tier | — |
| `models` | block-style map; `workers:` is `opus` / `sonnet` / `haiku` / a `claude-*` id | `prepare-review.mjs` — `context.reviewConfig.models.workers`; the caller passes it as the worker dispatches' model ([`pr-review` § Step 2](../../../skills/quality/pr-review/SKILL.md#step-2-dispatch-the-agent)) | — |
| `critical` | `auto` (default) / `always` | `pr-reviewer.md` Step 2 — the rubric load ([`rubric-composition.md` § Load order](./rubric-composition.md#load-order)) | CLI `--no-critical` |
| `impact_image` | `false` (default) / `true` | `prepare-review.mjs` — `context.impactImage`; off, it is `skipped (not enabled …)` and the host is never probed ([`posting.md` § The impact image](../../pr-reviewer/rules/posting.md#the-impact-image)) | CLI `--impact-image` on `prepare-review.mjs` turns it on |

1. Take these values from `context.reviewConfig`.
   Never re-read the head's repo-level config for them, and never apply a head value the context does not carry.
2. A value outside its domain is ignored, never coerced.
   `prepare-review.mjs` adds `review config <source>: ignored invalid <key>: <value>` to `anomalies[]`, which reaches `RUN_ANOMALY`.
3. A config change applies to PRs whose base contains it.
   The PR that adds or edits the repo-level config is still reviewed under the base's settings.
   A base file that exists but cannot be read (a failed blob fetch, or a contents-API error other than 404) leaves every knob at its default and adds `review config <path>@<sha> (unreadable): using defaults` to `anomalies[]`.
   Neither the legacy `.review.yaml` nor the head's file stands in for it.
4. To try a config before merging it, pass `--config <file>` to `prepare-review.mjs`; that file replaces the base read for the run, and `context.reviewConfig.source` names it.
   An unreadable `--config` file leaves every knob at its default and adds `review config <file> (unreadable): using defaults` to `anomalies[]`.
5. Subtree `<subtree>/.review.yaml` files never set these keys; they still scope `filters:` and `path_instructions:` per file.
6. `filters:`, `path_instructions:`, `standards:`, and `measurable:` also shape what the review reports, but they are not run-level knobs: `context.reviewConfig` does not carry them, so take them from [Step 1.7](#config-loading-step).
   Step 1.7 reads the head checkout, the repo-level file included, so the base-commit read above does not cover these four keys: a PR that edits one changes which findings its own review produces and how they are scored or gated.

```yaml
# ✓ every review on this repo runs the pre-mortem and surfaces findings down to the assertive bars
critical: always
profile: assertive
```

```yaml
# ✗ ignored — `strict` is not a profile, `yes` is not true or false, and `depth` was removed (the
#   routed tier decides); the run keeps balanced and no impact image, and lists all three keys in RUN_ANOMALY
profile: strict
impact_image: yes
depth: max
```

---

## Integration with per-comment-confidence.md

`per-comment-confidence.md` reads the per-comment confidence threshold from the run's resolved profile in `context.reviewConfig` — one value per run, never per changed file ([§ Run-level knobs](#run-level-knobs)):

```
threshold = resolved_profile.per_comment_confidence_threshold
            (default: 75 when no config is present or profile: balanced)
```

A flat `per_comment_confidence_threshold: N` collapses every tier's bar to `N`, with or without a `profile:` field ([§ Run-level knobs](#run-level-knobs)).
`profile` still selects the per-file inline cap: `profile: assertive` with `per_comment_confidence_threshold: 75` gates every tier at 75 and keeps `assertive`'s cap of 7, and with no `profile:` the `balanced` cap of 5 applies.

---

## High-stakes paths

`high_stakes_paths:` is an optional list of case-insensitive regexes naming this repo's critical
code beyond the built-in list — the paths where a small delta must never take the cheap review
path ("authorization", "payment", and whatever this repo's equivalents are).

- The **built-in list lives in one place** — `agents/pr-reviewer/scripts/classify-shape.mjs`,
  derived from its path-shape detectors for `auth` (auth/authz/authorization/authentication/
  oauth/sso/rbac/acl/permissions), `payments` (billing/payments/invoicing/checkout/subscription),
  `schema-migration` (migrations, `schema.*` files), `infra` (infra/infrastructure/terraform/
  helm/k8s/kubernetes, Dockerfiles, `*.tf`), and `secrets` (secrets/credentials/`.env*`) — and
  is matched on token boundaries, so top-level `auth/**` matches and `author/**` does not.
  (`api-contract` paths are deliberately not high-stakes: a contract edit escalates within
  incremental rather than forcing full.)
- Config entries **extend** that list; they can never remove a built-in.
- `prepare-review.mjs` unions the repo-level list at the PR's base commit with the head's: a PR may add a high-stakes path but never remove one the base declares.
- Effect: any delta file matching either list puts the file in `HIGH_STAKES_FILES`, which forces
  `RUN_MODE = "full"` at Step 1.2b and marks the change `high-stakes-path` for Persona 1's shape
  checklists.
- Merge rule across the discovery hierarchy: **union**, like `filters:`.

```yaml
high_stakes_paths:
  - "(^|/)ledger(/|$)"
  - "packages/tenant-isolation/"
```

---

## Standards

`standards:` is an opt-in list of glob → standards-source entries that feed the
`standards-conformance.md` lens (Step 2.4d).
Each entry supplies additional normative documents or inline rules for files matching its glob.

```yaml
standards:
  - path: "packages/api/**"          # glob the entry applies to
    docs: ["docs/api-guidelines.md", "packages/api/CLAUDE.md"]   # loaded and enforced as standards
    must:                             # inline normative rules (treated as "must:" statements)
      - "Every endpoint validates input with a schema before use."
      - "No raw SQL — use the query builder."
```

### Schema

| Field | Required | Description |
|---|---|---|
| `path` | yes | Glob pattern matching the changed files this entry applies to |
| `docs` | no | List of file paths to load as standards for matching changed files |
| `must` | no | List of inline normative rule strings, each treated as a "must:" statement |

At least one of `docs:` or `must:` must be present.

### Merge rule

`standards:` entries **concatenate** across the discovery hierarchy — identical to
`path_instructions`.
Entries from closer-to-the-changed-file `.review.yaml` files are listed first (higher
precedence).
A closer entry does not suppress a further entry; both apply.

### `path_instructions` vs. `standards` — the key distinction

These two config fields serve different purposes and should not be confused:

**`path_instructions`** is a **confidence nudge**.
It injects a glob-scoped instruction string into a finding's `Evidence` input at Step 2.7
(`per-comment-confidence.md`), giving the confidence scorer additional context.
It does not produce findings of its own; it only influences the scoring of findings that already
exist.

**`standards`** produces **real findings**.
The standards-conformance lens (Step 2.4d) compares the diff against the normative statements
loaded from `standards:` entries (and auto-discovered governing docs), and emits `issue:` /
`suggestion:` findings for clearly violated rules.
Each finding must cite the governing-doc `path:line` as grounding evidence and passes every
downstream quality gate unchanged.

Use `path_instructions` when you want the reviewer to weigh a contextual consideration during
confidence scoring.
Use `standards` when you want the reviewer to enforce a written rule as an explicit finding.

---

## Measurable

`measurable:` sets how hard the measurability lens
([`measurability-review.md`](./measurability-review.md), Step 2.4e) presses on a missing signal.
It is a single scalar, not a list, because it configures a bar rather than a scope.

```yaml
measurable: advisory      # strict (default) | advisory
```

| Value | Effect |
|---|---|
| absent, or `strict` | `--strict` is passed to `measurable audit`. A `missing` signal on a path with a **new failure mode** is an `issue:` and counts like any other `issue:`; an `unlinked` signal is an aggregated `suggestion:`. This is the default. |
| `advisory` | The lens still runs and reports, but nothing it emits reaches `FAIL_REASONS`. A `missing` signal is a `suggestion:`; an `unlinked` signal is an aggregated `nitpick:`. Opt down here when a missing signal should be surfaced but never gate a merge. |

Two properties this field deliberately does **not** have:

- **It cannot make `unlinked` blocking.** A signal that exists but maps to no named regression
  detector is never an `issue:` and never blocks, in either level — the `measurable` skill's own
  rule, honoured here rather than re-litigated. Strict only raises it from a `nitpick:` to a
  `suggestion:` so a regression-detector gap carries weight without failing a correct change.
- **It has no reviewer-side self-escalation.** The level is a claim about the repository's release
  bar, so it comes from the default (strict), this field, or an explicit `--measurable-strict` /
  `--measurable-advisory` on the invocation; the reviewer never changes it on its own judgment.

To turn the lens off entirely, pass `--no-measurable` on the invocation. There is deliberately no
`measurable: off`: a repository silently disabling a lens for every reviewer is the shape that makes
a review's silence unreadable, whereas a flag is visible in the run announcement.

---

## What this rule does not do

- Define how rubrics are authored or loaded — that is `rubric-composition.md`.
- Govern how the review is posted — `pr-reviewer` posts one visible `COMMENT` review at Step 4 unconditionally, with no authorization gate.
- Replace per-run flags — `--no-critical` and `--with` still override on a per-invocation basis and take precedence over the review config's profile settings.
