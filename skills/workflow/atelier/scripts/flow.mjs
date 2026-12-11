#!/usr/bin/env node
// flow.mjs — draws this repo's atelier flow as one self-contained HTML page: the stages, the adapter each one
// runs, every loop edge with its limit, each stage's stops for a person, and whether flags are on. It reads the
// merged config (defaults → atelier.yml → the person's builder) and the driver's own tables, so the picture is the run.
//
//   node flow.mjs [--repo-dir <path>] [--out <file.html>]   FLOW: wrote <file> — <summary>
//   node flow.mjs --self-test
//
// Exit 0 written, 2 usage, IO, or config error. Stdlib only; the page loads nothing from the network.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { loopTable } from "./atelier.mjs";
import { loadLayered, resolveAdapters } from "./config.mjs";
import { isMain, makeTester, NEEDS_YOU_TYPES, parseArgs } from "./lib.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The stages in run order; `edge` names the loops that start at this stage.
export const FLOW_STAGES = [
	{ id: "intent", title: "Intent", gate: "intent.mjs --check" },
	{ id: "build", title: "Build", gate: "hand-back · early gate" },
	{ id: "verify", title: "Verify", gate: "prove.mjs --check" },
	{ id: "ready", title: "Ready", gate: "CI green · threads clear" },
	{ id: "merge", title: "Merge", gate: "merge-gate.mjs" },
	{ id: "deliver", title: "Deliver", gate: "pipeline green" },
];
// An edge starts at the stage its name begins with (verify.fail at Verify, ready.ci-red at Ready).
const edgeFrom = (edge) => edge.split(".")[0];

// What a person is asked for when a stage stops (rules/terminal-contract.md § Needs you), one per NEEDS_YOU type.
const STOP_TEXT = {
	decide: "choose how to go on: fix it, change the plan, or --retry",
	approve: "give the go: --merge or an approving review",
	"fix-env": "repair the machine, a credential, or the setup the run needs",
	review: "read, test, or verify it as a person",
};
export const STOP_TYPES = Object.fromEntries(NEEDS_YOU_TYPES.map((k) => [k, STOP_TEXT[k]]));
const NEED_TYPE = { approve: "approve", review: "review", verify: "review" };

// Per stage, every condition that stops it for a person, each with its request type. A loop edge stops when it
// hits its max or repeats a failure (atelier.mjs next); the rest come from the stage rules and the repo config.
export function stageStops(config, loops, { flags, rollout, verifier }) {
	const loopStop = (edge) => {
		const l = loops.find((x) => x.edge === edge);
		return { type: "decide", when: l.max === 0 ? `${edge} fails once (loops off)` : `${edge} fails ${l.max + 1}× or repeats` };
	};
	const human = (config.human ?? []).map((r) => ({ type: NEED_TYPE[r.need] ?? "approve", when: `${r.name}: ${r.why ?? r.need}` }));
	// A check stops the run only when its on_fail is block or human; report never stops.
	const checkStops = (stage) => (config.checks ?? []).filter((c) => c.at.startsWith(`${stage}.`) && ["block", "human"].includes(c.on_fail))
		.map((c) => ({ type: "decide", when: c.on_fail === "human" ? `check ${c.name} fails (--accept-skip ${c.name})` : `check ${c.name} fails (blocks)` }));
	return {
		intent: [
			{ type: "decide", when: "no criteria, or one with no proof method" },
			{ type: "fix-env", when: "a criterion needs a missing capability (preflight gap)" },
		],
		build: [{ type: "decide", when: "a companion did not run (--accept-skip)" }, { type: "decide", when: "the hand-back is invalid or for an older head" }, { type: "fix-env", when: "the builder cannot run" }, ...checkStops("build")],
		verify: [
			loopStop("verify.fail"),
			{ type: "review", when: verifier === "none" ? "every criterion: no verifier, so a person's word (prove.mjs --human)" : "a proof: human criterion (prove.mjs --human)" },
			{ type: "decide", when: "the verifier left no proof (PROOF: incomplete)" },
		],
		ready: [loopStop("ready.ci-red"), loopStop("ready.review"), { type: "review", when: "a thread only a person can answer" }, ...checkStops("ready")],
		merge: [
			loopStop("merge.gate"),
			...(flags
				? [{ type: "approve", when: "an irreversible change (migration, deletion, contract)" }, { type: "approve", when: "an outward flag flip (email, webhook)" }]
				: [{ type: "approve", when: "a change a revert cannot undo (migration, deletion, contract, outward effect)" }]),
			...(config.autonomy === "ask" ? [{ type: "approve", when: "every merge (autonomy: ask)" }] : []),
			...checkStops("merge"),
			...human,
		],
		deliver: [{ type: "decide", when: "the pipeline is red after the merge (a fix PR)" }, ...(rollout ? [{ type: "decide", when: "the rollout holds or rolls back" }] : []), ...checkStops("deliver")],
	};
}

