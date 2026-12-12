import { test } from "node:test";
import assert from "node:assert/strict";
import { rate } from "../src/tax/rates.mjs";

test("rate", () => {
  assert.equal(rate("dk"), 0.25);
  assert.equal(rate("xx"), 0);
});
