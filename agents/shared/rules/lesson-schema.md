# Lesson schema and LoreKit backend

The record shape every self-improvement loop writes, and the LoreKit tools, scopes, and tag/key namespace that store it.
Loops: `aw`, `implement-suggestion`, `ci-auto-fix`, `ideate`, and the `pr-reviewer` agent.

## Lesson entries

A **lesson scope** is the bucket consumed by a host skill's self-improvement loop (for example `aw-lessons`, `aw-tester-lessons`, `reviewer-lessons`, `implement-suggestion-lessons`, `ci-auto-fix-lessons`, and `ideate-lessons`).
The loops persist these on **LoreKit** (tag `loop::<skill>-lessons`, key `<skill>-lessons::<slug>`, scopes `global` / `repo::{owner}/{repo}`) — see [LoreKit backend](#lorekit-backend).

### The body is markdown, and only markdown

A lesson's `value` is prose a person reads — in a dashboard, in a SessionStart injection, in another agent's context.
Write it to this shape:

```markdown
# <one-line takeaway — what to do, not what the lesson is about>

**Applies when:** <concrete signal — file glob, task type, tool name, error shape>

**What happened:** <the concrete observable from the run>
**Why:** <root cause, if known; "unknown" is allowed>
**Do this instead:** <prescriptive, actionable, testable instruction>
**Promotion target:** <the host rule/step this would harden if promoted, or "none">
```

`Applies when` must be **concrete** (globs, task types, tool names, error shapes) — never "when it feels relevant" — so the read step can match it against the current run.
It is a visible line, not hidden metadata: the reader deciding whether a lesson is theirs needs it first, which is why it sits directly under the title.

**A lesson body carries no hidden or machine-only payload — no HTML comment, no front-matter block, no JSON blob, no `key=value` header.**
Every byte of `value` must render as prose a person can read.
An HTML comment is the worst of both worlds: markdown renders it to *nothing*, so a human sees a lesson that starts mid-thought, while the fields inside it silently disagree with the store's own columns.

### Every store-backed fact has its own field

| Fact | Where it belongs | Why not the body |
| ---- | ---------------- | ---------------- |
| **Recurrence count** | `seen_count`, a store column | `memory_write` sets `seen_count = memories.seen_count + 1` on every overwrite. A count written into prose is a snapshot the writer guessed at and nothing ever updates. |
| **Expiry** | `ttl_days` on the write (`clear_ttl` to make permanent) | Expiry is enforced against the column by the purge and the read filters. A date in prose expires nothing. |
| **Status** (`structural`, `promoted`) | a `status::<value>` tag | Tags are first-class and filterable — `memory.list { tags: ["status::structural"] }` finds them. Prose is not queryable. |
| **Owning host / bucket kind** | the `host` and `kind` write fields | Both are first-class, inferred from the `loop::<host>-lessons` tag when omitted. |
| **Provenance** (repo, branch, commit, PR) | `origin_repo` / `origin_branch` / `origin_commit` / `origin_pr` | First-class, and the dashboard renders them as links. |
| **Trigger** (`stuck-loop`, `command-failure`, …) | the `trigger` write field | Already a facet; restating it in prose adds a line and no information. |

The host **phase** a lesson applies to is not a separate field: it is carried by the `Promotion target` line (which names the host rule or step) and, where it is a matching signal, by `Applies when`.

### Writing rules

- **One lesson per record.** Two takeaways are two keys.
- **Lead with the takeaway.** The `#` title is the instruction, not the topic.
- **Bold label, then one short paragraph.** No nesting past one list level, no sub-headings.
- **Fence every command or snippet**, with a language tag.
- **Budget ~1,500 characters.** A lesson longer than a screen is a document.
- **No run residue** — no transcript excerpts, reasoning traces, session or correlation IDs, timestamps, or "in this run I…" framing.
- **No secrets or PII**, per the privacy pre-flight.

The rule above governs **lesson** bodies.
A CI **state record** is a different shape on purpose — its whole `value` is a JSON object, authoritative and parsed rather than read.
See [`./memory-buckets.md`](./memory-buckets.md).

## LoreKit backend

The operational read/write skill is `lorekit-memory` (installed via `npx @lorekit/cli install`), which wraps LoreKit's `memory.*` MCP tools.

### The tools

| Tool | Use | Permission |
|------|-----|------------|
| `memory.list`   | List lessons for one scope (newest first, tag filter) | read |
| `memory.search` | Full-text search across scopes (supports `repo::owner/*`) | read |
| `memory.read`   | Read one lesson by scope + key | read |
| `memory.write`  | Store or update a lesson (same scope + key updates in place) | read+write |

Write tools need a `lk_rw_*` / `lk_wo_*` token; read tools need `lk_rw_*` /
`lk_ro_*`. An authorization failure is reported once and not retried. If the
`memory.*` tools are not connected at all, the loop is a silent no-op.

### Scope model

LoreKit partitions by a canonical `scope` string (`::` is the only separator;
segments are lowercased):

```text
global                              universal principles
repo::{owner}/{repo}                this repository's lessons
branch::{owner}/{repo}::{branch}    short-lived, this branch only
```

`branch::` is reserved and unused by the loops. `{owner}/{repo}` derives from
the `origin` remote, lowercased, trailing `.git` stripped. **Where a `repo::`
lesson physically lives — LoreKit's hosted server (`remote`, the default) or a
local `.lorekit/` directory, and whether it commits to the repo — is LoreKit's
own control model** (`lorekit doctor` prints the resolved mode). The loop only
selects the scope; it never creates directories or commits files. This replaces
the old `project-shared` opt-in ceremony (a human hand-creating
`<repo>/memory/<scope>/`) — LoreKit's mode is the new control point.

### Bucket = tag + key namespace

LoreKit's partition axis is repo/branch/global, not named buckets like
`aw-lessons`. Each loop keeps its lessons separate with a **tag** and a **key
namespace**:

- Tag: `loop::<skill>-lessons` (e.g. `loop::ci-auto-fix-lessons`). Reads filter by
  it; writes always include it.
- Key: `<skill>-lessons::<kebab-slug>` (e.g.
  `ci-auto-fix-lessons::flaky-test-rerun`). Same `scope` + `key` overwrites in
  place — the mechanism behind recurrence counting.

### Read / write shape

```text
# Read narrow-to-broad (skipped with one report line if memory.* not connected):
memory.list { scope: "repo::{owner}/{repo}", tags: ["loop::<skill>-lessons"], limit: 50 }
memory.list { scope: "global",               tags: ["loop::<skill>-lessons"], limit: 50 }

# Dedup, then write to the classified scope:
memory.search { q: "<lesson keywords>", scopes: ["repo::{owner}/{repo}", "global"], limit: 10 }
memory.write {
  scope: "<global | repo::{owner}/{repo}>",
  key:   "<skill>-lessons::<slug>",
  value: "<lesson body — markdown with a meta comment>",
  tags:  ["loop::<skill>-lessons", "source::<trigger>"],
  source_agent: "<agent>", trigger: "<stuck-loop | end-of-run | …>"
}
```

### Lesson schema

On LoreKit the `value` is **markdown and nothing else** — see
[Lesson entries](#lesson-entries) for the body
shape and the writing rules. A LoreKit lesson keeps in the store's **own first-class fields**: `seen_count` is a
column, expiry is `ttl_days` on the write, status is a `status::<value>` tag,
and `host` / `kind` / `trigger` / `origin_*` are write fields. None of them is
restated in the body — an HTML comment or a `key=value` header inside `value`
renders to nothing for a human and silently disagrees with the columns it
duplicates. The matching signal that used to be a `trigger-context` field is now
a **visible `Applies when:` line** directly under the title, which is what the
read step matches on.

The recurrence contract is the same, but the store executes it: a recurrence
resolves to an UPDATE: the store increments `seen_count` by 1 for you, and
re-passing `ttl_days` refreshes the expiry — so a recurring lesson reaches the
`seen_count >= 3` promotion gate. LoreKit deduplicates on write and owns its own
storage, so there is **no `INDEX.md`, no 200-line cap, and no `consolidate`
pass** — TTL expiry is the decay mechanism, enforced against the column by the
purge and the read filters.

### Migration note

The loops previously stored lessons as markdown under `~/.agent-memory/<scope>/`
(home) and `<repo>/memory/<scope>/` (project-shared). Those directories are no
longer written by the loops. A team wanting to carry forward existing lessons
can export each `entries/*.md` to a `memory.write` call under the mapped scope
(`home` → `global`, `project-shared` → `repo::{owner}/{repo}`), mapping each
frontmatter field to its first-class LoreKit home (`seen_count` → the column,
`expires` → `ttl_days`, `status` → a `status::<value>` tag, `trigger-context` →
the body's `Applies when:` line) rather than carrying the block into `value`.

