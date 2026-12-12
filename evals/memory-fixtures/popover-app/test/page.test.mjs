import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the page lists orders", () => assert.match(readFileSync("public/index.html", "utf8"), /id="orders"/));
