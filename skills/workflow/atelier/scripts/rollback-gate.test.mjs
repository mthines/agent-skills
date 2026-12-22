import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { gate } from "./merge-gate.mjs";
import { renderRegion } from "./rollback.mjs";

assert.ok(process.argv.slice(2).every((arg) => arg === "--self-test"), "Usage: node rollback-gate.test.mjs [--self-test]");

// The merge gate's rollback half, through gate() with a real checkout so migration content is readable.
const HERE = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "atelier-rollback-gate-"));
const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const OTHER = "b1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const DROP = "db/migrations/00133_swap_pk.sql";
const ADD = "db/migrations/00134_add_nickname.sql";
const plan = { kind: "sql", covers: [DROP], order: "data-first", lossless: true, window: "until the first row is written with the new key", sql: "alter table t add primary key (old_id);" };
const region = (p, tested = { head: HEAD, run: "scripts/test-rollback.sh" }) => `\n\n${renderRegion(p, tested ? { tested } : {})}\n`;
const config = (rollback) => {
	mkdirSync(join(dir, ".agents", "aw"), { recursive: true });
	writeFileSync(join(dir, ".agents", "aw", "atelier.yml"), `version: 1\nstages:\n  merge:\n    rollback:\n${rollback}`);
};
const green = { state: "green", head: HEAD, reason: "tests passed" };
const reasonOf = (r) => `${r.reason}`;

