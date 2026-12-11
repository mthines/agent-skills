import { test } from "node:test";
import assert from "node:assert/strict";
import { listNotes } from "../src/api/routes/notes.mjs";
import { tools } from "../src/agent/tools/index.mjs";

test("GET /notes lists notes", () => assert.equal(listNotes().status, 200));
test("the agent can list notes", () => assert.equal(tools.list_notes.run().status, 200));
