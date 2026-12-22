#!/usr/bin/env node
// atelier.mjs — the run's driver: which stage runs next, and, when a gate failed, whether the run loops back or stops.
// The script, never the agent, names the loop edge from the gate's own line (EDGE_OF), and decides from the counters
// on the state comment and a head-independent fingerprint of the failure: the same failure twice in a row is no
// progress, and stops. A line that is not an edge stops at once with the request its hold kind names.
//
//   node atelier.mjs next --head <sha> --body-file state.md [--retry --out next.md] [--pr <url>]
//        NEXT: <build|ready|merge|stop|escalated>                         (state.mjs --next, with its telemetry)
//        RETRY: cleared <edge>[, <edge>] | nothing stopped                  first, under --retry; next.md holds it
//   node atelier.mjs next --head <sha> --body-file state.md --failure-line "<the gate's line>" --out next.md [--pr <url>]
//        NEXT: loop <edge> → <stage> (<n>/<max>) — <line>                  exit 0; next.md holds the counted state
//        NEEDS_YOU: decide — loop <edge> stopped: <max n/n|no progress> …  exit 3; next.md holds the counted state
//        NEEDS_YOU: <decide|approve|fix-env|review> — <line>               exit 3; not a loop, nothing counted
//        HOLD: <waiting kind> — <line>                                      exit 3; a wait, never a loop
//   node atelier.mjs loops [--repo-dir <path>]                             the loop table
//   node atelier.mjs <state|gate|prove|config|init|flow|handback|baseline|forecast|rollback> …       runs that script with the rest, same output and exit
//   node atelier.mjs help                                                 one COMMAND: line per command
//   node atelier.mjs --self-test
//
// Exit 0 go, 3 stop, 2 usage or IO error. --retry is the user's word: it clears each stopped edge's counter once.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadLayered, loadSchema, resolveAdapters } from "./config.mjs";
import { fingerprint, isMain, makeTester, needsYou, parseArgs } from "./lib.mjs";
import { holdKindFromReason, parse, render, runNext, STAGES } from "./state.mjs";
import { markLoop } from "./telemetry.mjs";

// The one entry point: `atelier.mjs <command> …` runs the owning script with the rest of the arguments, unchanged,
// and exits with its code, so every command keeps its own one-line output and exit contract.
const HERE = dirname(fileURLToPath(import.meta.url));
export const COMMANDS = {
	state: ["state.mjs", "the sticky state comment: --init, --record, --upsert, --checkpoint, …"],
	gate: ["merge-gate.mjs", "the merge gate: --pr <url> [--early|--contract-only]"],
	prove: ["prove.mjs", "the proof judge: --check, --run, --human <AC> --by <who>"],
	config: ["config.mjs", "the merged config: --adapters, --validate, --setup [--preset aw|none]"],
	init: ["init.mjs", "this person's access: --check, --complete --telemetry <choice> [--builder <b>]"],
	flow: ["flow.mjs", "renders the config with each stage's stops as one HTML page"],
	handback: ["handback.mjs", "a builder's hand-back: --write, --check"],
	baseline: ["baseline.mjs", "the base branch's failing tests: --record --base <ref>, --compare --base <ref> (--output-file <f> | --run)"],
	rollback: ["rollback.mjs", "a change's rollback plan in the PR body: --check, --publish --draft <f>, --run --head <sha>, --extract --out <f>"],
	forecast: ["forecast.mjs", "will Merge need a person: --pr <url> | --files <a,b>"],
};

// Each edge is one named gate failure, and where it always goes back to (rules/loops.md). A repo sets only max.
export const DEFAULT_LOOPS = {
	"verify.fail": { to: "build", max: 1 },
	"ready.ci-red": { to: "ready", max: 3 },
	"ready.review": { to: "ready", max: 2 },
	"merge.gate": { to: "ready", max: 1 },
};
export const EDGES = Object.keys(DEFAULT_LOOPS);

