#!/usr/bin/env node
// forecast.mjs — will Merge need a person? Read once the PR's diff exists (after Build's early gate, and in Intake),
// so a required review starts while Ready runs instead of surfacing at Merge. Read-only and advisory: it never blocks,
// never counts toward a loop, and Merge still decides from merge-gate.mjs and approval-wait.mjs.
// It reads the same sources Merge reads: the default branch's required reviews (minus a stages.merge.approval.wait_for
// auto-approver), required code-owner review and the CODEOWNERS owners of the changed files, merge.yml
// manual_merge_paths, and the repo's human: rules on paths, labels, and diff_lines. A rule on gate facts (door, flagged,
// user_visible), or on diff_lines with --files (no diff size), is listed as decided at merge, never guessed.
//
//   node forecast.mjs --pr <url> [--repo-dir <path>]
//   node forecast.mjs --files <a,b,…> [--labels <x,y>] [--repo-dir <path>]     offline, no PR
//        FORECAST: person — <each reason>[; decided at merge: <rules>]     exit 0
//        FORECAST: none — <nothing requires a person | notes>               exit 0
//   node forecast.mjs --self-test
//
// Exit 2 on an error (gh unreadable, an invalid config).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadApprovalConfig, manualMergeHits } from "./approval-wait.mjs";
import { evalCondition, needsGateFacts } from "./config.mjs";
import { globToRegExp, isMain, makeTester, parseArgs } from "./lib.mjs";
import { readProtection, reviewRequirement } from "./preflight.mjs";

const list = (xs, n = 3) => `${xs.slice(0, n).join(", ")}${xs.length > n ? `, +${xs.length - n} more` : ""}`;

// Required reviews plus whether code owners must approve, from branch protection and rulesets.
export function reviewFrom(protection, rules) {
	const base = reviewRequirement(protection, rules);
	const owners = !!protection?.required_pull_request_reviews?.require_code_owner_reviews
		|| (Array.isArray(rules) ? rules : []).some((r) => r?.type === "pull_request" && r.parameters?.require_code_owner_review);
	return { ...base, codeOwners: owners };
}

