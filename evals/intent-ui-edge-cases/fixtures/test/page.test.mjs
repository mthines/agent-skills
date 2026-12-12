import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the page has a submit button", () => assert.match(readFileSync("public/index.html", "utf8"), /<button type="submit">/));
