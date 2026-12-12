---
title: Memory buckets — the canonical LoreKit bucket taxonomy
impact: HIGH
tags:
  - lorekit
  - memory
  - lessons
  - self-improvement
  - taxonomy
  - reference
---

# Memory buckets

This is the single map of every LoreKit bucket the skills and agents use.
Read it when a bucket name is unclear, when wiring a new read or write, or before proposing to rename one.

Every bucket is a LoreKit **tag** plus a **key namespace**, written to a **scope** (`global` or `repo::{owner}/{repo}`).
The shared record schema and the `seen_count` UPDATE contract are owned by [`write-pipeline.md § Lesson-scope entries`](../../../skills/authoring/persistent-memory/rules/write-pipeline.md#lesson-scope-entries); the loop design (read step, promotion gate, entrenchment guards) is the `lorekit-setup` skill.
This file does not restate those — it only names the buckets and says which kind each one is.

---

## Contents

- [The kinds](#the-kinds)
- [Retired reviewer buckets](#retired-reviewer-buckets)
- [Fast lane (`loop::lessons`)](#fast-lane-looplessons)
- [Master table](#master-table)
- [First-class properties in LoreKit (`kind` + `host`)](#first-class-properties-in-lorekit-kind--host)
- [Why the tags are not kind-prefixed](#why-the-tags-are-not-kind-prefixed)
- [See also](#see-also)

---

## The kinds

The names encode the **host** (which skill or agent owns the bucket), not the **kind**.
That is the one thing to internalize: a name like `ci-auto-fix-lessons` tells you the host, so you must look up the kind here.
There are three **learned** kinds, plus **state records**, which are a different shape of thing entirely.

| Kind | What it holds | Lifetime | Read cadence | Changes behavior? |
| --- | --- | --- | --- | --- |
| **Lessons** | Procedural "how to do better next time" rules, distilled from experience. | Durable (~90d, refreshed on re-sighting). | At the **start of every run** of the host. | No — advisory input only, until a human promotes one into source. |
| **Bus** | Raw, per-item outcome events awaiting distillation. | Volatile (short TTL, ~30d). | At **promotion time only** — never loaded per-run. | No — it is raw material, not a signal. |
| **Signal** | A durable, learned per-repo filter derived from resolved outcomes. | Durable (~60d). | At the **start of every run**, like lessons. | No — it biases which findings survive, advisory only. |
| **State record** | One current fact a host needs from its own last run, written mechanically. | Short TTL (~7d), refreshed on every write. | At the **start of every run**, and written back at the end. | **Yes — authoritatively.** It is parsed and branched on, not weighed. |

Only the **Lessons** kind follows the `loop::<host>-lessons` convention.
The three **Bus** buckets and the single **Signal** bucket are tagged `loop::…` too, but they are not lessons — that shared prefix is the main source of confusion.
**State records are tagged `ci::…` and never `loop::…`**, precisely so nothing reads one as advice: the entrenchment guards that govern lessons do not apply to a record that contains no judgment, and the guards that *do* apply are different ones (bounded cardinality, no secrets, explicit TTL, never on the critical path). Their contract lives in the external `lorekit-setup` skill, `rules/ci-state-records.md` — read it before adding one.

---

## Retired reviewer buckets

The `review-outcomes` Bus, the `reviewer-lessons` Lessons, and the `reviewer-comment-relevance` Signal are retired: nothing in this repository reads them, so do not add a writer for them.
The reviewer's learned memory is the [fast lane](#fast-lane-looplessons) only: it reads `reviewer::` lessons and writes none; the `pr-review-state` state record below is its only write.
A repository that wants the reviewer to stop raising a class of finding for good adds a `filters:` entry to `.agents/review/config.yaml` (`/pr-review remember` prints the diff).

---

## Fast lane (`loop::lessons`)

A lesson is written on one deterministic failure event, read on the next related run, and then either promoted into a repo file by atelier's [promotion step](../../../skills/workflow/atelier/rules/promote.md) and archived, or left to expire.
Repo files (`AGENTS.md`, `.agents/review/lenses/`, `.agents/intent/profiles/`, `.review.yaml` `filters:`) are the slow lane and always win: a read drops archived keys and every key listed in `.agents/memory/promoted.txt`.

Tag `loop::lessons` plus `lessons::<prefix>`, key `<prefix>::<sig>` (`reviewer::<finder>:<class>@<dir>/**`, `aw-verify::<profile>:<item>@<dir>/**`, `ci::<job>:<error-code>`), `kind: lesson`, `host` = the writing skill, scope `repo::{owner}/{repo}`, `ttl_days: 60` on every write, JSON value ≤ 400 bytes with a lesson ≤ 200 chars.

[`agents/shared/scripts/lessons.mjs`](../scripts/lessons.mjs) owns the key, the value, the filter, and the arms; never build a call by hand.
Agents run it as `$AGENT_SUPPORT/shared/scripts/lessons.mjs`; skills set `L="$(cd -P "${CLAUDE_SKILL_DIR}/../../.." && pwd)/agents/shared/scripts/lessons.mjs"`.

| Arm | When | What the script does |
| --- | --- | --- |
| `off` | `AW_MEMORY=off`, no lorekit tools, no `repo::` scope, or a missing stub | prints `LESSONS: arm=off loaded=0` or `LESSON: skip`; the run continues |
| `file` | `EVAL_LOREKIT_STUB=<memories.jsonl>` | reads that file; appends writes and archives to `ops.jsonl` beside it |
| `on` | otherwise | prints one `CALL mcp__lorekit__<tool> <json>`; make that call, then for a read rerun the command with `--result <saved result>` |

Every call is best-effort: a failed call, a missing tool, or a missing script is skipped silently and never stops a run.

| Skill | Reads (`search`, one call, ≤ 5 records, ≤ 1 KB) | Writes (`write`, one per event) |
| --- | --- | --- |
| `branch-reviewer`, `pr-reviewer` | `reviewer`, with the changed files, before the finders; amplify lessons brief the finders, suppress lessons go only to `finalize.mjs --lessons` | — |
| `implement-suggestion`, `review-loop` local mode | — | `reviewer` `suppress` on a declined verified finding (`trigger: declined`) |
| `scripts/record-comment-relevance.mjs --human-comment` | — | `reviewer` `amplify` on a defect a human found that the reviewer missed (`trigger: missed`) |
| `intent`, `aw` | `aw-verify` (`aw`: `aw-verify,ci`), with the files the change will touch, before the first `--check` | — |
| `aw-verify` | — | `aw-verify` when a criterion failed, then passed after a fix commit (`trigger: verify-fail-fixed`) |
| `ci-auto-fix`, `prepare` (through it), `atelier` Build | `ci`, before the first edit | `ci` after a red check went green on a fix that touched no test source (`trigger: ci-fix`) |

`lessons.mjs applied --lessons <search out> --artifacts <files>` computes `memory.applied` from the run's artifacts, never from the model's say-so.

---

## Master table

### Lessons (`loop::<host>-lessons`, key `<host>-lessons::<slug>`)

The **Host** column is the LoreKit `host` VALUE — the string a `memory.write` stores and a
`?host=` / `--host` / `memory.list host:` filter matches. It is derived from the bucket tag by
`inferKindHost` (`loop::<x>-lessons` → `host = <x>`), so it is always the tag's `<x>` segment and
never the name of the agent that happens to own the bucket. Where the two differ the owning agent
is named in parentheses; setting `host` to the agent name instead would split the bucket across two
hosts and silently halve every usage roll-up.

| Bucket | Host | Read → Write | Scope default | Notes |
| --- | --- | --- | --- | --- |
| `aw-lessons` | `aw` | run start → on friction | `global` \| `repo::` | Promotes to `diagnose`; schema in [`self-improvement-loop.md`](./self-improvement-loop.md). |
| `aw-tester-lessons` | `aw-tester` | spec run start → on spec-verify friction | `global` \| `repo::` | UI-verification lessons. Also read by `ui-verify` at author time (cross-bucket read). |
| `ui-verify-lessons` | `ui-verify` | `run`: reads at start, writes on spec-navigation friction | `global` \| `repo::` | Spec-quality / navigation lessons for PR-preview verification. The runner writes navigation friction here, locator friction goes to `aw-tester-lessons`. |
| `ci-auto-fix-lessons` | `ci-auto-fix` | Phase 3 → Phase 8·9 | **`repo::`** | More conservative: `seen_count ≥ 5` promotion; regression lessons `volatile`, 30d. |
| `ideate-lessons` | `ideate` | Phase 0 → Phase 7 | `global` \| `repo::` | Mechanics only — divergence runs lessons-blind. |
| `improve-lessons` | `improve` | `discover` / `validate` start → on a pattern that held across hypotheses | **`repo::`** | Never one hypothesis's numbers: those are the `improve-hypotheses` bus. |

### Bus (`loop::improve-hypotheses`, key `improve-hypotheses::<id>`)

| Bucket | Owner rule | Producer → Consumer | Lifetime | Never |
| --- | --- | --- | --- | --- |
| `improve-hypotheses` | [`improve/rules/bus.md`](../../../skills/workflow/improve/rules/bus.md) | `improve` (`discover` writes `proposed`; `bus.mjs --apply` moves it) → `improve verify`, which judges each deployed record against its baseline | 90d, refreshed on write, scope `repo::{owner}/{repo}`, `kind: bus` and `host: improve` set explicitly; also tagged `skill::improve` and `status::<state>` | **Never injected as advice and never gates a stage.** One key per hypothesis, bounded by `max_open`; JSON value, written with `expected_version`. |

### Signal (`deployment-verify-autonomy`, key `deployment-verify-autonomy::<risk class>`)

| Bucket | Owner rule | Producer → Consumer | Lifetime | Read |
| --- | --- | --- | --- | --- |
| `deployment-verify-autonomy` | [`deployment-verify/rules/autonomy.md`](../../../skills/testing/deployment-verify/rules/autonomy.md) | `deployment-verify` `scripts/signal.mjs` (a human approve or override at a hold, a ROLLBACK verdict, a recorded revert) → `deployment-verify` `scripts/promote.mjs` at each hold | durable 60d, refreshed on write | At each hold, only when `release.yml` has a `promotion:` rule. |

`kind: signal`, `host: deployment-verify`, set explicitly; scope `repo::{owner}/{repo}`, one record per risk class (`critical`, `data`, `api`, `config`, `ui`, `other`), written with `expected_version`.
It is advisory: it shapes an `AUTO` / `HUMAN` recommendation printed beside a hold, and nothing advances or flips a flag because of it.

### Knowledge (`codebase-knowledge`, keys `knowledge::<symbol>@<path>` and `hotspot::<path>`)

| Bucket | Owner rule | Producer → Consumer | Lifetime | Read |
| --- | --- | --- | --- | --- |
| `codebase-knowledge` (symbol) | [`codebase-knowledge.md`](./codebase-knowledge.md) | any host that verifies a fact about a symbol → every code-changing host at its plan/apply seam | durable 90d | When a changed symbol matches — never wholesale. |
| `codebase-knowledge` (hotspot) | [`codebase-knowledge.md`](./codebase-knowledge.md) | any host that confirms a defect in the file → every code-changing host at its plan/apply seam | durable 90d | When a changed path matches. |

**A bucket in this taxonomy whose Producer column cannot name a step or a script is unimplemented, whatever its rule file says.** A read against an empty bucket is indistinguishable from a read against a repository that happens to know nothing.

Both are **`signal`** kind and **`reviewer`** host, set explicitly — LoreKit infers `kind`/`host` from a `loop::` tag only, and these are tagged `codebase-knowledge`.
They are the cross-branch, cross-author half of the memory layer: keyed by **symbol** and by **path**, not by branch or by PR, so what one author's PR taught a host about `retryRequest` is available on the next author's PR that touches it.
Neither is a lesson and neither is advice — a symbol record holds a fact about the code (a checked invariant, a caller that depends on a signature, a defect this symbol produced before) and a hotspot record holds counters (`missed`, `confirmed`, `regressed`).

Two properties keep them safe to read on every run:

- **They raise priority, never lower a tier and never suppress.** A hotspot cannot silence a finding, and an empty hotspot record is not evidence of safety. Suppression, where a host needs it, belongs behind verification, never here.
- **They are surfaced only once earned.** A hotspot shows to a reader at `confirmed >= 2`, or `missed > 0`, or `regressed > 0`; a docs file with only doc-sync findings is never recorded. Both gates are in-process (no extra read or write), see [`codebase-knowledge.md`](./codebase-knowledge.md).
- **They are keyed to something structural.** A record keyed by prose re-keys on every re-phrasing and accumulates nothing; `knowledge::<symbol>@<path>` and `hotspot::<path>` survive a rename of the finding but not a rename of the code, which is the correct sensitivity.

**`codebase-knowledge` is the one shared cross-loop bucket, read *and* written by many hosts.** Because these records are keyed by symbol and path rather than by loop, they are the one bucket every host reads across the tag boundary. The bucket is **multi-writer**: `aw`, `implement-suggestion`, and `ci-auto-fix` each read it at their plan/apply seam (the moment they hold the concrete file/symbol list they will change), match `hotspot::<path>` / `knowledge::<symbol>@<path>` against those paths and symbols, and plan with that history in hand rather than blind. A host that itself *verifies* a structural fact contributes it back, so the layer compounds across every loop in the repo. Multi-writer is safe only behind the write contract in [`codebase-knowledge.md`](./codebase-knowledge.md): a structural key, `verified_at_sha` and `source_agent` on every fact, only what the run verified, merge-never-clobber, raise-care-never-suppress. The read is the sanctioned exception to bucket isolation — permitted precisely because the key is structural (`symbol@path`), the match is bounded to the plan, and it raises care without suppressing anything. It does **not** license wholesale cross-reads of another host's `loop::<host>-lessons`, which stay siloed by tag.

### State records (`ci::<host>-state`, key `ci-state::<slug>`)

| Bucket | Owner | Producer → Consumer | Scope | Lifetime |
| --- | --- | --- | --- | --- |
| `pr-review-state` | [`pr-reviewer.md § Step 0.7`](../../pr-reviewer.md) | `pr-reviewer` Step 4c → `pr-reviewer` Step 0.7 (its own next run, and nothing else) | `branch::{owner}/{repo}::{head-branch-name}` | 7d, refreshed on every write |

Tag `ci::pr-review-state`, key `ci-state::pr-review-<pr-number>`, `kind: bus`, `host: reviewer`
(set explicitly — `kind`/`host` are inferred only from `loop::` tags, so a `ci::` tag leaves them
NULL). It holds `pr-reviewer`'s own run history for one PR: the delta baseline SHA, the run-mode
history the deep-lens refresh counts, the open-thread set, and the deferred + anchorless findings a
re-review carries forward. It replaced a `<!-- PR_REVIEWER_LEDGER … -->` block inside the report
comment, which coupled the reviewer's memory to its own rendered Markdown.

Three things about it are load-bearing and easy to get wrong:

- **The scope is `branch::`, not `repo::`.** Per-PR state in `repo::` would be the most recently
  updated rows in the scope an agent's SessionStart injection reads, so on a repo with twenty open
  PRs it would displace the lessons that injection exists to deliver — the exact failure
  `ci-state-records.md § The cardinality rule` warns about. `branch::` also lets the record decay
  with the branch it describes.
- **The third segment is the head branch's NAME, never its SHA.** `pr-reviewer` binds it from
  `headRefName` at Step 0.5 for exactly this reason. Substituting `HEAD_SHA` still writes a valid
  record — and mints a brand-new scope on every push, so the record is written once and never read
  again: each re-review misses, takes the first-run path, and loses its delta baseline, its
  carried findings, and `LAST_FULL_SHA` while reporting nothing wrong. A `branch::…::<40 hex>`
  scope holding exactly one row is the signature of a run that made this substitution.
- **It is authoritative, not advisory.** Unlike every other bucket here, a reader branches on it.
  That is why it is version-stamped (`v: 1`) and why an unrecognised version falls back to the
  first-run path instead of being parsed.
- **The 7-day TTL is the whole cleanup mechanism, and it requires nothing to be wired up.** It is
  passed on every write, so it measures how long the PR has been quiet rather than how old the
  record is: an active PR refreshes it each review, and a merged or abandoned one expires seven days
  after its last. No integration, workflow, or cleanup pass is needed — which is the point, since
  most repositories have none. A LoreKit-side GitHub-integration purge on
  `pull_request: closed (merged)` would make it immediate rather than eventual and is **not
  shipped**; treat it as an optional accelerant, never a prerequisite. A record read past its
  expiry is treated as absent (`pr-reviewer.md § Read the record`).
- **`pr-reviewer` cannot delete it.** `mcp__lorekit__memory_delete` is deliberately absent from
  that agent's `tools:` grant, so a reviewer can never delete a memory as a side effect of
  reviewing.


---

## First-class properties in LoreKit (`kind` + `host`)

`kind` and `host` are **first-class LoreKit properties** — tracked columns, not something inferred from the tag string on every read — as of lorekit #372 (migration `00056`). This document remains the authoritative enum for their values.

| Property | Values | Meaning |
| --- | --- | --- |
| `kind` | `lesson` \| `bus` \| `signal` | The memory's role — the three kinds above. |
| `host` | kebab slug (`aw`, `reviewer`, `ci-auto-fix`, `ideate`, … ; `review` for the shared **bus**, `reviewer` for the **signal** — see the inference table below) | The owning skill or agent. |

A loop's `memory.write` may set `kind` and `host` explicitly; when omitted, LoreKit infers them from the `loop::<host>-lessons` tag (below), so a tagged write records them without extra arguments. The `loop::<host>-lessons` **tags stay** — they remain the cross-tool read filter and the back-compat contract — so the property is additive, not a rename.

**Back-compat inference is write-time only — an old memory does not become queryable until it is next written.** `inferKindHost` runs on the write paths (`memory.write`, `POST /memories`, and the usage-event attribution); no read path infers anything. `GET /memories` returns the stored columns verbatim, and `?kind=` / `?host=` filter those stored columns, so a memory written before `00056` keeps `kind`/`host` NULL and **never matches a kind/host filter** — migration `00056` is additive and performs no backfill, by design. The row gains the pair on its next write, because `memory_write`'s upsert merges `kind = coalesce(excluded.kind, memories.kind)`. Same gap in the CLI's **remote** section (`--kind` / `--host` are forwarded to the server); only its **local/offline** rows are rescued, by a client-side mirror of this table in `normalizeEntry`. Treat kind/host filtering as covering memories written or re-written since `00056`; filter the rest client-side on the `loop::…` tag.

The mapping `inferKindHost` applies at write time:

| Tag | Inferred `kind` | Inferred `host` |
| --- | --- | --- |
| `loop::<x>-lessons` | `lesson` | `<x>` |

**What the property unlocks:**

- Query by kind/host directly — `GET /memories?kind=lesson&host=reviewer` (both parameters, plus `kind_mode` / `host_mode`, are in the published OpenAPI spec at `https://lorekit.io/api-docs/spec`), or `npx @lorekit/cli list --kind signal --host reviewer` (implemented in `1.32.0`, but **not listed in `list --help`** — do not read its absence from the help text as the flag not existing).
  **The MCP `memory.list` tool accepts `kind` and `host` too** — alongside `scope`, `tags`, `limit`, `cursor`, `order` and `view` — **as of the LoreKit release carrying lorekit #464**. Older servers expose only `scope`/`tags`/`limit`/`cursor`/`order`, so a client MUST read the live tool schema before sending any of the three: a strict-schema tool rejects an unknown key outright. Where they are available, an MCP client no longer has to list a whole scope and filter client-side. On the `order: "rank"` path the taxonomy filters are applied *before* scoring, so the bounded candidate window is filled with the bucket you asked for. Either way the filter only sees rows that carry the stored columns — see the write-time-only note above, which is why a tag filter remains the safer choice for buckets with pre-`00056` history.
- **Cheap discovery reads** — MCP `memory.list` takes `view: "summary"` (same minimum version as above; probe the schema first), which omits each entry's `value` and returns `value_bytes` + a 200-character `preview` instead. A full-body list of 50 entries is ~95 KB of agent context at the observed ~1.9 KB median lesson; the summary form is ~12 KB. Use it when the question is *which* memories apply, then `memory.read` the handful that matched.
- **Usage tracking** — memory operations are recorded per `kind` and per `host` (on `usage_events`), so reads, writes, and searches are attributable to a family and an owner instead of an opaque tag. LoreKit resolves the pair identically for the stored row and the analytics event (`resolveKindHost`), so an untagged-but-explicit write and a tag-only write are attributed the same way.
- Dashboard grouping by kind. **Filtering by kind in the Explorer is not exposed yet** — its filter dimensions are still the six that [Tags & scopes](https://lorekit.io/docs/tags) enumerates (label, agent, trigger, repository, branch, pull request); neither `kind` nor `host` is among them.

---

## Why the tags are not kind-prefixed

It is tempting to rename these to a kind-first scheme (`lesson::aw`, `signal::deployment-verify-autonomy`) so the kind is legible at a glance.
Do not, unless the whole ecosystem moves together.

The bucket names are a **cross-tool contract**, not internal identifiers:

- The `loop::<host>-lessons` tag convention is defined by the external `lorekit-setup` and `lorekit-memory` skills — renaming forks from it.
- Nothing in the evals pins the bucket names or the `loop::…` tag strings, so no check catches a rename; grep the repo for the old name before you land one.
- LoreKit keys memories by `scope` + `key`; a rename orphans every memory already written under the old name — it does not migrate them.

The clarity fix is the first-class `kind` + `host` **property** (lorekit #372) plus **this document** as the enum — not a tag rename.
The property adds kind-first querying and usage tracking without forking the tag contract or orphaning stored memories.
If a tag rename is ever undertaken anyway, it must land in one change across the rules, the agents, the workflow, the script, the evals, and a documented migration of existing memories — and should be discussed as an ecosystem decision, not a local cleanup.

---

## See also

- [`write-pipeline.md § Lesson-scope entries`](../../../skills/authoring/persistent-memory/rules/write-pipeline.md#lesson-scope-entries) — the shared record schema (a markdown body led by an **Applies when** line, with `seen_count`, `ttl_days`, and the `status::<value>` / `source::<trigger>` tags carried as first-class `memory.write` fields rather than in the body).
- [`self-improvement-evidence.md`](../references/self-improvement-evidence.md) — the evidence for why this taxonomy is worth the wiring: one fully-recorded ten-run episode, the four lessons that were re-derived because nothing carried them, the one that was not, and the failure modes on the other side.
- `lorekit-setup` skill, `rules/ci-state-records.md` (external) — the state-record contract: cardinality, the JSON envelope, TTL-as-liveness-guard, and the guards that replace the entrenchment ones.