// The facts the page draws, separate from the HTML so a test can check them without parsing markup.
export function flowModel(config, { provenance = {}, awInstalled, verifyInstalled } = {}) {
	const adapters = resolveAdapters(config, { provenance, ...(awInstalled === undefined ? {} : { awInstalled }), ...(verifyInstalled === undefined ? {} : { verifyInstalled }) });
	const flags = config.stages?.merge?.flags !== false;
	const rollout = flags && config.stages?.deliver?.verify === true;
	const loops = Object.entries(loopTable(config)).map(([edge, r]) => ({ edge, from: edgeFrom(edge), to: r.to, max: r.max }));
	const stops = stageStops(config, loops, { flags, rollout, verifier: adapters.verify.value });
	const stageAdapter = { intent: "intent skill", build: adapters.build.value, verify: adapters.verify.value, ready: "prepare + review-loop", merge: "prepare --merge", deliver: rollout ? "pipeline + rollout" : "pipeline" };
	return {
		stages: FLOW_STAGES.map((s) => ({ ...s, stops: stops[s.id], adapter: stageAdapter[s.id], checks: (config.checks ?? []).filter((c) => c.at.startsWith(`${s.id}.`)).map((c) => c.name) })),
		loops,
		flags,
		rollout,
		autonomy: config.autonomy ?? "auto",
		sources: { build: adapters.build.source, verify: adapters.verify.source },
	};
}

