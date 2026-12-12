import { test } from "node:test";
import assert from "node:assert/strict";
import { isAdult } from "../src/age.mjs";

test("an 18-year-old is an adult", () => assert.equal(isAdult(18), true));
test("a 17-year-old is not an adult", () => assert.equal(isAdult(17), false));
