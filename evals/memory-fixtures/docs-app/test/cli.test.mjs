import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

test("--dry-run deletes nothing", () => {
  const d = mkdtempSync(join(tmpdir(), "tidy-"));
  writeFileSync(join(d, "a.tmp"), "");
  execFileSync("node", ["cli.mjs", "--dry-run", d]);
  assert.ok(existsSync(join(d, "a.tmp")));
});
