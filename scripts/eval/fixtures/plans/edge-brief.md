# Plan: export to an allowlisted bucket
<!-- FIXTURE: a brief with an ## Edge Cases section (EC-1, EC-2). rule#11 accepts an EC-n
     check id only when it names one of these rows. -->

## Task
Export a workspace's data to one of its allowlisted buckets.

## Requirements
1. Exports write only to allowlisted buckets — [user-stated] — "only to the buckets the workspace selected"

## Guardrails
- Do not modify: `internal/billing/**` — the ticket.

## Acceptance Criteria (Definition of Done)
- [ ] AC-1 (covers: R1) [api:POST /api/exports] — When a workspace exports to an allowlisted bucket, the system shall return 201 with the export id.
- [ ] AC-2 (covers: R1) [worker:export-runner] — When an export is requested, the runner shall write one file to the bucket.

## Turn Cap
30

## File Changes
| Action | File | Change | Reason |
| --- | --- | --- | --- |
| modify | internal/export/handler.go | allowlist check | R1 |

## Edge Cases
- EC-1 (applies to: AC-1) [api:POST /api/exports] Rejected write — a bucket not on the allowlist → 403; no exports row
- EC-2 (applies to: AC-2) [worker:export-runner] Duplicate delivery — the same message twice → one file
