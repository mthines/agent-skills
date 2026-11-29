---
title: 'Extended plan.md sections'
impact: MEDIUM
tags:
  - plan
  - extended
---

# Extended plan.md sections

Read when writing a Full-tier `plan.md`, or when File Changes has a `create` row.
The Core brief (Task, Requirements, Guardrails, Acceptance Criteria, Turn Cap, File Changes) is defined in [`../SKILL.md`](../SKILL.md#the-brief-core); this file defines everything else.

## Contents

- [Rule](#rule)
- [Trigger table](#trigger-table)
- [Section templates](#section-templates)
- [Edge Cases](#edge-cases)
- [Validation](#validation)

## Rule

1. Write an Extended section only when the tier is Full **and** its trigger below holds; the executor plans as it works, so a section that only restates what it would discover is noise.
2. Omit an Extended section whose trigger does not hold — never write an empty heading, `N/A`, or `None`.
3. Exception: `## Existing Code Survey` is required in every tier whenever File Changes has a `create` row (`confidence(plan)` rule #10).
4. Exception: `## Edge Cases` is written in Lite and Full whenever its trigger holds, outside the brief's 60-line count ([§ Edge Cases](#edge-cases)).
5. Place Extended sections after `## File Changes`, in the order of the trigger table.

```markdown
<!-- ✗ Wrong — stubbed Extended section -->
## Risks
N/A

<!-- ✓ Right — the trigger does not hold, so the heading is absent -->
```

## Trigger table

| Section | Write when |
| --- | --- |
| `## Lessons applied` | One or more `aw-lessons` matched at intake |
| `## Decisions` | A choice was made between two or more viable options |
| `## Implementation Order` | The change has ordering constraints (a migration before its caller, a type before its users) |
| `## Background & Context` | The why is not obvious from `## Task`, or the domain is unfamiliar to a cold reader |
| `## Technical Approach` | The task spans 3+ components or packages, or the approach is not obvious from File Changes |
| `## Patterns to Follow` | The change must match a convention the executor would not infer from the files it edits |
| `## Edge Cases` | The request, ticket, `brief.md`, or a Guardrail names an edge case, or a File Changes path is an endpoint, handler, or job an `aw-verify` `rules/edge-cases.md` class applies to — and the Acceptance Criteria do not already pin it down |
| `## API / Interfaces` | A public interface, type signature, or config shape is defined or changed |
| `## Existing Code Survey` | File Changes has ≥ 1 `create` row (any tier — rule #10) |
| `## Tests` | Test design needs specific fixtures or a non-default strategy beyond the Acceptance Criteria |
| `## Dependencies` | A dependency is added, removed, or upgraded |
| `## Risks` | Complexity is HIGH, the change is a migration, or an operation is irreversible |
| `## Refinement Contract` | The caller attached one (for example `/fix-bug`'s CEGIS contract) — copy it verbatim |
| `## Progress Log` | Written by the executor on its first entry; the brief's author adds it only to log a plan iteration |

## Section templates

````markdown
## Decisions

| Decision | Alternatives Rejected | Rationale |
| -------- | --------------------- | --------- |
| {choice} | {option — why not}    | {why}     |

## Implementation Order

1. {atomic, verifiable step naming the file it touches}

## Technical Approach

<!-- Architecture, data flow, integration points. Never function bodies.
     Add a Mermaid diagram (flowchart / sequenceDiagram / stateDiagram-v2)
     only for 3+ components, a state-machine change, or a migration. -->

```mermaid
flowchart LR
  A[aw brief] -->|plan.md| B[Executor]
  B --> C{run-checks PASS?}
  C -->|yes| D[draft PR]
  C -->|no| B
```

## Existing Code Survey

| Planned new unit | Searched for | Closest existing match | Verdict | Rationale |
| ---------------- | ------------ | ---------------------- | ------- | --------- |
| {new fn/module}  | {grep terms, def/ref lookups run} | {path:symbol or none} | {EXTEND \| WRAP \| BUILD NEW} | {why} |

## Edge Cases

- EC-{n} (applies to: AC-{m}) [{kind}:{target}] {Class} — {probe} → {expected graceful outcome}

## Tests

| Type | Test Case | File | Validates |
| ---- | --------- | ---- | --------- |

## Dependencies

- {package}@{version} [new]

## Risks

| Risk | Likelihood | Impact | Mitigation |
| ---- | ---------- | ------ | ---------- |

## Progress Log

- [{YYYY-MM-DDTHH:MM:SSZ}] Phase 1: plan version {N} written — {initial | user-iteration | auto-replan}
````

A `BUILD NEW` verdict is valid only when the "Searched for" cell lists the searches that came back empty.

## Edge Cases

The classes, the row format, and what graceful means per surface live in `aw-verify`'s `rules/edge-cases.md` (`${AW_VERIFY_DIR:-$HOME/.claude/skills/aw-verify}/rules/edge-cases.md`); read it before writing a row.
`aw-verify` copies these rows verbatim into its matrix and probes each one, so a row written here is built and tested in the first pass instead of found in Phase 3.

1. **Trigger:** write a row only when its trigger is concrete — the request, ticket, `brief.md`, or a Guardrail names the case, or a File Changes path is the endpoint, handler, or job the class applies to (a write endpoint → Idempotency, Concurrency, or Rejected write; a queue consumer → Duplicate delivery or Poison message; a migration, a schema or wire-shape change, or a feature flag → Compatibility; a new span, log, or event attribute → Privacy). A class with no trigger is left to `aw-verify`; never list it as `n/a` here.
2. **Cap:** at most 6 rows. Rank by the failure the user would hit first; the rest are Phase 3's.
3. **n/a with a reason:** a class the request explicitly raises but the change cannot reach is one line, `- n/a {Class} — {reason}`, so `aw-verify` does not re-add it.
4. **Surface tag:** every row carries `[ui:<route>]`, `[api:<METHOD path>]`, `[worker:<component>]`, or `[telemetry:<span>]`, and `(applies to: AC-{m})` names the criterion it stresses; a `[telemetry:]` row also names the row whose window shows it, `(pairs with: EC-{k})`, or `(pairs with: all)` for Privacy.
5. **Checkable rows become checks (Full only; a Lite brief has no `checks.yaml`):** a row a command can decide (an API status and a row count, a job run twice and a count) also gets an `EC-{n}` entry in `checks.yaml`, `kind: command`, with `requirement:` the R its AC covers. A row only a browser or a live backend can decide stays a row; `aw-verify` probes it.
6. **Never an AC:** an edge row stays `EC-{n}`; promoting it to `AC-{n}` publishes it on the PR, where only what the change must do belongs.

```markdown
<!-- ✗ Wrong — free-form, no surface, no oracle, and a guess the request never raised -->
| Edge Case | Handling |
| Network flakiness | Retry |

<!-- ✓ Right — a concrete trigger (the ticket says "exports are retried by the queue"), a tag, an outcome -->
- EC-1 (applies to: AC-2) [worker:export-runner] Duplicate delivery — the same export.requested message twice → one file in the bucket, one exports row
- EC-2 (applies to: AC-1) [api:POST /api/exports] Rejected write — a bucket not on the allowlist → 403 naming the bucket; no exports row
- n/a Pagination — the endpoint returns one export, never a list
```

```yaml
# checks.yaml — EC-2 is decidable by a command, so it is sealed with the ACs
- id: EC-2
  requirement: R1
  ears: "When an export targets a bucket not on the allowlist, POST /api/exports shall return 403 and write no exports row"
  kind: command
  setup: none
  run: "go test ./internal/export -run TestExportRejectedBucketWritesNothing -count=1"
  expect: "exit 0"
  status: pending
```

## Validation

Check only the sections that are present:

| Section | Pass when |
| --- | --- |
| Decisions | Every row has a non-empty Rationale cell (`confidence(plan)` rule #6) |
| Implementation Order | Steps are numbered and each names a file |
| Existing Code Survey | Present whenever a `create` row exists; every row lists concrete searches |
| Edge Cases | At most 6 `EC-{n}` rows, each with `(applies to: AC-{m})`, a `[kind:target]` tag, a probe, and an expected outcome; every `EC-{n}` id in `checks.yaml` names a row here |
| Technical Approach | Specific enough to implement cold; no pinned function bodies |
| Risks | Every row has likelihood, impact, and mitigation |
| Progress Log | Every entry starts with `[YYYY-MM-DDTHH:MM:SSZ]` (rule #7) |
