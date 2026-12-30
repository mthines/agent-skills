#!/usr/bin/env node
// rollback.mjs — a change's rollback plan, kept in the PR body (rules/rollback.md).
// The plan lives in one `<!-- rollback:v1 -->` region next to the deployment contract, so reviewers read it with the
// migration, it outlives the merge, and the git tree never holds it. This script is the only writer of the region's
// `Plan:` and `Tested:` lines; the merge gate reads them through inspect().
//
//   node rollback.mjs --check   (--pr <url> | --body-file <f>) [--head <sha>]
//        ROLLBACK: ok — <kind>, tested at <sha7>                  exit 0
//        ROLLBACK: missing | problem — <first problem>             exit 1
//   node rollback.mjs --publish (--pr <url> | --body-file <f>) --draft <file>
//        PUBLISHED: rollback plan (<kind>, plan:<hash12>)          the region is spliced in; `Tested:` is cleared
//   node rollback.mjs --extract (--pr <url> | --body-file <f>) --out <path>
//        EXTRACTED: <path>                                         the plan's SQL (kind sql) or command (kind command)
//   node rollback.mjs --run     [--pr <url> | --body-file <f> | --draft <file>] --head <sha> [--repo-dir <path>]
//        ROLLBACK: test passed | failed (exit <n>)                 runs stages.merge.rollback.test with ROLLBACK_PLAN,
//                                                                  ROLLBACK_PR, ROLLBACK_HEAD set; a pass on a PR or body
//                                                                  writes `Tested: <head> plan:<hash12> — run: <cmd> exit 0`
//                                                                  refused (exit 2) when a git repo-dir is not at --head
// The draft is `.agent/<branch>/rollback.md`: the plan as JSON, bare or in one ```json fence. --run with no source reads it.
// Exit 2 on a usage or IO error. Stdlib only.

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rollbackPolicy } from "./config.mjs";
import { isMain, parseArgs } from "./lib.mjs";

export const OPEN = "<!-- rollback:v1 -->";
export const CLOSE = "<!-- /rollback:v1 -->";
const KINDS = ["sql", "command", "none"];
const ORDERS = ["data-first", "code-first"];
const APPLIES = ["manual", "forward-migration"];
const TESTED = /^Tested:\s+([0-9a-f]{7,40})\s+plan:([0-9a-f]{12})\s+—\s+run:\s+(.+?)\s+exit 0\s*$/;
const sameSha = (a, b) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
const EDITED = "the plan was edited after it was published: run rollback.mjs --publish again";
const NO_REGION = "the PR body has no rollback:v1 region";
const NOTHING_TO_EXTRACT = "a kind none plan has nothing to extract";

// Sorted-key JSON, so the same plan always hashes the same however its keys were ordered.
function canonical(v) {
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
	return JSON.stringify(v);
}
export const planHash = (plan) => createHash("sha256").update(canonical(plan)).digest("hex");

const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";

// Every problem with a plan's content; [] when it can be published.
export function planProblems(plan) {
	if (!plan || typeof plan !== "object" || Array.isArray(plan)) return ["the plan is not a JSON object"];
	const problems = [];
	if (!KINDS.includes(plan.kind)) problems.push(`kind must be one of ${KINDS.join(", ")}`);
	if (!Array.isArray(plan.covers) || !plan.covers.length || !plan.covers.every(nonEmpty)) problems.push("covers must list the migration paths the plan undoes");
	if (plan.kind === "none") {
		if (!nonEmpty(plan.reason)) problems.push("kind none needs a reason");
		return problems;
	}
	if (plan.kind === "sql" && !nonEmpty(plan.sql)) problems.push("kind sql needs the plan's sql");
	if (plan.kind === "command" && !nonEmpty(plan.run)) problems.push("kind command needs the command in run");
	if (!ORDERS.includes(plan.order)) problems.push(`order must be one of ${ORDERS.join(", ")}`);
	if (typeof plan.lossless !== "boolean") problems.push("lossless must be true or false");
	else if (!plan.lossless && !(Array.isArray(plan.loses) && plan.loses.length && plan.loses.every(nonEmpty))) problems.push("a lossy plan must list what it loses in loses");
	if (!nonEmpty(plan.window)) problems.push("window must say how long the plan stays valid");
	if (plan.apply !== undefined && !APPLIES.includes(plan.apply)) problems.push(`apply must be one of ${APPLIES.join(", ")}`);
	if (plan.apply === "forward-migration" && plan.kind !== "sql") problems.push("apply forward-migration needs kind sql");
	return problems;
}