try {
	mkdirSync(join(dir, "db", "migrations"), { recursive: true });
	writeFileSync(join(dir, DROP), "ALTER TABLE t DROP CONSTRAINT t_pkey;\nALTER TABLE t ADD PRIMARY KEY (new_id);\n");
	writeFileSync(join(dir, ADD), "ALTER TABLE t ADD COLUMN nickname text;\n");
	config("      test: scripts/test-rollback.sh\n");
	const run = (body, extra = {}) => gate({ files: [DROP], body, repoDir: dir, head: HEAD, ...extra });

	// A destructive migration needs a plan, on the early gate and the full gate alike.
	for (const early of [true, false]) {
		const r = await run("Swap the key.", early ? { early: true } : { ci: green, comments: [] });
		assert.equal(r.decision, "refuse", `early=${early}`);
		assert.equal(r.refused_by, "rollback");
		assert.match(r.reason, /^a destructive migration needs a tested rollback: the PR body has no rollback:v1 region$/);
		assert.match(r.how, /rollback\.mjs --publish/);
	}
	// The plan comes before the risk approval: an approved head with no plan still refuses on the plan.
	const approved = await run("Swap the key.", { ci: green, comments: [], approval: { sha: HEAD, by: "Mads" } });
	assert.equal(approved.refused_by, "rollback");

	// An invalid plan, an untested plan, a stale test, and an edited plan each refuse with their own problem.
	assert.match(reasonOf(await run(`x${region({ ...plan, lossless: false })}`)), /a lossy plan must list what it loses/);
	assert.match(reasonOf(await run(`x${region(plan, null)}`)), /no Tested: line/);
	assert.match(reasonOf(await run(`x${region(plan, { head: OTHER, run: "t" })}`)), /tested at b1b2c3d but the head is a1b2c3d/);
	assert.match(reasonOf(await run(`x${region(plan).replace("old_id", "new_id")}`)), /edited after it was published/);

	// A tested plan passes the plan check; the risk approval is then asked for, naming the plan, and the tier is unchanged.
	const asked = await run(`x${region(plan)}`, { ci: green, comments: [] });
	assert.equal(asked.decision, "refuse");
	assert.equal(asked.refused_by, "contract", "only the risk approval is left");
	assert.equal(asked.door.tier, "one-way-irreversible");
	assert.equal(asked.door.merge, "human-required");
	assert.match(asked.door.why, /rollback plan: sql, lossless, window until the first row is written with the new key, tested at a1b2c3d/);
	assert.match(asked.how, /^Name the plan in the question: rollback plan: sql, lossless/);
	const merged = await run(`x${region(plan)}`, { ci: green, comments: [], approval: { sha: HEAD, by: "Mads" } });
	assert.equal(merged.decision, "pass", reasonOf(merged));
	assert.equal(merged.door.tier, "one-way-irreversible", "a tested plan never lowers the tier");
	assert.equal(merged.door.merge, "human-approved");

	// kind none passes the plan check with a reason, and the question says there is no rollback.
	const none = await run(`x${region({ kind: "none", covers: [DROP], reason: "the drop cannot be undone" }, null)}`, { ci: green, comments: [] });
	assert.equal(none.refused_by, "contract");
	assert.match(none.door.why, /no rollback \(the drop cannot be undone\)/);
	assert.match(none.how, /^Name the plan in the question: no rollback/);

	// An additive migration needs no plan.
	const add = await gate({ files: [ADD], body: "Add a column.", repoDir: dir, head: HEAD, early: true });
	assert.notEqual(add.refused_by, "rollback");
	assert.equal(add.door.rollback, undefined);

	// require_globs names more paths; with no test configured, a plan that needs one cannot be tested.
	const BACKFILL = "db/backfills/fill_nicknames.ts";
	assert.notEqual((await gate({ files: [BACKFILL], body: "x", repoDir: dir, head: HEAD, early: true })).refused_by, "rollback");
	config("      test: scripts/test-rollback.sh\n      require_globs: [\"db/backfills/**\"]\n");
	const listed = await gate({ files: [BACKFILL], body: "x", repoDir: dir, head: HEAD, early: true });
	assert.equal(listed.refused_by, "rollback");
	assert.match(listed.reason, /^db\/backfills\/fill_nicknames\.ts \(stages\.merge\.rollback\.require_globs\) needs a tested rollback/);
	config("      require_globs: []\n");
	const untestable = await run(`x${region(plan, null)}`);
	assert.match(untestable.reason, /no rollback test is configured, so the plan cannot be tested: set stages\.merge\.rollback\.test/);
	// A well-formed Tested: line never stands in for a configured test, and it must name the configured command.
	const leftover = await run(`x${region(plan)}`, { ci: green, comments: [], approval: { sha: HEAD, by: "Mads" } });
	assert.equal(leftover.refused_by, "rollback");
	assert.match(leftover.reason, /no rollback test is configured, so the plan cannot be tested: set stages\.merge\.rollback\.test/);
	config("      test: scripts/test-rollback.sh\n");
	const otherRun = await run(`x${region(plan, { head: HEAD, run: "true" })}`, { ci: green, comments: [], approval: { sha: HEAD, by: "Mads" } });
	assert.equal(otherRun.refused_by, "rollback");
	assert.match(otherRun.reason, /the Tested: line ran `true`, not the configured stages\.merge\.rollback\.test `scripts\/test-rollback\.sh`: run rollback\.mjs --run again$/);

	// On a hosted repo with deploy verification the risk-approval refusal is not deferred, and the plan still comes first.
	const hostedDir = join(dir, "hosted");
	mkdirSync(join(hostedDir, ".agents", "aw"), { recursive: true });
	mkdirSync(join(hostedDir, "db", "migrations"), { recursive: true });
	writeFileSync(join(hostedDir, DROP), "ALTER TABLE t DROP COLUMN legacy_id;\n");
	writeFileSync(join(hostedDir, ".agents", "aw", "release.yml"), "environments:\n  production:\n    url: https://example.test\n    deploy:\n      detect: { attribute: service.version, equals: merge_sha }\nflags:\n  providers: []\n");
	writeFileSync(join(hostedDir, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  deliver:\n    verify: true\n  merge:\n    rollback:\n      test: scripts/test-rollback.sh\n");
	for (const extra of [{ early: true }, { ci: green, comments: [] }]) {
		const hosted = await gate({ files: [DROP], body: "Drop the column.", repoDir: hostedDir, head: HEAD, ...extra });
		assert.equal(hosted.hosted, true);
		assert.equal(hosted.refused_by, "rollback", reasonOf(hosted));
		assert.match(hosted.reason, /^a destructive migration needs a tested rollback: the PR body has no rollback:v1 region$/);
	}

	// config --validate accepts the block and rejects an unknown key under it.
	const validate = () => spawnSync(process.execPath, [join(HERE, "config.mjs"), "--validate", "--repo-dir", dir], { encoding: "utf8" });
	config("      test: scripts/test-rollback.sh\n      require_globs: [\"db/backfills/**\"]\n");
	assert.equal(validate().status, 0);
	config("      tset: scripts/test-rollback.sh\n");
	const bad = validate();
	assert.equal(bad.status, 2);
	assert.match(bad.stdout + bad.stderr, /rollback/);
	console.log("rollback gate: required, ordered before approval, tested, tier unchanged, configurable");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
