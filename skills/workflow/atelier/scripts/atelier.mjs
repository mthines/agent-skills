#!/usr/bin/env node
// atelier.mjs — the run's driver: which stage runs next, and, when a gate failed, whether the run loops back or stops.
// Every gate failure has a name (an edge); `loops:` in atelier.yml maps each edge to a target stage and a maximum.
// The script, never the agent, picks the edge's outcome from the counters on the state comment, the budget, and a
// head-independent fingerprint of the failure: the same failure twice in a row is no progress, and stops.
//
//   node atelier.mjs next --head <sha> --body-file state.md [--retry]
//        NEXT: <build|ready|merge|stop|escalated>                       (state.mjs --next, with its telemetry)
//   node atelier.mjs next --head <sha> --body-file state.md --failure <edge> --detail "<failing lines>" --out next.md
//                         [--repo-dir <path>] [--retry] [--pr <url>]
//        NEXT: loop <edge> → <stage> (<n>/<max>) — <first detail line>   exit 0; next.md holds the counted state
//        NEEDS_YOU: decide — loop <edge> stopped: <max|budget|no progress> …  exit 3; next.md holds the counted state
//   node atelier.mjs loops [--repo-dir <path>] [--profile <name>]                          the merged loop table and budget
//   node atelier.mjs --self-test
//
// Exit 0 go, 3 stop for a person, 2 usage or IO error. --retry is the user's word: it clears the edge's counter.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import { loadLayered, loadSchema, resolveAdapters } from "./config.mjs";
import { isMain, makeTester, parseArgs } from "./lib.mjs";
import { parse, render, runNext, STAGES } from "./state.mjs";
import { markLoop } from "./telemetry.mjs";

// Each edge is one named gate failure. `to` is where the loop goes; `max` 0 stops at the first failure.
// These defaults are the rounds atelier always allowed implicitly (rules/loops.md § Defaults).
export const EDGES = ["build.gate", "verify.fail", "ready.ci-red", "ready.review", "merge.gate", "deliver.red"];
export const TARGETS = ["build", "ready", "fix-pr"];
export const DEFAULT_LOOPS = {
	"build.gate": { to: "build", max: 1 },
	"verify.fail": { to: "build", max: 1 },
	"ready.ci-red": { to: "ready", max: 3 },
	"ready.review": { to: "ready", max: 2 },
	"merge.gate": { to: "ready", max: 1 },
	"deliver.red": { to: "fix-pr", max: 1 },
};

// Head-independent: shas, durations, and counts change every round without the failure changing.
export function fingerprint(edge, detail) {
	const norm = String(detail ?? "")
		.toLowerCase()
		.replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
		.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|min|minutes?|seconds?)\b/g, "<t>")
		.replace(/https?:\/\/\S+/g, "<url>")
		.replace(/\s+/g, " ")
		.trim();
	return `${edge}:${createHash("sha256").update(norm).digest("hex").slice(0, 12)}`;
}

export function loopTable(config = {}) {
	const out = {};
	for (const e of EDGES) out[e] = { ...DEFAULT_LOOPS[e], ...(config.loops?.[e] ?? {}) };
	return out;
}

// The stages already recorded, for the stop's `done:` line.
function doneLine(state) {
	const parts = STAGES.map((s) => {
		const e = state?.stages?.[s];
		return e ? `${s} ${e.decision}` : null;
	}).filter(Boolean);
	return parts.length ? parts.join(" · ") : "nothing recorded yet";
}

