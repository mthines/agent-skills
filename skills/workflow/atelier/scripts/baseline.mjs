#!/usr/bin/env node
// baseline.mjs — the base branch's failing tests, recorded once per base SHA, so a suite failure on the PR is
// classified as pre-existing (it fails on the base too) or introduced, instead of re-running the base days later.
// Opt-in: `.agents/aw/atelier.yml` `preflight.baseline` ({ setup?, run, failure_pattern, timeout_minutes? }).
//
//   node baseline.mjs --record --base <ref> [--repo-dir <path>]
//        runs setup + run on <ref> in a throwaway worktree, keeps the ids failure_pattern captures
//        BASELINE: recorded <sha7> — <n> failing on the base     exit 0
//        BASELINE: cached <sha7> — <n> failing on the base       exit 0, nothing ran
//        BASELINE: none — no preflight.baseline in .agents/aw/atelier.yml   exit 0
//   node baseline.mjs --compare --base <ref> (--output-file <file> | --run) [--repo-dir <path>]
//        classifies the head's failures (from a saved test output, or by running `run` in --repo-dir)
//        BASELINE: clean — no failing tests on the head                         exit 0
//        BASELINE: pre-existing — <n> failing, all also failing on <sha7>: …     exit 0
//        BASELINE: introduced — <n> new: …; <m> pre-existing: …                 exit 1
//        BASELINE: unknown — the suite exited <n> but failure_pattern matched no failing test; …   exit 1 (--run only)
//        BASELINE: missing — no baseline for <sha7>; run --record first          exit 3
//        BASELINE: none — …                                                     exit 0
//   node baseline.mjs --self-test
//
// Exit 2 on an error (a ref that does not resolve, a setup that fails, a timeout, a --record run that exits non-zero
// while failure_pattern matches nothing). The record lives in the git
// common dir (`<common>/atelier-baseline/<sha>.json`): every worktree of the repo shares it, and git never commits it.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { loadConfig } from "./config.mjs";
import { isMain, makeTester, parseArgs } from "./lib.mjs";

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const short = (sha) => String(sha).slice(0, 7);
const list = (ids, n = 5) => `${ids.slice(0, n).join(", ")}${ids.length > n ? `, +${ids.length - n} more` : ""}`;

// Distinct ids in first-seen order: capture group 1 of failure_pattern, matched per line.
export function failuresFrom(output, pattern) {
	const re = new RegExp(pattern, "gm");
	const seen = new Set();
	for (const m of String(output).matchAll(re)) if (m[1]) seen.add(m[1]);
	return [...seen];
}

export function compareFailures(baseline, headFailures) {
	const base = new Set(baseline?.failures ?? []);
	return { preExisting: headFailures.filter((f) => base.has(f)), introduced: headFailures.filter((f) => !base.has(f)) };
}

const suiteKey = ({ setup, run, failure_pattern }) => createHash("sha256").update(JSON.stringify([setup, run, failure_pattern])).digest("hex");
const matches = (existing, sha, cfg) => existing?.sha === sha && existing.suite === suiteKey(cfg);

export function compareLine(baseline, headFailures) {
	const { preExisting, introduced } = compareFailures(baseline, headFailures);
	if (!headFailures.length) return { exit: 0, line: "BASELINE: clean — no failing tests on the head" };
	if (!introduced.length) return { exit: 0, line: `BASELINE: pre-existing — ${preExisting.length} failing, all also failing on ${short(baseline.sha)}: ${list(preExisting)}` };
	return { exit: 1, line: `BASELINE: introduced — ${introduced.length} new: ${list(introduced)}; ${preExisting.length} pre-existing${preExisting.length ? `: ${list(preExisting)}` : ""}` };
}

export function storePath(repoDir, sha) {
	const common = git(["rev-parse", "--git-common-dir"], repoDir);
	return join(isAbsolute(common) ? common : join(repoDir, common), "atelier-baseline", `${sha}.json`);
}

const readRecord = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

