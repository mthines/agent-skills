---
applies-to: "**/*.test.*, **/*.spec.*, **/__tests__/**, **/test/**, **/tests/**, **/*_test.go, **/test_*.py"
---

# Tests

Applies when the change adds or edits a test file.
Each item below names what the region must establish; write it as a criterion on this change, with its own test file and a base clause.
The `tdd` review lens judges the same ground from the reviewer's side, so a failing item here is also a lens finding.

## Items

- `provenance` — each new or changed test imports the production module it claims to test and re-declares none of its exports, and stubbing that module's function body with an inert value makes the test fail — proof: test
- `red-first` — for a bug fix or new behaviour, the new test fails on the base commit and passes on head (the base clause names the failure) — proof: test
- `branches` — each new `if`, `catch`, or early return in the changed production code is taken by a test that asserts its outcome — proof: test
- `public-api` — assertions go through the exported API or rendered output; no private method, internal field, component state, or whole-object snapshot where two fields matter — proof: human|test

## Run the mutation check for `provenance`

1. Pick the production file the test covers (`SUT`) and record its state. Never `git stash`: it would stash the test under inspection too.

   ```bash
   if git diff --quiet -- "$SUT" && git diff --cached --quiet -- "$SUT"; then CLEAN=1; else CLEAN=0; BACKUP="$(mktemp)"; cp "$SUT" "$BACKUP"; fi
   ```

2. Replace one function body with an inert stub of the right type (`return null as unknown as T;`, `return None`, the zero value), run only that test file, and expect an assertion failure.
3. Restore, even when the run crashed: `if [ "$CLEAN" = 1 ]; then git restore -- "$SUT"; else mv "$BACKUP" "$SUT"; fi`.
4. A test that still passes after the stub is `by-construction`: move the copied logic into an exported production function, make both the caller and the test import it, and re-run.

```text
✗ - AC-4 [lib:cart] Tests are meaningful — proof: test `true`
✓ - AC-4 [lib:cart]{src/cart.test.ts} src/cart.test.ts imports applyDiscount from src/cart.ts and fails when its body returns the total unchanged (base: the test re-declares applyDiscount) — proof: test `pnpm vitest run src/cart.test.ts`
✗ test("SAVE10", () => expect(applyDiscount(100, "SAVE10")).toBe(100 * (1 - RATE)))   # re-derives the expected value
✓ test("SAVE10 takes 10% off", () => expect(applyDiscount(100, "SAVE10")).toBe(90))
```

Mark an item `n/a` only when this change cannot have it: `red-first=n/a — characterization tests for existing behaviour`, `branches=n/a — test-only refactor`.

```text
Covers tests: provenance=AC-4; red-first=AC-5; branches=AC-6; public-api=AC-4
```
