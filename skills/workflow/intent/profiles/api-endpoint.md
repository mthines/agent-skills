---
surfaces: api
---

# API endpoint

Applies when a criterion has an `api` surface.
Each item below names what the region must establish; write it as a criterion on this endpoint, with its own target and a base clause.
Read the nearest existing endpoint of the same kind first (its router, validation, error shape, auth middleware, and tests), because three items name it.

## Items

- `lifecycle` — every operation a user needs on this resource exists: what can be created can also be read, listed, updated, and deleted or archived; each one left out is named with its reason — proof: test
- `contract` — the success response matches the documented or typed shape, field by field, for one real request — proof: test|api
- `validation` — a malformed body or parameter returns 400 with the repo's error shape and writes nothing — proof: test|api
- `idempotency` — a create or other side-effecting call sent twice, or twice concurrently, has one effect: one record, one charge, one message (an idempotency key, a unique constraint, or a conditional write) — proof: test
- `auth` — an unauthenticated request returns 401 and a caller without the permission returns 403, both writing nothing — proof: test|api
- `errors` — a failing dependency returns the repo's error shape with a 5xx status, never a stack trace or a raw upstream message — proof: test
- `pattern` — it uses the same router, validation library, error helper, and auth middleware as the nearest existing endpoint (name it), and its test sits beside that endpoint's tests — proof: test
- `performance` — a list or search endpoint is paginated or bounded, and its query does no per-row round trip (one query, or a fixed number, for any page size) — proof: test
- `telemetry` — the request produces the server span the repo's other endpoints produce, with the route and status attributes — proof: telemetry|test

## Write each item as a criterion

```text
✗ - AC-3 [api:POST /api/views] Follows existing patterns — proof: test `true`
✓ - AC-3 [api:POST /api/views]{apps/api/views/**} Validates with the same zod schema helper and returns the same { error: { code, message } } shape as POST /api/dashboards — proof: test `pnpm vitest run apps/api/views/create.test.ts`
✗ - AC-6 [api:GET /api/views] Is performant — proof: api
✓ - AC-6 [api:GET /api/views]{apps/api/views/**} Returns at most 50 rows with a next cursor, and listing 200 views runs 2 queries (base: no limit, one query per row) — proof: test `pnpm vitest run apps/api/views/list.test.ts`
```

Mark an item `n/a` only when the endpoint cannot have it, with the reason: `performance=n/a — returns one record by id`, `auth=n/a — public health check`, `lifecycle=n/a — audit records are immutable; create and read only`, `idempotency=n/a — read-only endpoint`.
A reason like "out of scope" or "later" is not one: write the criterion.

```text
Covers api-endpoint: lifecycle=AC-8; idempotency=AC-9; contract=AC-1; validation=AC-2; auth=AC-4; errors=AC-5; pattern=AC-3; performance=AC-6; telemetry=AC-7
```