// The gate's own line → its edge, first match wins; null rows stop for a person even though a later row would match.
export const EDGE_OF = [
	[/^PROOF: fail\b/, "verify.fail"],
	[/^CI: red\b/, "ready.ci-red"],
	[/^review: Stop reason: (?:cap-reached|no-progress)\b/, "ready.review"],
	[/^MERGE_GATE: refuse — CI:? red\b/, "ready.ci-red"],
	[/^MERGE_GATE: refuse — no proof the criteria hold: AC-\d+ needs a person's word\b/, null],
	[/^MERGE_GATE: refuse — (?:review threads |no proof the criteria hold: |default-off containment for |.+ needs a tested rollback: (?:the plan has no Tested: line|the Tested: line is for an older plan|the plan was tested at |the Tested: line ran ))/, "merge.gate"],
];
export const edgeOf = (line) => EDGE_OF.find(([re]) => re.test(String(line ?? "").trim()))?.[1] ?? null;

export { fingerprint };

export function loopTable(config = {}) {
	return Object.fromEntries(EDGES.map((e) => [e, { to: DEFAULT_LOOPS[e].to, max: config.loops?.[e]?.max ?? DEFAULT_LOOPS[e].max }]));
}

// The stages already recorded, for the stop's `done:` line.
function doneLine(state) {
	const parts = STAGES.map((s) => {
		const e = state?.stages?.[s];
		return e ? `${s} ${e.decision}` : null;
	}).filter(Boolean);
	return parts.length ? parts.join(" · ") : "nothing recorded yet";
}

// The user's --retry: every stopped edge gets its rounds back, once. A running edge keeps its count, so passing
// --retry again on a later call never resets anything.
export function retryStopped(state) {
	const s = structuredClone(state ?? {});
	const edges = Object.entries(s.loops ?? {}).filter(([, l]) => l.stopped).map(([e]) => e);
	for (const e of edges) s.loops[e] = { n: 0, fingerprints: s.loops[e].fingerprints ?? [], head: s.loops[e].head ?? null };
	return { state: s, edges };
}

// Decides one failure line. Returns { go, stage, line, state, edge, stop, needsYou }: `state` carries the counted
// round either way, so a resumed run sees the same counters. Pure: `now` and the table come in from the caller.
export function decideLoop(state, { line, head, table, pr = null }) {
	const s = state ? structuredClone(state) : { v: 1, pr, stages: {} };
	const failing = String(line ?? "").trim().split("\n")[0] || "(no line)";
	const edge = edgeOf(failing);
	if (!edge) {
		const kind = holdKindFromReason(failing);
		const type = kind ? needsYou(kind) : "decide";
		return type
			? { go: false, stage: "stop", state: s, edge: null, stop: "not-a-loop", needsYou: type, line: `NEEDS_YOU: ${type} — ${failing}` }
			: { go: false, stage: "stop", state: s, edge: null, stop: "wait", needsYou: null, line: `HOLD: ${kind} — ${failing}` };
	}
	const rule = table[edge];
	s.loops ??= {};
	const prior = s.loops[edge] ?? { n: 0, fingerprints: [] };
	const fp = fingerprint(edge, failing);
	const resume = `/atelier ${pr ?? s.pr ?? "<pr-url>"} --retry`;
	const stop = (why, act, kind) => {
		s.loops[edge] = { ...prior, fingerprints: [...prior.fingerprints, fp].slice(-5), stopped: why, head: head ?? null };
		return {
			go: false, stage: "stop", state: s, edge, to: rule.to, iteration: prior.n, max: rule.max, fingerprint: fp, stop: kind, needsYou: "decide",
			line: [`NEEDS_YOU: decide — loop ${edge} stopped: ${why}; ${failing}`, `  done: ${doneLine(s)}`, `  do:   ${act}`, `  then: ${resume}`].join("\n"),
		};
	};
	if (prior.fingerprints.at(-1) === fp) return stop("no progress (the same failure as the last round)", `fix what the last round could not: ${failing}`, "no-progress");
	if (prior.n >= rule.max) return stop(`max ${prior.n}/${rule.max}`, `${failing}; fix it, or raise loops.${edge}.max in .agents/aw/atelier.yml`, "max");
	const n = prior.n + 1;
	s.loops[edge] = { n, fingerprints: [...prior.fingerprints, fp].slice(-5), head: head ?? null };
	const reprove = rule.to === "build" ? `; then prove again only what intent.mjs --affected --since ${head ? head.slice(0, 7) : "<proven head>"} lists` : "";
	return { go: true, stage: rule.to, state: s, edge, to: rule.to, iteration: n, max: rule.max, fingerprint: fp, stop: null, needsYou: null, line: `NEXT: loop ${edge} → ${rule.to} (${n}/${rule.max}) — ${failing}${reprove}` };
}

function selfTest() {
	const { t, done } = makeTester("atelier");
	const table = loopTable();
	const base = { v: 1, pr: "https://github.com/o/r/pull/7", stages: { build: { decision: "proceed", sha: "aaaaaaa" }, ready: { decision: "failed", sha: "aaaaaaa" } } };

	let r = decideLoop(base, { line: "CI: red — l1 failed at abc1234 (33s)", head: "abc1234", table });
	t("a first failure loops to its target, counting 1/max", r.go && r.stage === "ready" && /^NEXT: loop ready\.ci-red → ready \(1\/3\)/.test(r.line), r.line);
	t("the count lives on the state, so a resumed run sees it", r.state.loops["ready.ci-red"].n === 1 && r.state.stages.build.decision === "proceed");
	const same = decideLoop(r.state, { line: "CI: red — l1 failed at def5678 (41s)", head: "def5678", table });
	t("✗ the same failure on a new head is no progress, whatever the sha and duration", !same.go && /no progress/.test(same.line), same.line);
	r = decideLoop(r.state, { line: "CI: red — typecheck failed", head: "def5678", table });
	t("a different failure is progress and loops again", r.go && /\(2\/3\)/.test(r.line), r.line);
	r = decideLoop(r.state, { line: "CI: red — lint failed", head: "0123abc", table });
	const capped = decideLoop(r.state, { line: "CI: red — e2e failed", head: "4567def", table });
	t("✗ max reached stops for a person, naming max and how to raise it", !capped.go && /stopped: max 3\/3/.test(capped.line) && /loops\.ready\.ci-red\.max/.test(capped.line), capped.line);
	t("a stop carries done, do, and then lines", capped.line.split("\n").length === 4 && /done: build proceed · ready failed/.test(capped.line) && /then: \/atelier https:\/\/github\.com\/o\/r\/pull\/7 --retry/.test(capped.line), capped.line);
	t("the merge gate's red CI is the ready.ci-red edge, never merge.gate", decideLoop(base, { line: "MERGE_GATE: refuse — CI red at abc1234: l1 failed", head: "abc1234", table }).edge === "ready.ci-red");
	t("✗ max 0 never loops", !decideLoop(base, { line: "MERGE_GATE: refuse — review threads open: 1", table: loopTable({ loops: { "merge.gate": { max: 0 } } }) }).go);
	t("a stale rollback test loops to Ready as merge.gate", edgeOf("MERGE_GATE: refuse — a destructive migration needs a tested rollback: the plan was tested at b1b2c3d but the head is a1b2c3d: run rollback.mjs --run again") === "merge.gate");
	t("✗ a missing rollback plan is no loop edge: it stops for a decision", edgeOf("MERGE_GATE: refuse — a destructive migration needs a tested rollback: the PR body has no rollback:v1 region") === null);
	const back = decideLoop(base, { line: "PROOF: fail — AC-2 failed", head: "abc1234", table });
	t("a loop back to build names the re-proof step", back.stage === "build" && /intent\.mjs --affected --since abc1234/.test(back.line), back.line);
	const human = decideLoop(base, { line: "PROOF: human — AC-3", table });
	t("✗ a person's criterion is never a loop: it stops for review and counts nothing", !human.go && human.needsYou === "review" && human.edge === null && !human.state.loops);
	const contract = decideLoop(base, { line: "MERGE_GATE: refuse — user-visible diff, a flag is required: src/a.tsx", table });
	t("✗ a contract refusal stops for a decision", !contract.go && contract.line === "NEEDS_YOU: decide — MERGE_GATE: refuse — user-visible diff, a flag is required: src/a.tsx");
	const wait = decideLoop(base, { line: "CI: pending — 1 still running", table });
	t("a wait is a hold, never a loop or a request", !wait.go && wait.line === "HOLD: waiting-ci — CI: pending — 1 still running" && wait.needsYou === null);
	const unknown = decideLoop(base, { line: "something odd happened", table });
	t("✗ a line no table knows stops for a decision", unknown.needsYou === "decide" && !unknown.go);
	t("the config sets max and never the target", JSON.stringify(loopTable({ loops: { "ready.ci-red": { max: 1 } } })["ready.ci-red"]) === '{"to":"ready","max":1}');
	t("the fingerprint ignores shas, durations, and URLs", fingerprint("e", "x at abc1234 in 3s https://a/b") === fingerprint("e", "x at 9999999 in 40s https://c/d"));
	t("the schema's loop edges are exactly EDGES", JSON.stringify(Object.keys(loadSchema().properties.loops.properties)) === JSON.stringify(EDGES));
	t("a decision names its stop kind for telemetry", same.stop === "no-progress" && capped.stop === "max" && human.stop === "not-a-loop" && back.stop === null);
	const me = fileURLToPath(import.meta.url);
	const via = spawnSync(process.execPath, [me, "handback", "--check", "--file", join(HERE, "no-such-handback.json")], { encoding: "utf8" });
	const direct = spawnSync(process.execPath, [join(HERE, "handback.mjs"), "--check", "--file", join(HERE, "no-such-handback.json")], { encoding: "utf8" });
	t("a command runs its script with the same arguments, output, and exit code", via.status === direct.status && via.stdout === direct.stdout && via.status !== 0);
	const help = spawnSync(process.execPath, [me, "help"], { encoding: "utf8" }).stdout;
	t("help names every command", Object.keys(COMMANDS).every((c) => help.includes(`COMMAND: ${c} `)));
	t("✗ an unknown command is a usage error", spawnSync(process.execPath, [me, "merge"], { encoding: "utf8" }).status === 2);
	return done();
}

async function main() {
	const argv = process.argv.slice(2);
	if (argv[0] === "help") {
		for (const [c, [f, what]] of Object.entries(COMMANDS)) console.log(`COMMAND: ${c} → ${f} — ${what}`);
		console.log("COMMAND: next — which stage runs next, or loop/stop on a gate's failure line");
		console.log("COMMAND: loops — the loop table");
		return;
	}
	if (Object.hasOwn(COMMANDS, argv[0] ?? "")) {
		const r = spawnSync(process.execPath, [join(HERE, COMMANDS[argv[0]][0]), ...argv.slice(1)], { stdio: "inherit" });
		process.exit(r.status ?? 2);
	}
	const a = parseArgs(argv);
	if (a["self-test"]) process.exit(selfTest());
	const cmd = a._[0];
	try {
		const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
		const { config, provenance } = await loadLayered(repoDir);
		if (cmd === "loops") {
			for (const [e, r] of Object.entries(loopTable(config))) console.log(`LOOP: ${e} → ${r.to} max ${r.max}`);
			return;
		}
		if (cmd !== "next") throw new Error(`unknown command ${JSON.stringify(cmd ?? "")}: run atelier.mjs help`);
		const pr = typeof a.pr === "string" ? a.pr : null;
		const head = typeof a.head === "string" ? a.head : null;
		let state = parse(typeof a["body-file"] === "string" ? readFileSync(a["body-file"], "utf8") : "");
		const adapters = Object.fromEntries(Object.entries(resolveAdapters(config, { provenance })).map(([k, v]) => [k, v.value]));
		if (typeof a["failure-line"] !== "string") {
			if (a.retry) {
				const r = retryStopped(state);
				if (r.edges.length && typeof a.out !== "string") throw new Error("--retry with a stopped loop needs --out <file>: the cleared counters go there for state.mjs --upsert");
				state = r.state;
				if (typeof a.out === "string") writeFileSync(a.out, `${render(state)}\n`, "utf8");
				console.log(`RETRY: ${r.edges.length ? `cleared ${r.edges.join(", ")}` : "nothing stopped"}`);
			}
			console.log(`NEXT: ${await runNext(state, { head, retry: !!a.retry, pr })}`);
			await markLoop({ adapters });
			return;
		}
		if (typeof a.out !== "string") throw new Error("--failure-line needs --out <file>: the counted state is written there for state.mjs --upsert");
		const r = decideLoop(state, { line: a["failure-line"], head, table: loopTable(config), pr });
		writeFileSync(a.out, `${render(r.state)}\n`, "utf8");
		console.log(r.line);
		await markLoop({ adapters, loop: r });
		process.exit(r.go ? 0 : 3);
	} catch (e) {
		console.error(`atelier.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