// The region's line span in `body`, ignoring markers inside code fences or not alone on their line.
function locate(body) {
	const lines = String(body ?? "").split("\n");
	let fence = null;
	const opens = [];
	const closes = [];
	lines.forEach((line, i) => {
		const f = line.match(/^\s*(```+|~~~+)/);
		if (f) {
			if (!fence) fence = f[1][0];
			else if (f[1][0] === fence) fence = null;
			return;
		}
		if (fence) return;
		if (line.trim() === OPEN) opens.push(i);
		else if (line.trim() === CLOSE) closes.push(i);
	});
	return { lines, opens, closes };
}

// Reads the region out of a body: { present, plan, planLine, tested, problems }.
export function parseRegion(body) {
	const { lines, opens, closes } = locate(body);
	if (!opens.length && !closes.length) return { present: false, plan: null, planLine: null, tested: null, problems: [] };
	if (opens.length !== 1 || closes.length !== 1 || closes[0] < opens[0]) return { present: true, plan: null, planLine: null, tested: null, problems: ["the body must hold exactly one rollback:v1 region, each marker on its own line"] };
	const inner = lines.slice(opens[0] + 1, closes[0]);
	const text = inner.join("\n");
	const fences = [...text.matchAll(/```json\s*\n([\s\S]*?)\n```/g)];
	const out = { present: true, plan: null, planLine: null, tested: null, problems: [] };
	if (fences.length !== 1) out.problems.push("the region must hold exactly one ```json fence with the plan");
	else {
		try {
			out.plan = JSON.parse(fences[0][1]);
		} catch (e) {
			out.problems.push(`the plan is not valid JSON (${e.message.split("\n")[0]})`);
		}
	}
	out.planLine = (inner.find((l) => /^Plan:\s/.test(l)) ?? "").replace(/^Plan:\s*/, "").trim() || null;
	const testedLine = inner.find((l) => /^Tested:/.test(l));
	if (testedLine) {
		const m = testedLine.match(TESTED);
		if (m) out.tested = { head: m[1], plan: m[2], run: m[3] };
		else out.problems.push("the Tested: line does not read `Tested: <head> plan:<hash12> — run: <command> exit 0`");
	}
	if (out.plan) out.problems.push(...planProblems(out.plan));
	return out;
}

// What the gate asks of a body at `head`: the first problem, or null. A `kind: none` plan needs no test.
export function inspect(body, { head = null } = {}) {
	const r = parseRegion(body);
	if (!r.present) return { ...r, hash: null, problem: NO_REGION, problems: [NO_REGION] };
	const hash = r.plan ? planHash(r.plan) : null;
	const problems = [...r.problems];
	if (!problems.length) {
		if (r.planLine !== hash) problems.push(EDITED);
		else if (r.plan.kind !== "none") {
			if (!r.tested) problems.push("the plan has no Tested: line: run rollback.mjs --run on the current head");
			else if (r.tested.plan !== hash.slice(0, 12)) problems.push("the Tested: line is for an older plan: run rollback.mjs --run again");
			else if (head && !sameSha(r.tested.head, head)) problems.push(`the plan was tested at ${r.tested.head.slice(0, 7)} but the head is ${head.slice(0, 7)}: run rollback.mjs --run again`);
		}
	}
	return { ...r, hash, problem: problems[0] ?? null, problems };
}

export function renderRegion(plan, { tested = null } = {}) {
	const hash = planHash(plan);
	const what = plan.kind === "none" ? "no rollback" : `${plan.kind}, ${plan.lossless ? "lossless" : "lossy"}`;
	return [
		OPEN,
		`<details><summary>↩️ Rollback plan: ${plan.covers.join(", ")} (${what})</summary>`,
		"",
		"```json",
		JSON.stringify(plan, null, 2),
		"```",
		"",
		`Plan: ${hash}`,
		...(tested ? [`Tested: ${tested.head} plan:${hash.slice(0, 12)} — run: ${tested.run} exit 0`] : []),
		"</details>",
		CLOSE,
	].join("\n");
}

// Replaces the region, or appends one; a body with a malformed region is refused.
export function splice(body, region) {
	const { lines, opens, closes } = locate(body);
	if (!opens.length && !closes.length) return `${String(body ?? "").replace(/\s+$/, "")}\n\n${region}\n`;
	if (opens.length !== 1 || closes.length !== 1 || closes[0] < opens[0]) throw new Error("the body holds a malformed rollback:v1 region; fix its markers first");
	return [...lines.slice(0, opens[0]), region, ...lines.slice(closes[0] + 1)].join("\n");
}

export function publish(body, plan) {
	const problems = planProblems(plan);
	if (problems.length) throw new Error(`the plan is not publishable: ${problems[0]}`);
	return splice(body, renderRegion(plan));
}

// Writes `Tested:` for the plan already in the body.
export function stamp(body, { head, run }) {
	const r = parseRegion(body);
	if (!r.plan || r.problems.length) throw new Error(`cannot stamp: ${r.problems[0] ?? "no plan"}`);
	return splice(body, renderRegion(r.plan, { tested: { head, run } }));
}

export function readDraft(text) {
	const fenced = String(text).match(/```json\s*\n([\s\S]*?)\n```/);
	try {
		return JSON.parse(fenced ? fenced[1] : text);
	} catch (e) {
		throw new Error(`the draft is not valid JSON (${e.message.split("\n")[0]})`);
	}
}

// Writes the plan where the test command reads it and returns the path; the caller removes the directory.
export function extractPlan(plan, dir) {
	if (plan.kind === "none") throw new Error(NOTHING_TO_EXTRACT);
	const path = join(dir, plan.kind === "sql" ? "plan.sql" : "plan.sh");
	writeFileSync(path, `${plan.kind === "sql" ? plan.sql : plan.run}\n`, "utf8");
	return path;
}

// Runs the repo's test command against the plan; { code, run }. Exit 0 is a pass, anything else a fail.
export async function runTest(plan, { repoDir, pr = "", head }) {
	const { test } = await rollbackPolicy(repoDir);
	if (!test) throw new Error("no rollback test is configured: set stages.merge.rollback.test in .agents/aw/atelier.yml");
	const dir = mkdtempSync(join(tmpdir(), "atelier-rollback-"));
	try {
		const file = extractPlan(plan, dir);
		const r = spawnSync(test, { cwd: repoDir, shell: true, stdio: ["ignore", process.stderr, process.stderr], env: { ...process.env, ROLLBACK_PLAN: file, ROLLBACK_PR: pr, ROLLBACK_HEAD: head } });
		return { code: r.status === 0 ? 0 : r.status === null ? 2 : 1, run: test };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function branchDraft(repoDir) {
	const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoDir, encoding: "utf8" });
	const file = r.status === 0 ? join(repoDir, ".agent", r.stdout.trim(), "rollback.md") : null;
	return file && existsSync(file) ? file : null;
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	const pr = typeof a.pr === "string" ? a.pr : null;
	const file = typeof a["body-file"] === "string" ? a["body-file"] : null;
	const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
	// --run with no source reads the branch's draft, so a sealed command never names a path under .agent/.
	const draft = typeof a.draft === "string" ? a.draft : a.run && !pr && !file ? branchDraft(repoDir) : null;
	const draftRun = !!(draft && a.run && !pr && !file);
	if (!pr && !file && !draftRun) throw new Error("pass --pr <url> or --body-file <pr.md>");
	const body = draftRun ? "" : file ? readFileSync(file, "utf8") : JSON.parse(execFileSync("gh", ["pr", "view", pr, "--json", "body"], { encoding: "utf8" })).body ?? "";
	const save = (text) => {
		if (file) return writeFileSync(file, text, "utf8");
		execFileSync("gh", ["pr", "edit", pr, "--body-file", "-"], { input: text, encoding: "utf8", stdio: ["pipe", "ignore", "pipe"] });
	};
	if (a.check) {
		const r = inspect(body, { head: typeof a.head === "string" ? a.head : null });
		if (r.problem) {
			console.log(`ROLLBACK: ${r.present ? "problem" : "missing"} — ${r.problem}`);
			return 1;
		}
		console.log(`ROLLBACK: ok — ${r.plan.kind}${r.tested ? `, tested at ${r.tested.head.slice(0, 7)}` : ""}`);
		return 0;
	}
	if (a.publish) {
		if (!draft) throw new Error("pass --draft <file>");
		const plan = readDraft(readFileSync(draft, "utf8"));
		save(publish(body, plan));
		console.log(`PUBLISHED: rollback plan (${plan.kind}, plan:${planHash(plan).slice(0, 12)})`);
		return 0;
	}
	if (a.extract) {
		if (typeof a.out !== "string") throw new Error("pass --out <path>");
		const r = parseRegion(body);
		if (!r.plan || r.problems.length) throw new Error(`no usable plan: ${r.problems[0] ?? "the body has no rollback:v1 region"}`);
		if (r.plan.kind === "none") throw new Error(NOTHING_TO_EXTRACT);
		writeFileSync(a.out, `${r.plan.kind === "sql" ? r.plan.sql : r.plan.run}\n`, "utf8");
		console.log(`EXTRACTED: ${a.out}`);
		return 0;
	}
	if (a.run) {
		if (typeof a.head !== "string" || !/^[0-9a-f]{7,40}$/i.test(a.head)) throw new Error("pass --head <sha>");
		a.head = a.head.toLowerCase();
		// The test runs on repoDir's tree, so Tested: may only name the commit that tree is at; a non-git directory is not checked.
		const at = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" });
		if (at.status === 0 && !sameSha(at.stdout.trim(), a.head)) throw new Error(`${repoDir} is at ${at.stdout.trim()}, not --head ${a.head}: check out --head before running the test`);
		if (at.status === 0 && spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: repoDir, encoding: "utf8" }).stdout.trim()) throw new Error(`${repoDir} has uncommitted changes: commit or stash them so the test runs on --head`);
		const region = draftRun ? null : parseRegion(body);
		const plan = draftRun ? readDraft(readFileSync(draft, "utf8")) : region.plan;
		const problems = planProblems(plan);
		if (problems.length) throw new Error(`no usable plan: ${problems[0]}`);
		// A pass rewrites Plan:, so testing a hand-edited plan would publish the edit without --publish.
		if (region && region.planLine !== planHash(plan)) throw new Error(EDITED);
		if (plan.kind === "none") {
			console.log("ROLLBACK: nothing to run — kind none needs no test");
			return 0;
		}
		const r = await runTest(plan, { repoDir, pr: pr ?? "", head: a.head });
		if (r.code === 2) throw new Error("the rollback test was killed by a signal");
		if (r.code !== 0) {
			console.log(`ROLLBACK: test failed (exit ${r.code})`);
			return 1;
		}
		if (!draftRun) save(stamp(body, { head: a.head, run: r.run }));
		console.log(`ROLLBACK: test passed${draftRun ? "" : ` — Tested: ${a.head.slice(0, 7)} plan:${planHash(plan).slice(0, 12)}`}`);
		return 0;
	}
	throw new Error("pass --check, --publish, --extract, or --run");
}

if (isMain(import.meta.url)) {
	main().then((code) => process.exit(code), (e) => {
		console.error(`rollback.mjs: ${e.message}`);
		process.exit(2);
	});
}