export function renderFlow(m) {
	const W = 160, GAP = 36, X0 = 20, Y = 214, H = 96;
	const x = (i) => X0 + i * (W + GAP);
	const idx = (id) => FLOW_STAGES.findIndex((s) => s.id === id);
	const width = x(FLOW_STAGES.length) - GAP + 20;
	const boxes = m.stages.map((s, i) => `
  <g class="stage">
    <rect x="${x(i)}" y="${Y}" width="${W}" height="${H}" rx="14"/>
    <text x="${x(i) + 14}" y="${Y + 28}" class="t">${esc(s.title)}</text>
    <text x="${x(i) + 14}" y="${Y + 50}" class="a">${esc(s.adapter)}</text>
    <text x="${x(i) + 14}" y="${Y + 72}" class="g">${esc(s.gate)}</text>
    ${s.checks.length ? `<text x="${x(i) + 14}" y="${Y + 86}" class="g">+ ${s.checks.length} check${s.checks.length === 1 ? "" : "s"}</text>` : ""}
  </g>${i < m.stages.length - 1 ? `<path class="fwd" d="M${x(i) + W} ${Y + H / 2} L${x(i + 1) - 6} ${Y + H / 2}" marker-end="url(#ah)"/>` : ""}`).join("");
	// Every back-edge gets its own lane above the row, labelled at its apex, so no two labels share a line.
	// Shorter spans take lower lanes, so an arc never climbs through a shorter one's label.
	const span = (l) => Math.abs(idx(l.from) - idx(l.to));
	const laneOf = new Map(m.loops.map((l, i) => [l, i]).sort(([a, i], [b, j]) => span(a) - span(b) || i - j).map(([l], k) => [l.edge, k]));
	const edges = m.loops.map((l) => {
		const from = idx(l.from);
		const to = idx(l.to);
		const apex = Y - 34 - laneOf.get(l.edge) * 30;
		const cy = Y + (apex - Y) / 0.75;
		// A self-loop sits on the right of its box; a cross-stage edge leaves from the centre and lands on the left.
		const sx = from === to ? x(from) + W - 16 : x(from) + W / 2 + 14;
		const tx = from === to ? x(to) + W - 64 : x(to) + 24;
		return { path: `<path class="loop${l.max === 0 ? " off" : ""}" d="M${sx} ${Y} C${sx} ${cy}, ${tx} ${cy}, ${tx} ${Y - 4}" marker-end="url(#al)"/>`, label: `<text class="ll" text-anchor="middle" x="${(sx + tx) / 2}" y="${apex - 6}">${esc(l.edge)} · max ${l.max}</text>` };
	});
	// Labels last, so no later arc is painted through an earlier label.
	const arcs = edges.map((e) => e.path).join("") + edges.map((e) => e.label).join("");
	const chip = (k, v) => `<span class="chip"><b>${esc(k)}</b> ${esc(v)}</span>`;
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Atelier flow</title>
<style>
:root{--bg:#0b0d12;--card:#151a24;--ink:#e8ecf4;--mute:#8b94a7;--acc:#7c9cff;--loop:#ffb35c;--stop:#ff6b81;--ok:#4fd1a5}
@media (prefers-color-scheme:light){:root{--bg:#f6f7fb;--card:#fff;--ink:#141824;--mute:#5d6577;--acc:#3b5bdb;--loop:#d9480f;--stop:#c92a2a;--ok:#0ca678}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--ink)}
main{max-width:1240px;margin:0 auto;padding:32px 24px}
h1{font-size:28px;margin:0 0 4px}p.lead{color:var(--mute);margin:0 0 18px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}.chip{background:var(--card);border-radius:999px;padding:4px 12px;font-size:13px;color:var(--mute)}.chip b{color:var(--ink)}
.board{background:var(--card);border-radius:18px;padding:12px;overflow-x:auto}
svg text{font-family:inherit}.stage rect{fill:var(--bg);stroke:var(--acc);stroke-width:1.5}
.t{fill:var(--ink);font-weight:700;font-size:16px}.a{fill:var(--acc);font-size:13px}.g{fill:var(--mute);font-size:11px}
.fwd{stroke:var(--acc);stroke-width:2;fill:none}.loop{stroke:var(--loop);stroke-width:1.8;fill:none;stroke-dasharray:6 5;animation:dash 1.6s linear infinite}.loop.off{opacity:.35;animation:none}
@keyframes dash{to{stroke-dashoffset:-22}}.ll{fill:var(--loop);font-size:11px;font-weight:600;paint-order:stroke;stroke:var(--card);stroke-width:5px;stroke-linejoin:round}
@media (prefers-reduced-motion:reduce){.loop{animation:none}}
.board svg{display:block;min-width:900px}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;margin-top:16px}
.col{background:var(--card);border-radius:14px;padding:14px 16px}.col h2{font-size:14px;margin:0 0 8px;text-transform:uppercase;letter-spacing:.06em;color:var(--mute)}
.stops{display:grid;grid-template-columns:repeat(6,1fr);gap:0 3.05%;padding:0 1.7%;min-width:900px;margin-top:-6px}
.stops h3{grid-column:1/-1;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--stop);margin:0 0 6px}
.stops ul{list-style:none;margin:0;padding:0}.stops li{font-size:12px;line-height:1.35;margin:0 0 7px;color:var(--ink)}
.ty{display:inline-block;font-size:10px;font-weight:700;border-radius:6px;padding:1px 6px;margin-right:4px;border:1px solid currentColor}
.ty.decide{color:var(--loop)}.ty.approve{color:var(--stop)}.ty.fix-env{color:var(--mute)}.ty.review{color:var(--ok)}
.col li{margin:4px 0}.stop li::marker{color:var(--stop)}.flag{color:var(--ok)}
</style></head><body><main>
<h1>Atelier flow</h1>
<p class="lead">How this repository ships a change: each stage runs its adapter, a script judges the result, and named failures loop back until a limit stops the run for a person.</p>
<div class="chips">${chip("autonomy", m.autonomy === "ask" ? "ask before merge" : "auto")}${m.flags ? chip("flags", m.rollout ? "on, rolled out" : "on") : ""}</div>
<div class="board"><svg viewBox="0 0 ${width} 400" width="100%" role="img" aria-label="Atelier stages and loop edges">
<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--acc)"/></marker>
<marker id="al" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--loop)"/></marker></defs>
${arcs}${boxes}
</svg>
<div class="stops"><h3>Stops for a person</h3>${m.stages.map((s) => `<ul aria-label="${esc(s.title)} stops">${s.stops.map((x) => `<li><span class="ty ${x.type}">${esc(x.type)}</span>${esc(x.when)}</li>`).join("")}</ul>`).join("")}</div>
</div>
<div class="cols">
<div class="col"><h2>Loops</h2><ul>${m.loops.map((l) => `<li><b>${esc(l.edge)}</b> → ${esc(l.to)}, max ${l.max}</li>`).join("")}</ul>
<p style="color:var(--mute);font-size:13px">The same failure twice stops as no progress. Waiting on CI, approvals, or a pipeline is not a loop.</p></div>
<div class="col"><h2>What a stop asks for</h2><ul style="list-style:none;padding:0">${Object.entries(STOP_TYPES).map(([k, v]) => `<li><span class="ty ${k}">${esc(k)}</span>${esc(v)}</li>`).join("")}</ul>
<p style="color:var(--mute);font-size:13px">Every stop prints NEEDS_YOU: &lt;type&gt; with the one action and the command that resumes the run.</p></div>
<div class="col"><h2>Adapters</h2><ul>${Object.entries(m.sources).map(([k, v]) => `<li><b>${esc(k)}</b> — ${esc(m.stages.find((s) => s.id === k).adapter)} <span style="color:var(--mute)">(${esc(v)})</span></li>`).join("")}</ul>
${m.flags ? '<p class="flag">Flags on: a one-way change ships behind a default-off flag, or waits for a person.</p>' : ""}</div>
</div></main></body></html>
`;
}

function selfTest() {
	const { t, done } = makeTester("flow");
	const base = { version: 1, autonomy: "auto", checks: [], human: [], stages: { deliver: { verify: false } } };
	let m = flowModel(base, { awInstalled: true, verifyInstalled: true });
	t("defaults draw six stages, aw building, aw-verify proving, flags on with no rollout", m.stages.length === 6 && m.stages[1].adapter === "aw" && m.stages[2].adapter === "aw-verify" && m.flags && !m.rollout);
	t("every loop edge the driver has is drawn once, from its own stage", JSON.stringify(m.loops.map((l) => l.edge)) === JSON.stringify(Object.keys(loopTable())) && m.loops.every((l) => FLOW_STAGES.some((s) => s.id === l.from)));
	m = flowModel({ ...base, autonomy: "ask", adapters: { build: "session", verify: "command:pnpm ac" }, stages: { deliver: { verify: true } }, loops: { "ready.ci-red": { max: 1 } }, human: [{ name: "infra", need: "approve", why: "infra/**" }], checks: [{ name: "sbom", at: "merge.before", run: "x" }] }, { awInstalled: true });
	t("config reaches the model: builder, verifier, flags, loop max, ask, human rule, repo check", m.stages[1].adapter === "session" && m.stages[2].adapter === "command:pnpm ac" && m.rollout && m.loops.find((l) => l.edge === "ready.ci-red").max === 1 && m.stages[4].stops.some((x) => /every merge/.test(x.when)) && m.stages[4].stops.some((x) => x.type === "approve" && /^infra: infra\/\*\*/.test(x.when)) && m.stages[4].checks[0] === "sbom");
	const html = renderFlow(m);
	t("the page is self-contained: no script, no external URL but the svg namespace", !/<script|src=|href="http/i.test(html));
	t("the page shows each edge label", /ready\.ci-red · max 1/.test(html) && /merge\.gate · max 1/.test(html));
	t("text is escaped", renderFlow(flowModel({ ...base, human: [{ name: "<x>", need: "review" }] }, { awInstalled: true })).includes("&lt;x&gt;: review"));
	const stopped = flowModel({ ...base, loops: { "merge.gate": { max: 0 } }, human: [{ name: "infra", need: "verify", why: "infra changes need an owner" }] }, { awInstalled: true, verifyInstalled: false });
	const st = (id) => stopped.stages.find((s) => s.id === id).stops;
	t("every stage lists at least one stop, each with a NEEDS_YOU type", stopped.stages.every((s) => s.stops.length && s.stops.every((x) => NEEDS_YOU_TYPES.includes(x.type))));
	t("the legend has exactly the NEEDS_YOU types", JSON.stringify(Object.keys(STOP_TYPES)) === JSON.stringify(NEEDS_YOU_TYPES) && Object.values(STOP_TYPES).every(Boolean));
	t("a loop stop names its limit; max 0 stops on the first failure", st("ready").some((x) => x.when === "ready.ci-red fails 4× or repeats") && st("merge").some((x) => x.when === "merge.gate fails once (loops off)"));
	t("verify: none asks a person for every criterion", st("verify").some((x) => x.type === "review" && /every criterion/.test(x.when)));
	t("a human rule lands on Merge with its need mapped to a type", st("merge").some((x) => x.type === "review" && /^infra: infra changes/.test(x.when)));
	const off = flowModel({ ...base, stages: { merge: { flags: false }, deliver: { verify: true } } }, { awInstalled: true });
	const offHtml = renderFlow(off);
	t("flags off: one approve stop for a change a revert cannot undo, no rollout, and the page never says flag", off.stages[4].stops.some((x) => x.type === "approve" && /revert cannot undo/.test(x.when)) && !off.rollout && !off.stages[5].stops.some((x) => /rollout/.test(x.when)) && !/flag/i.test(offHtml.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, " ")));
	t("the page draws each stage's stops and the type legend", (() => { const h = renderFlow(stopped); return /aria-label="Merge stops"/.test(h) && /class="ty fix-env">fix-env/.test(h) && /What a stop asks for/.test(h); })());
	const ch = flowModel({ ...base, checks: [{ name: "lic", at: "ready.after-proof", run: "x", on_fail: "human" }, { name: "rep", at: "ready.after-review", run: "x" }, { name: "smk", at: "deliver.after-pipeline", run: "x", on_fail: "block" }] }, { awInstalled: true });
	const whens = (id) => ch.stages.find((s) => s.id === id).stops.map((x) => x.when);
	t("a human or block check is a stop at its stage; a report check is not", whens("ready").includes("check lic fails (--accept-skip lic)") && whens("deliver").includes("check smk fails (blocks)") && !whens("ready").some((w) => w.includes("check rep")));
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(selfTest());
	try {
		const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
		const { config, provenance } = await loadLayered(repoDir);
		const m = flowModel(config, { provenance });
		const out = typeof a.out === "string" ? a.out : ".agent/atelier-flow.html";
		mkdirSync(dirname(out), { recursive: true });
		writeFileSync(out, renderFlow(m), "utf8");
		console.log(`FLOW: wrote ${out} — build ${m.stages[1].adapter}, ${m.loops.filter((l) => l.max > 0).length} loop edges, ${m.flags ? "flags on, " : ""}${m.stages.reduce((a, s) => a + s.stops.length, 0)} stops for a person`);
	} catch (e) {
		console.error(`flow.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