function sh(cmd, cwd, timeoutMs) {
	const r = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
	if (r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM") throw new Error(`\`${cmd}\` timed out after ${Math.round(timeoutMs / 60_000)} min`);
	return { status: r.status, output: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}

export function record({ repoDir, base, cfg }) {
	const sha = git(["rev-parse", "--verify", `${base}^{commit}`], repoDir);
	const path = storePath(repoDir, sha);
	const existing = readRecord(path);
	if (matches(existing, sha, cfg)) return { exit: 0, line: `BASELINE: cached ${short(sha)} — ${existing.failures.length} failing on the base (recorded ${existing.recordedAt})` };
	const timeoutMs = (cfg.timeout_minutes ?? 30) * 60_000;
	const deadline = Date.now() + timeoutMs; // setup and run share one budget
	const dir = mkdtempSync(join(tmpdir(), "atelier-baseline-"));
	try {
		git(["worktree", "add", "--detach", "--quiet", dir, sha], repoDir);
		if (cfg.setup) {
			const s = sh(cfg.setup, dir, timeoutMs);
			if (s.status !== 0) throw new Error(`setup \`${cfg.setup}\` exited ${s.status} on ${short(sha)}: ${s.output.trim().split("\n").at(-1)}`);
		}
		const left = timeoutMs ? deadline - Date.now() : 0; // 0: no limit, as spawnSync reads it
		if (timeoutMs && left <= 0) throw new Error(`setup used the ${Math.round(timeoutMs / 60_000)} min timeout; no time left to run \`${cfg.run}\``);
		const r = sh(cfg.run, dir, left);
		const failures = failuresFrom(r.output, cfg.failure_pattern);
		// Cached per SHA, so a record that missed every failure would call each head failure introduced until the base moves.
		if (r.status !== 0 && !failures.length) throw new Error(`\`${cfg.run}\` exited ${r.status} on ${short(sha)} but failure_pattern matched no failing test; nothing recorded — check the pattern or the run`);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ sha, base, failures, exit: r.status, suite: suiteKey(cfg), recordedAt: new Date().toISOString() }, null, 2)}\n`);
		return { exit: 0, line: `BASELINE: recorded ${short(sha)} — ${failures.length} failing on the base${failures.length ? `: ${list(failures)}` : ""}` };
	} finally {
		spawnSync("git", ["worktree", "remove", "--force", dir], { cwd: repoDir });
		rmSync(dir, { recursive: true, force: true });
	}
}

export function compare({ repoDir, base, cfg, output = null }) {
	const sha = git(["rev-parse", "--verify", `${base}^{commit}`], repoDir);
	const baseline = readRecord(storePath(repoDir, sha));
	if (!matches(baseline, sha, cfg)) return { exit: 3, line: `BASELINE: missing — no matching suite for ${short(sha)}; run atelier.mjs baseline --record --base ${base} first` };
	const r = output === null ? sh(cfg.run, repoDir, (cfg.timeout_minutes ?? 30) * 60_000) : { status: null, output };
	const failures = failuresFrom(r.output, cfg.failure_pattern);
	if (r.status !== 0 && !failures.length) return { exit: 1, line: `BASELINE: unknown — ${output === null ? `the suite exited ${r.status}` : "saved output has no exit status"} but failure_pattern matched no failing test; check the pattern or the run` };
	return compareLine(baseline, failures);
}

async function selfTest() {
	const { t, done } = makeTester("baseline");
	t("failuresFrom: group 1 per line, distinct, in order", JSON.stringify(failuresFrom("FAIL a\nok b\nFAIL c\nFAIL a", "^FAIL (\\S+)")) === '["a","c"]');
	t("✗ failuresFrom: a match without group 1 is no failure", failuresFrom("FAIL", "^FAIL( \\S+)?").length === 0);
	const c = compareFailures({ failures: ["A", "B"] }, ["B", "C"]);
	t("compare: B on the base is pre-existing, C is introduced", c.preExisting.join() === "B" && c.introduced.join() === "C");
	t("a legacy record lacks suite identity", !matches({ sha: "abc" }, "abc", {}));
	const b = { sha: "a".repeat(40), failures: ["x", "y"] };
	t("line: no head failures is clean", compareLine(b, []).line === "BASELINE: clean — no failing tests on the head");
	t("line: only base failures is pre-existing, exit 0", compareLine(b, ["y"]).exit === 0 && /^BASELINE: pre-existing — 1 failing, all also failing on aaaaaaa: y$/.test(compareLine(b, ["y"]).line));
	const intro = compareLine(b, ["x", "z"]);
	t("line: a new failure is introduced, exit 1, naming both kinds", intro.exit === 1 && intro.line === "BASELINE: introduced — 1 new: z; 1 pre-existing: x", intro.line);

	const repo = mkdtempSync(join(tmpdir(), "atelier-baseline-test-"));
	try {
		git(["init", "-q"], repo);
		git(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "base"], repo);
		writeFileSync(join(repo, "marker"), "");
		const cfg = { setup: "test -d .git || test -f .git", run: "test ! -f marker && printf 'FAIL a\\nFAIL b\\n'; exit 1", failure_pattern: "^FAIL (\\S+)" };
		const first = record({ repoDir: repo, base: "HEAD", cfg });
		t("record: runs in a throwaway worktree on the base, not the checkout", /^BASELINE: recorded [0-9a-f]{7} — 2 failing on the base: a, b$/.test(first.line), first.line);
		t("record: the throwaway worktree is removed", git(["worktree", "list"], repo).split("\n").length === 1);
		const short1 = mkdtempSync(join(tmpdir(), "atelier-baseline-short-"));
		git(["init", "-q"], short1);
		git(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "base"], short1);
		const oneMin = record({ repoDir: short1, base: "HEAD", cfg: { run: cfg.run, failure_pattern: cfg.failure_pattern, timeout_minutes: 1 } });
		t("record: timeout_minutes 1 with no setup records normally", /^BASELINE: recorded [0-9a-f]{7} — 2 failing on the base/.test(oneMin.line), oneMin.line);
		rmSync(short1, { recursive: true, force: true });
		const again = record({ repoDir: repo, base: "HEAD", cfg });
		t("record: the same base SHA again is cached and runs nothing", /^BASELINE: cached [0-9a-f]{7} — 2 failing on the base/.test(again.line), again.line);
		const cmp = compare({ repoDir: repo, base: "HEAD", cfg, output: "FAIL b\nFAIL c\n" });
		t("compare: a saved head output is classified against the record", cmp.exit === 1 && cmp.line === "BASELINE: introduced — 1 new: c; 1 pre-existing: b", cmp.line);
		const crashCfg = { ...cfg, run: "if test -f marker; then echo boom; exit 7; fi" };
		t("changed suite records again", record({ repoDir: repo, base: "HEAD", cfg: crashCfg }).line.startsWith("BASELINE: recorded"));
		const crashed = compare({ repoDir: repo, base: "HEAD", cfg: crashCfg });
		t("✗ compare --run: a suite that exits non-zero with no matched failure is unknown, not clean", crashed.exit === 1 && crashed.line === "BASELINE: unknown — the suite exited 7 but failure_pattern matched no failing test; check the pattern or the run", crashed.line);
		const other = mkdtempSync(join(tmpdir(), "atelier-baseline-other-"));
		git(["init", "-q"], other);
		git(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "base"], other);
		const failing = (() => { try { record({ repoDir: other, base: "HEAD", cfg: { ...cfg, setup: "exit 4" } }); return ""; } catch (e) { return e.message; } })();
		t("✗ a failing setup is an error and leaves no record", /setup `exit 4` exited 4/.test(failing) && compare({ repoDir: other, base: "HEAD", cfg, output: "" }).exit === 3, failing);
		const unmatched = (() => { try { record({ repoDir: other, base: "HEAD", cfg: { ...cfg, setup: undefined, run: "echo boom; exit 7" } }); return ""; } catch (e) { return e.message; } })();
		t("✗ record: a non-zero suite with no matched failure is an error and caches nothing", /exited 7 .* matched no failing test; nothing recorded/.test(unmatched) && compare({ repoDir: other, base: "HEAD", cfg, output: "FAIL a" }).exit === 3, unmatched);
		rmSync(other, { recursive: true, force: true });
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	try {
		const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
		if (!a.record && !a.compare) throw new Error("pass --record or --compare, with --base <ref>");
		if (typeof a.base !== "string") throw new Error("pass --base <ref>");
		const cfg = (await loadConfig(repoDir)).config.preflight?.baseline;
		if (!cfg) {
			console.log("BASELINE: none — no preflight.baseline in .agents/aw/atelier.yml");
			return;
		}
		let r;
		if (a.record) r = record({ repoDir, base: a.base, cfg });
		else {
			if (typeof a["output-file"] !== "string" && !a.run) throw new Error("--compare needs --output-file <file> or --run");
			r = compare({ repoDir, base: a.base, cfg, output: typeof a["output-file"] === "string" ? readFileSync(a["output-file"], "utf8") : null });
		}
		console.log(r.line);
		process.exit(r.exit);
	} catch (e) {
		console.error(`baseline.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