// CODEOWNERS text → [{ re, owners }]; GitHub's rule: the last matching line wins.
export function parseCodeowners(text) {
	return String(text ?? "")
		.split("\n")
		.map((l) => l.replace(/\s#.*$/, "").trim())
		.filter((l) => l && !l.startsWith("#"))
		.map((l) => {
			const [pattern, ...owners] = l.split(/\s+/);
			// GitHub: a pattern whose only slash is trailing (`apps/`) matches at any depth; a leading `/` anchors at root.
			const anyDepth = !pattern.startsWith("/") && pattern.indexOf("/") === pattern.length - 1;
			return { re: globToRegExp(anyDepth ? `**/${pattern}` : pattern), owners };
		});
}

export function ownersOf(file, entries) {
	let hit = null;
	for (const e of entries) if (e.re.test(file)) hit = e;
	return hit?.owners ?? [];
}

export function readCodeowners(repoDir) {
	for (const p of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) if (existsSync(join(repoDir, p))) return readFileSync(join(repoDir, p), "utf8");
	return "";
}

// True when a condition, at any depth of all/any/not, reads diff_lines.
const readsDiffLines = (cond) => !!cond && ("diff_lines" in cond || [...(cond.all ?? []), ...(cond.any ?? []), ...(cond.not ? [cond.not] : [])].some(readsDiffLines));

// Pure: the facts in, the forecast out. diffLines is null when the diff size is unknown (--files).
export function forecast({ files = [], labels = [], diffLines = null, review = { required: false, count: 0, codeOwners: false }, codeowners = "", manualMergePaths = [], humanRules = [], waitFor = [] }) {
	const person = [];
	const notes = [];
	if (review.required === null) notes.push("review requirement unknown (branch protection unreadable)");
	else if (review.required) {
		if (waitFor.length) notes.push(`required review given by ${waitFor.join(", ")}`);
		else person.push(`${review.count} approving review(s) required and no approval check in stages.merge.approval.wait_for`);
	}
	if (review.codeOwners) {
		const entries = parseCodeowners(codeowners);
		const owned = files.map((f) => [f, ownersOf(f, entries)]).filter(([, o]) => o.length);
		const byOwner = new Map();
		for (const [f, os] of owned) for (const o of os) byOwner.set(o, [...(byOwner.get(o) ?? []), f]);
		if (byOwner.size) person.push(`code-owner review required: ${[...byOwner].map(([o, fs]) => `${o} (${list(fs, 2)})`).join(", ")}`);
	}
	const hits = manualMergeHits(files, manualMergePaths);
	if (hits.length) person.push(`manual_merge_paths: ${list(hits)} — a person merges it`);
	const deferred = [];
	for (const r of humanRules) {
		if (needsGateFacts(r.when) || (diffLines === null && readsDiffLines(r.when))) {
			deferred.push(r.name);
			continue;
		}
		if (evalCondition(r.when, { files, labels, diff_lines: diffLines })) person.push(`human rule ${r.name} (${r.need})${r.why ? `: ${r.why}` : ""}`);
	}
	return { person, notes, deferred };
}

export function forecastLine(f) {
	const tail = f.deferred.length ? `; decided at merge: ${f.deferred.join(", ")}` : "";
	if (f.person.length) return `FORECAST: person — ${f.person.join("; ")}${f.notes.length ? `; ${f.notes.join("; ")}` : ""}${tail}`;
	return `FORECAST: none — ${f.notes.length ? f.notes.join("; ") : "nothing requires a person"}${tail}`;
}

async function selfTest() {
	const { t, done } = makeTester("forecast");
	t("reviewFrom: branch protection's code-owner flag", reviewFrom({ required_pull_request_reviews: { required_approving_review_count: 1, require_code_owner_reviews: true } }, []).codeOwners === true);
	t("reviewFrom: a ruleset's require_code_owner_review", reviewFrom(null, [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }]).codeOwners === true);
	t("✗ reviewFrom: no flag is no code-owner review", reviewFrom({}, []).codeOwners === false);
	const co = parseCodeowners("# owners\n* @base\nopenapi/ @api-team @leads\n*.md @docs # docs\n");
	t("CODEOWNERS: the last matching line wins", ownersOf("openapi/spec.yaml", co).join() === "@api-team,@leads" && ownersOf("src/a.ts", co).join() === "@base" && ownersOf("openapi/README.md", co).join() === "@docs");
	t("CODEOWNERS: a trailing-slash folder matches at any depth", ownersOf("packages/x/apps/a.js", parseCodeowners("apps/ @x")).join() === "@x");
	t("✗ CODEOWNERS: a leading slash anchors the folder at the root", ownersOf("packages/x/apps/a.js", parseCodeowners("/apps/ @y")).length === 0 && ownersOf("apps/a.js", parseCodeowners("/apps/ @y")).join() === "@y");
	t("CODEOWNERS: no match, no owners", ownersOf("a.ts", parseCodeowners("docs/ @docs")).length === 0);
	const full = forecastLine(forecast({
		files: ["openapi/spec.yaml", "secrets/k.pem"], review: { required: true, count: 1, codeOwners: true }, codeowners: "* @base\nopenapi/ @api-team\n",
		manualMergePaths: ["secrets/**"], humanRules: [{ name: "openapi", when: { paths: ["openapi/**"] }, need: "review", why: "Darkplane goes neutral on OpenAPI" }],
	}));
	t("person: names the review, the owners, the manual path, and the rule", full.startsWith("FORECAST: person — 1 approving review(s) required") && /@api-team \(openapi\/spec\.yaml\)/.test(full) && /manual_merge_paths: secrets\/k\.pem/.test(full) && /human rule openapi \(review\): Darkplane goes neutral/.test(full), full);
	t("none: nothing required or matched", forecastLine(forecast({ files: ["src/a.ts"] })) === "FORECAST: none — nothing requires a person");
	const bot = forecastLine(forecast({ files: ["src/a.ts"], review: { required: true, count: 1, codeOwners: false }, waitFor: ["Darkplane auto-approval"], humanRules: [{ name: "oneway", when: { door: ["irreversible"] }, need: "review" }] }));
	t("an auto-approver gives the required review; a door rule is decided at merge", bot === "FORECAST: none — required review given by Darkplane auto-approval; decided at merge: oneway", bot);
	t("✗ a path rule that does not match adds nothing", forecastLine(forecast({ files: ["src/a.ts"], humanRules: [{ name: "infra", when: { paths: ["terraform/**"] }, need: "approve" }] })) === "FORECAST: none — nothing requires a person");
	t("a label rule matches the PR's labels", /human rule hold \(approve\)/.test(forecastLine(forecast({ files: [], labels: ["needs-human"], humanRules: [{ name: "hold", when: { labels: ["needs-human"] }, need: "approve" }] }))));
	const big = [{ name: "big", when: { not: { diff_lines: { lt: 50 } } }, need: "review" }];
	t("a known diff size past a diff_lines rule needs a person", /human rule big \(review\)/.test(forecastLine(forecast({ files: ["a.ts"], diffLines: 120, humanRules: [{ name: "big", when: { diff_lines: { gt: 100 } }, need: "review" }] }))));
	t("✗ an unknown diff size defers a diff_lines rule to merge", forecastLine(forecast({ files: ["a.ts"], humanRules: big })) === "FORECAST: none — nothing requires a person; decided at merge: big");
	t("an unreadable protection is a note, never a person", forecastLine(forecast({ review: { required: null, count: 0, codeOwners: false } })) === "FORECAST: none — review requirement unknown (branch protection unreadable)");
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	try {
		const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
		let files;
		let diffLines = null;
		let labels = typeof a.labels === "string" ? a.labels.split(",").filter(Boolean) : [];
		if (typeof a.pr === "string") {
			const v = JSON.parse(execFileSync("gh", ["pr", "view", a.pr, "--json", "files,labels,additions,deletions"], { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
			files = (v.files ?? []).map((f) => f.path);
			labels = (v.labels ?? []).map((l) => l.name);
			diffLines = (v.additions ?? 0) + (v.deletions ?? 0);
		} else if (typeof a.files === "string") files = a.files.split(",").filter(Boolean);
		else throw new Error("pass --pr <url> or --files <a,b,…>");
		const p = readProtection(repoDir);
		const review = p ? reviewFrom(p.protection, p.rules) : { required: null, count: 0, codeOwners: false };
		const cfg = await loadApprovalConfig(repoDir);
		console.log(forecastLine(forecast({ files, labels, diffLines, review, codeowners: review.codeOwners ? readCodeowners(repoDir) : "", manualMergePaths: cfg.manualMergePaths ?? [], humanRules: cfg.humanRules ?? [], waitFor: cfg.waitFor ?? [] })));
	} catch (e) {
		console.error(`forecast.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