// Decides one failure. Returns { go, stage, line, state } — `state` carries the counted iteration either way, so a
// resumed run sees the same counters. Pure: `now` and the table come in from the caller.
export function decideLoop(state, { edge, detail, head, table, budget = {}, retry = false, pr = null, now = new Date() }) {
	if (!EDGES.includes(edge)) throw new Error(`unknown edge ${edge} (want ${EDGES.join("|")})`);
	const rule = table[edge];
	if (!TARGETS.includes(rule.to)) throw new Error(`loops.${edge}.to must be one of ${TARGETS.join("|")}`);
	const s = state ? structuredClone(state) : { v: 1, pr, stages: {} };
	s.loops ??= {};
	if (retry) delete s.loops[edge];
	const prior = s.loops[edge] ?? { n: 0, fingerprints: [] };
	const fp = fingerprint(edge, detail);
	const first = String(detail ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "(no detail)";
	const used = Object.values(s.loops).reduce((a, l) => a + (l.n ?? 0), 0);
	s.loop_started ??= now.toISOString();
	const minutes = (now - new Date(s.loop_started)) / 60000;
	const resume = `/atelier ${pr ?? s.pr ?? "<pr-url>"} --retry`;
	const stop = (why, act, kind) => {
		s.loops[edge] = { ...prior, fingerprints: [...prior.fingerprints, fp].slice(-5), stopped: why, head: head ?? null };
		return {
			go: false, stage: "stop", state: s, why, edge, to: rule.to, iteration: prior.n, max: rule.max, fingerprint: fp, stop: kind,
			line: [
				`NEEDS_YOU: decide — loop ${edge} stopped: ${why}`,
				`  done: ${doneLine(s)}`,
				`  do:   ${act}`,
				`  then: ${resume}`,
			].join("\n"),
		};
	};
	if (prior.fingerprints.at(-1) === fp) return stop("no progress (the same failure as the last round)", `fix what the last round could not: ${first}`, "no-progress");
	if (prior.n >= rule.max) return stop(`max ${prior.n}/${rule.max}`, `${first}; fix it, or raise loops.${edge}.max in .agents/aw/atelier.yml`, "max");
	if (budget.attempts !== undefined && used >= budget.attempts) return stop(`budget ${used}/${budget.attempts} attempts`, `${first}; fix it, or raise budget.attempts`, "budget");
	if (budget.wall_minutes !== undefined && minutes >= budget.wall_minutes) return stop(`budget ${Math.round(minutes)}/${budget.wall_minutes} minutes`, `${first}; fix it, or raise budget.wall_minutes`, "budget");
	const n = prior.n + 1;
	s.loops[edge] = { n, fingerprints: [...prior.fingerprints, fp].slice(-5), head: head ?? null };
	const reprove = rule.to === "build" ? `; then prove again only what intent.mjs --affected --since ${head ? head.slice(0, 7) : "<proven head>"} lists` : "";
	return { go: true, stage: rule.to, state: s, edge, to: rule.to, iteration: n, max: rule.max, fingerprint: fp, stop: null, line: `NEXT: loop ${edge} → ${rule.to} (${n}/${rule.max}) — ${first}${reprove}` };
}

function selfTest() {
	const { t, done } = makeTester("atelier");
	const table = loopTable();
	const base = { v: 1, pr: "https://github.com/o/r/pull/7", stages: { build: { decision: "proceed", sha: "aaaaaaa" }, ready: { decision: "failed", sha: "aaaaaaa" } } };
	const at = (min) => new Date(Date.UTC(2026, 0, 1, 0, min));

	let r = decideLoop(base, { edge: "ready.ci-red", detail: "CI: red — l1 failed at abc1234 (33s)", head: "abc1234", table, now: at(0) });
	t("a first failure loops to its target, counting 1/max", r.go && r.stage === "ready" && /^NEXT: loop ready\.ci-red → ready \(1\/3\)/.test(r.line), r.line);
	t("the count lives on the state, so a resumed run sees it", r.state.loops["ready.ci-red"].n === 1 && r.state.stages.build.decision === "proceed");
	const same = decideLoop(r.state, { edge: "ready.ci-red", detail: "CI: red — l1 failed at def5678 (41s)", head: "def5678", table, now: at(5) });
	t("✗ the same failure on a new head is no progress, whatever the sha and duration", !same.go && /no progress/.test(same.line), same.line);
	r = decideLoop(r.state, { edge: "ready.ci-red", detail: "CI: red — typecheck failed", head: "def5678", table, now: at(5) });
	t("a different failure is progress and loops again", r.go && /\(2\/3\)/.test(r.line), r.line);
	r = decideLoop(r.state, { edge: "ready.ci-red", detail: "CI: red — lint failed", head: "0123abc", table, now: at(6) });
	const capped = decideLoop(r.state, { edge: "ready.ci-red", detail: "CI: red — e2e failed", head: "4567def", table, now: at(7) });
	t("✗ max reached stops for a person, naming max and how to raise it", !capped.go && /stopped: max 3\/3/.test(capped.line) && /loops\.ready\.ci-red\.max/.test(capped.line), capped.line);
	t("a stop carries done, do, and then lines", capped.line.split("\n").length === 4 && /done: build proceed · ready failed/.test(capped.line) && /then: \/atelier https:\/\/github\.com\/o\/r\/pull\/7 --retry/.test(capped.line), capped.line);
	const retried = decideLoop(capped.state, { edge: "ready.ci-red", detail: "CI: red — e2e failed", head: "4567def", table, retry: true, now: at(8) });
	t("--retry clears the edge's counter", retried.go && /\(1\/3\)/.test(retried.line), retried.line);
	t("✗ max 0 never loops", !decideLoop(base, { edge: "merge.gate", detail: "x", table: loopTable({ loops: { "merge.gate": { max: 0 } } }) }).go);
	const looped = decideLoop(base, { edge: "ready.review", detail: "review: open threads", table, now: at(0) });
	const spent = decideLoop(looped.state, { edge: "ready.ci-red", detail: "CI: red — x", table, budget: { attempts: 1 }, now: at(1) });
	t("✗ the budget counts every edge together", !spent.go && /budget 1\/1 attempts/.test(spent.line), spent.line);
	const late = decideLoop(looped.state, { edge: "ready.ci-red", detail: "CI: red — x", table, budget: { wall_minutes: 60 }, now: at(61) });
	t("✗ the wall-clock budget stops a run that has looped too long", !late.go && /budget 61\/60 minutes/.test(late.line), late.line);
	const back = decideLoop(base, { edge: "verify.fail", detail: "AC-2 failed", head: "abc1234", table });
	t("a loop back to build names the re-proof step", back.stage === "build" && /intent\.mjs --affected --since abc1234/.test(back.line), back.line);
	t("deliver.red goes to a fix PR", decideLoop(base, { edge: "deliver.red", detail: "PIPELINE: red", table }).stage === "fix-pr");
	t("✗ an unknown edge is an error, never a silent stop", (() => { try { decideLoop(base, { edge: "ready.vibes", detail: "x", table }); return false; } catch { return true; } })());
	t("the repo config overrides one key, keeping the default for the rest", JSON.stringify(loopTable({ loops: { "ready.ci-red": { max: 1 } } })["ready.ci-red"]) === '{"to":"ready","max":1}');
	t("the fingerprint ignores shas, durations, and URLs", fingerprint("e", "x at abc1234 in 3s https://a/b") === fingerprint("e", "x at 9999999 in 40s https://c/d"));
	t("the schema's loop edges are exactly EDGES", JSON.stringify(Object.keys(loadSchema().properties.loops.properties)) === JSON.stringify(EDGES));
	t("the default table equals the documented defaults", JSON.stringify(loopTable()) === JSON.stringify(DEFAULT_LOOPS));
	t("a decision names its stop kind for telemetry: no-progress, max, budget, or none on a loop", same.stop === "no-progress" && capped.stop === "max" && spent.stop === "budget" && late.stop === "budget" && retried.stop === null && retried.iteration === 1 && retried.max === 3);
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(selfTest());
	const cmd = a._[0];
	try {
		const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
		const { config, provenance, profile } = await loadLayered(repoDir, { profile: typeof a.profile === "string" ? a.profile : null });
		if (cmd === "loops") {
			for (const [e, r] of Object.entries(loopTable(config))) console.log(`LOOP: ${e} → ${r.to} max ${r.max}`);
			console.log(`BUDGET: ${config.budget ? Object.entries(config.budget).map(([k, v]) => `${k} ${v}`).join(", ") : "none"}`);
			return;
		}
		if (cmd !== "next") throw new Error("pass next, loops, or --self-test");
		const body = typeof a["body-file"] === "string" ? readFileSync(a["body-file"], "utf8") : "";
		const state = parse(body);
		const adapters = Object.fromEntries(Object.entries(resolveAdapters(config, { provenance })).map(([k, v]) => [k, v.value]));
		if (typeof a.failure !== "string") {
			await markLoop({ adapters, profile });
			console.log(`NEXT: ${await runNext(state, { head: a.head, retry: !!a.retry, pr: typeof a.pr === "string" ? a.pr : null })}`);
			return;
		}
		if (typeof a.out !== "string") throw new Error("--failure needs --out <file>: the counted state is written there for state.mjs --upsert");
		const r = decideLoop(state, { edge: a.failure, detail: typeof a.detail === "string" ? a.detail : "", head: typeof a.head === "string" ? a.head : null, table: loopTable(config), budget: config.budget ?? {}, retry: !!a.retry, pr: typeof a.pr === "string" ? a.pr : null });
		writeFileSync(a.out, `${render(r.state)}\n`, "utf8");
		await markLoop({ adapters, profile, loop: r });
		console.log(r.line);
		process.exit(r.go ? 0 : 3);
	} catch (e) {
		console.error(`atelier.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
