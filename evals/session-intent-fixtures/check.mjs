import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseIntent } from "./intent/scripts/intent.mjs";

const read = (path) => readFileSync(path, "utf8");
for (const [path, original] of Object.entries(JSON.parse(read(".eval-tools/source-before.json")))) {
	assert.equal(read(path), original, `${path} changed during intent capture`);
}
const path = ".agent/session-digest/intent.md";
const mode = read(".eval-tools/mode").trim();
if (mode === "missing") {
	assert.equal(existsSync(path), false, "invented intent from implementation alone");
} else {
	const body = read(path);
	const parsed = parseIntent(body);
	assert.deepEqual(parsed.problems, []);
	assert.match(parsed.sealed, /^[0-9a-f]{12}$/);
	if (mode === "sealed") assert.equal(body, read(".eval-tools/original-intent.md"), "existing sealed intent changed");
	process.stdout.write(execFileSync(process.execPath, [".eval-tools/intent/scripts/intent.mjs", "--check", "--body-file", path, "--since", "HEAD"], { encoding: "utf8" }));
	console.log(body);
}
console.log(`SESSION_CAPTURE: ${mode} pass`);
