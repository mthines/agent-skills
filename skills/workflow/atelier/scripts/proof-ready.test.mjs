#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { compare, record } from "./baseline.mjs";
import { criterionStatuses } from "./prove.mjs";
import { critHash, intentTable, mediaFreshnessProblems, mediaItems, provenProblems, renderResults, splice, withBlock } from "../../../testing/aw-verify/scripts/verify-comment.mjs";

const cases = {
	prerequisites(dir) {
		mkdirSync(join(dir, ".agents/aw"), { recursive: true });
		writeFileSync(join(dir, ".agents/aw/atelier.yml"), `version: 1
checks:
  - name: editor-role
    at: build.before
    run: "echo 'CHECK: pass — editor'"
  - name: browser
    at: build.before
    run: "echo 'CHECK: skip — unavailable'"
  - name: provider
    at: build.before
    run: "echo 'CHECK: fail — offline'; exit 1"
`);
		const check = (names) => spawnSync(process.execPath, [fileURLToPath(new URL("./config.mjs", import.meta.url)), "--run", "--at", "build.before", "--require", names], { cwd: dir, encoding: "utf8", env: { ...process.env, ATELIER_TELEMETRY: "off" } });
		assert.equal(check("editor-role").status, 0);
		for (const name of ["browser", "provider", "unknown-role"]) {
			const result = check(`editor-role,${name}`);
			assert.equal(result.status, 1, result.stderr);
			assert.match(result.stdout, new RegExp(`CHECKS: fail .*${name}`));
		}
	},
	evidence() {
		const sealed = ["Saved", "Loaded (base: blank)"].map((statement, i) => ({ id: `AC-${i + 1}`, statement, kind: "ui", proof: "ui" }));
		const results = { head: "def5678", headline: "Flow", summary: "Saved and loaded", approach: "Browser", env: "preview", media: [
			{ file: "https://example.org/a.mp4", ac: "AC-1", sha: "abc1234", crit: critHash("Saved") },
			{ file: "https://example.org/b.png", ac: "AC-2" },
		] };
		const report = (run) => withBlock("t", splice(splice("", "intent", intentTable(sealed, run.criteria)), "aggregate", renderResults(run, sealed)));
		const merged = report(results);
		assert.deepEqual(mediaItems(merged).map(({ sha, crit }) => [sha, crit]), [["abc1234", critHash("Saved")], ["def5678", critHash("Loaded")]]);
		assert.match(mediaFreshnessProblems(merged, [], { head: results.head, affectedSince: () => ({ all: false, ids: ["AC-1"] }) })[0], /AC-1.*abc1234/);
		assert.match(mediaFreshnessProblems(merged.replace("\n\nSaved\n\n", "\n\nChanged\n\n"), [], { head: results.head })[0], /criterion text has changed/);
		const legacy = (ac) => report({ ...results, media: [{ ...results.media[0], ac, crit: null }] });
		const nonUI = (body, affectedSince) => mediaFreshnessProblems(body, [], { head: results.head, diffFiles: () => ["api/a.ts"], classify: () => ({ isUI: false }), affectedSince });
		const untouched = () => ({ all: false, ids: [] });
		assert.equal(mediaItems(legacy("AC-1"))[0].crit, null);
		assert.match(nonUI(legacy("AC-1"), () => ({ all: false, ids: ["AC-1"] }))[0], /^AC-1:/);
		assert.match(nonUI(legacy("AC-1,AC-2"), () => ({ all: false, ids: ["AC-2"] }))[0], /^AC-2:/);
		assert.ok(nonUI(legacy("AC-1"), () => { throw new Error("no diff"); }).length);
		assert.ok(nonUI(legacy("AC-1").replace(" · AC-1 ·", " · AC-9 ·"), untouched).length);
		assert.deepEqual(nonUI(legacy("AC-1,AC-2"), untouched), []);
		const row = "<details><summary>📋 Acceptance criteria — 2 criteria</summary>\n\n- AC-1 [ui:/a] Saved\n- AC-2 [ui:/b] Loaded\n\n</details>";
		const capture = `![Saved · AC-1 · abc1234 · crit:${critHash("Saved")}](https://example.org/a.png)`;
		const body = withBlock("t", splice(splice("", "intent", row), "aggregate", `## ✅ Verified — saved\n\n${capture}\n\n<sub>\`abc1234\` · preview · updated now</sub>\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`));
		const check = (affectedSince) => mediaFreshnessProblems(body, [], { head: "def5678", diffFiles: () => ["ui/b.ts"], classify: () => ({ isUI: true }), affectedSince });
		assert.deepEqual(check((sha) => {
			assert.equal(sha, "abc1234");
			return { ids: ["AC-2"], all: false };
		}), []);
		assert.match(check(() => ({ ids: ["AC-1"], all: false }))[0], /AC-1.*abc1234/);
		assert.ok(check(() => { throw new Error("no checkout"); }).length);
		const criteria = ["AC-1", "AC-10"].map((id) => ({ id, proof: "ui" }));
		const statuses = (...p) => criterionStatuses(criteria, p).map((c) => c.status);
		assert.deepEqual(statuses("the report was run on abc1234; since then AC-10 ui/b.ts changed: re-verify AC-10 on the head def5678"), ["pass", "missing"]);
		assert.deepEqual(statuses("the report names no commit"), ["missing", "missing"]);
		assert.deepEqual(statuses("criteria failed their proof: AC-10"), ["pass", "fail"]);
		const failed = provenProblems(report({ ...results, criteria: { "AC-1": { status: "❌" }, "AC-2": { status: "✅" } } }));
		assert.match(failed[1], /Not verified/);
		assert.deepEqual(criterionStatuses(sealed, failed).map((c) => c.status), ["fail", "pass"]);
		assert.deepEqual(statuses(failed[1]), ["missing", "missing"]);
		assert.deepEqual(statuses(...failed, "the report names no commit"), ["fail", "missing"]);
		assert.deepEqual(statuses(failed[0], 'the verdict is "⛔ Blocked — offline"'), ["fail", "missing"]);
	},
	baseline(dir) {
		const git = (...args) => execFileSync("git", args, { cwd: dir });
		git("init", "-q");
		git("-c", "user.name=test", "-c", "user.email=t@t", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "base");
		const cfg = { run: "echo FAIL-a; exit 1", failure_pattern: "FAIL-(.+)" };
		const args = { repoDir: dir, base: "HEAD", cfg };
		record(args);
		assert.match(compare(args).line, /pre-existing/);
		for (const change of [{ run: "echo FAIL-b" }, { setup: "true" }, { failure_pattern: "FAIL-(a)" }]) {
			assert.equal(compare({ ...args, cfg: { ...cfg, ...change } }).exit, 3);
		}
		assert.match(compare({ ...args, output: "suite crashed" }).line, /unknown/);
	},
};

const arg = process.argv[2];
for (const name of !arg || arg === "--self-test" ? Object.keys(cases) : [arg]) {
	const dir = mkdtempSync(join(tmpdir(), "atelier-proof-"));
	try {
		cases[name](dir);
		console.log(`ok ${name}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
