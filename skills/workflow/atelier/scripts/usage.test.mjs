#!/usr/bin/env node
// usage.test.mjs — acceptance cases for run cost telemetry: the usage report parser, the price estimate, the
// reader, and what the exporter does with them. One case is one criterion, so a PR's proof can name the exact
// command, and the same file run against the base shows the case failing there.
//
//   node usage.test.mjs                 run every case
//   node usage.test.mjs <case> [...]    run the named cases; an unknown name fails
//   node usage.test.mjs --self-test     every case (L1 G114)
//
// Exit 0 when every case run printed what it expects, 1 otherwise.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = (name) => new URL(name, import.meta.url);
const load = (name) => import(script(name));
const fixture = (name) => readFileSync(fileURLToPath(script(`fixtures/${name}`)), "utf8");

// USD per million tokens, from Anthropic's price list (the same values atelier.defaults.yml ships).
const SONNET = { input: 2, output: 10, cache_read: 0.1 };
const HAIKU = { input: 0.1, output: 0.5, cache_read: 0.01 };

// A ledger of a run that went preflight → build → ready and held, on Amp with a thread, as the CLI would read it.
const S = 1_000_000_000_000_000_000n;
const at = (sec) => String(S + BigInt(sec) * 1_000_000_000n);
const pr = "https://github.com/acme/web/pull/41";
const ledger = () => [
	{ t: "run", run_id: "r-usage", facts: { repo: "acme/web", harness: "amp", conversation: "T-usage" }, ns: at(0) },
	{ t: "stage", name: "preflight", ns: at(0) },
	{ t: "stage", name: "build", ns: at(2) },
	{ t: "decision", stage: "build", decision: "proceed", reason: "", sha: "abc1234", pr, ns: at(100) },
	{ t: "decision", stage: "ready", decision: "hold", reason: "CI not run: draft — every required check skipped (4)", sha: "abc1234", pr, ns: at(200) },
	{ t: "finish", ns: at(200) },
];
const PRICES = { "Sonnet 5.5": SONNET, "Haiku 5.5": HAIKU };
// The run of that ledger with usage on its root and on build (two models) and ready (one), a retry loop having stopped it.
const usages = async () => {
	const { estimateCost, parseUsageReport } = await load("usage.mjs");
	const two = estimateCost(parseUsageReport(fixture("usage-report-two-models.txt")), PRICES);
	const one = estimateCost(parseUsageReport(fixture("usage-report.txt")), PRICES);
	return { root: two, stages: [null, two, one] };
};
const tel = () => load("telemetry.mjs");
const sampleRun = async (usage) => {
	const { buildRun } = await tel();
	const run = buildRun(ledger());
	run.loopEnd = "no-progress";
	if (usage) run.usage = await usage;
	return run;
};
const attr = (sp, k) => { const v = sp.attributes.find((x) => x.key === k)?.value; return v === undefined ? undefined : (v.intValue !== undefined ? Number(v.intValue) : (v.doubleValue ?? v.stringValue)); };
const labels = (p) => Object.fromEntries(p.attributes.map((x) => [x.key, x.value.stringValue ?? x.value.boolValue]));
const exported = async (runPromise) => {
	const run = await runPromise;
	const { toExporter } = await tel();
	const otlp = await import(new URL("../../../../agents/pr-reviewer/scripts/otlp.mjs", import.meta.url));
	const ex = toExporter(run, { ATELIER_OTLP_ENDPOINT: "http://127.0.0.1:1" }, otlp);
	const spans = ex.tracePayload().resourceSpans[0].scopeSpans[0].spans;
	const metrics = ex.metricPayload()?.resourceMetrics[0].scopeMetrics[0].metrics ?? [];
	return { spans, metrics, root: spans.find((x) => x.name === "atelier.run"), stage: (n) => spans.find((x) => x.name === `atelier.stage ${n}`) };
};

const CASES = {
	// The real report of one window, a two-model one, and text that is not a report.
	parse: async () => {
		const { parseUsageReport, estimateCost } = await load("usage.mjs");
		const one = parseUsageReport(fixture("usage-report.txt"));
		const two = parseUsageReport(fixture("usage-report-two-models.txt"));
		const routed = parseUsageReport(fixture("usage-report-two-routings.txt"));
		const routedCost = estimateCost(routed, { "Sonnet 5.5": SONNET });
		return [
			"Sonnet 5.5:18:3498680:7209 cache=3417878 requests=18 | Sonnet 5.5:20:1000000:8000,Haiku 5.5:10:300000:2000 cache=1200000 | null null null | one-model:226:48253721:191682 usd=11.024262",
			[
				`${one.models.map((m) => [m.model, m.requests, m.input, m.output].join(":")).join(",")} cache=${one.cache_read} requests=${one.requests}`,
				"|",
				`${two.models.map((m) => [m.model, m.requests, m.input, m.output].join(":")).join(",")} cache=${two.cache_read}`,
				"|",
				String(parseUsageReport("Usage information is currently unavailable for this thread.")),
				String(parseUsageReport("")),
				String(parseUsageReport(undefined)), "|",
				`one-model:${routed.models.length === 1 ? [routed.models[0].requests, routed.models[0].input, routed.models[0].output].join(":") : `rows=${routed.models.length}`} usd=${Math.round(routedCost.usd * 1e6) / 1e6}`,
			],
		];
	},
	// Uncached input, cache reads, and output priced per model; shared cache reads; no price means no cost.
	price: async () => {
		const { parseUsageReport, estimateCost } = await load("usage.mjs");
		const one = estimateCost(parseUsageReport(fixture("usage-report.txt")), { "Sonnet 5.5": SONNET });
		const two = estimateCost(parseUsageReport(fixture("usage-report-two-models.txt")), { "sonnet 5.5": SONNET, "HAIKU 5.5": HAIKU });
		const partial = estimateCost(parseUsageReport(fixture("usage-report-two-models.txt")), { "Sonnet 5.5": SONNET });
		const none = estimateCost(parseUsageReport(fixture("usage-report.txt")), {});
		const rounded = (n) => Math.round(n * 1e7) / 1e7;
		return [
			// one: (80802*2 + 3417878*0.1 + 7209*10) / 1e6; two: Sonnet 923077 of 1.2M cache reads, Haiku the other 276923
			"0.5754818 575482 | 0.3322306 332231 923077+276923 | null null sonnet:0.3261537 | null",
			[
				rounded(one.usd), one.micro_usd, "|",
				rounded(two.usd), two.micro_usd, two.models.map((m) => m.cache_read).join("+"), "|",
				partial.usd, partial.micro_usd, `sonnet:${rounded(partial.models[0].usd)}`, "|",
				none.usd,
			].map(String),
		];
	},
	// One command per window with the start floored and the end ceiled to the millisecond; failures read as null.
	read: async () => {
		const { readUsage, runCommand } = await load("usage.mjs");
		const calls = [];
		const exec = async (bin, args) => {
			calls.push([bin, ...args]);
			const key = args[args.indexOf("--start") + 1];
			if (args[2] === "T-bad-exit") return { code: 1, stdout: fixture("usage-report.txt") };
			if (args[2] === "T-garbage") return { code: 0, stdout: "not a report" };
			if (args[2] === "T-throws") throw new Error(`boom ${key}`);
			return { code: 0, stdout: fixture("usage-report.txt") };
		};
		const win = [{ key: "a", startNs: 1_700_000_000_123_456_789n, endNs: 1_700_000_000_999_000_001n }];
		const ok = await readUsage({ thread: "T-ok", windows: win, exec, bin: "amp-test" });
		const results = [];
		for (const thread of ["T-bad-exit", "T-garbage", "T-throws"]) results.push(String((await readUsage({ thread, windows: win, exec })).get("a")));
		// A child that ignores SIGTERM and starts a grandchild: the limit still holds and nothing is left running.
		const dir = mkdtempSync(join(tmpdir(), "atelier-usage-kill-"));
		const pidFile = join(dir, "pid");
		const t0 = Date.now();
		const stubborn = await runCommand("sh", ["-c", `trap '' TERM; sleep 30 & echo $! > ${pidFile}; sleep 30`], { timeout: 200 });
		const took = Date.now() - t0;
		await new Promise((r) => setTimeout(r, 100));
		const grandchild = Number(readFileSync(pidFile, "utf8"));
		let alive = true;
		try { process.kill(grandchild, 0); } catch { alive = false; }
		rmSync(dir, { recursive: true, force: true });
		const slow = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeout: 200 });
		const missing = await runCommand(join(dir, "no-such-amp"), []);
		// A report written by amp survives a descendant that left the group and still holds the pipe.
		const escaped = await runCommand("sh", ["-c", "echo report; setsid sleep 3 & exit 0"], { timeout: 2000 });
		return [
			"amp-test threads usage T-ok --details --start 2023-11-14T22:13:20.123Z --end 2023-11-14T22:13:21.000Z | 18 | null null null | timeout-nonzero | stubborn=nonzero fast=yes grandchild-alive=no | missing=nonzero | escaped=report",
			[
				calls[0].join(" "), "|", ok.get("a")?.requests, "|", ...results, "|",
				slow.code !== 0 ? "timeout-nonzero" : `code=${slow.code}`, "|",
				`stubborn=${stubborn.code !== 0 ? "nonzero" : "zero"}`, `fast=${took < 2000 ? "yes" : `no(${took}ms)`}`, `grandchild-alive=${alive ? "yes" : "no"}`, "|",
				`missing=${missing.code !== 0 ? "nonzero" : "zero"}`, "|", `escaped=${escaped.code === 0 && escaped.stdout.trim() === "report" ? "report" : JSON.stringify(escaped)}`,
			].map(String),
		];
	},

	// The exporter: attributes on the stage spans and the root, and both counters, from a run with usage.
	export: async () => {
		const { spans, metrics, root, stage } = await exported(sampleRun(await usages()));
		const last = (name, pick) => {
			const pts = (metrics.find((m) => m.name === name)?.sum.dataPoints ?? []).filter((p) => pick(labels(p)));
			return pts.length ? Number(pts.at(-1).asInt ?? "float") : "none";
		};
		const tok = (model, st, type) => last("atelier.tokens", (l) => l["atelier.usage.model"] === model && l["atelier.stage.name"] === st && l["gen_ai.token.type"] === type);
		const usd = (model, st) => last("atelier.cost.micro_usd", (l) => l["atelier.usage.model"] === model && l["atelier.stage.name"] === st);
		const a = (sp, k) => attr(sp, k);
		// a run longer than a minute gets the 30-second baselines, so a window opening inside it still sees a start
		const series = metrics.find((m) => m.name === "atelier.cost.micro_usd").sum.dataPoints.filter((p) => labels(p)["atelier.stage.name"] === "build" && labels(p)["atelier.usage.model"] === "Sonnet 5.5");
		const zeros = series.filter((p) => Number(p.asInt) === 0).length;
		return [
			"root 1300000/10000/1200000 Sonnet 5.5,Haiku 5.5 usd=0.332231 | build Sonnet 5.5,Haiku 5.5 | ready Sonnet 5.5 | preflight none | tokens build 76923/8000/923077 ready 80802/7209/3417878 haiku-build 23077 | micro build 326154+6077 ready 575482 | outcome-label held loop-end 575482 | baselines>2 | spans=ints",
			[
				"root", `${a(root, "gen_ai.usage.input_tokens")}/${a(root, "gen_ai.usage.output_tokens")}/${a(root, "gen_ai.usage.cache_read.input_tokens")}`, a(root, "atelier.usage.models"), `usd=${a(root, "atelier.cost.usd")}`, "|",
				"build", a(stage("build"), "atelier.usage.models"), "|", "ready", a(stage("ready"), "atelier.usage.models"), "|", "preflight", a(stage("preflight"), "gen_ai.usage.input_tokens") === undefined ? "none" : "has", "|",
				"tokens", "build", `${tok("Sonnet 5.5", "build", "input")}/${tok("Sonnet 5.5", "build", "output")}/${tok("Sonnet 5.5", "build", "cache_read")}`, "ready", `${tok("Sonnet 5.5", "ready", "input")}/${tok("Sonnet 5.5", "ready", "output")}/${tok("Sonnet 5.5", "ready", "cache_read")}`, `haiku-build ${tok("Haiku 5.5", "build", "input")}`, "|",
				"micro", "build", `${usd("Sonnet 5.5", "build")}+${usd("Haiku 5.5", "build")}`, "ready", usd("Sonnet 5.5", "ready"), "|",
				"outcome-label", metrics.find((m) => m.name === "atelier.cost.micro_usd").sum.dataPoints.map(labels).every((l) => l["atelier.run.outcome"] === "held") ? "held" : "mixed",
				"loop-end", last("atelier.cost.micro_usd", (l) => l["atelier.run.loop_end"] === "no-progress" && l["atelier.stage.name"] === "ready" && l["atelier.usage.model"] === "Sonnet 5.5"), "|",
				zeros > 2 ? "baselines>2" : `baselines=${zeros}`, "|",
				`spans=${[...spans.flatMap((sp) => sp.attributes)].filter((x) => /^(gen_ai\.usage\.(input|output|cache_read\.input)_tokens|atelier\.usage\.requests)$/.test(x.key)).every((x) => x.value.intValue !== undefined) ? "ints" : "other"}`,
			].map(String),
		];
	},
	// No usage at all, and a model with no price: unknown is never 0.
	unknown: async () => {
		const none = await exported(sampleRun(null));
		const { estimateCost, parseUsageReport } = await load("usage.mjs");
		const partialCost = estimateCost(parseUsageReport(fixture("usage-report-two-models.txt")), { "Sonnet 5.5": SONNET });
		const priced = await exported(sampleRun({ root: partialCost, stages: [null, partialCost, null] }));
		const usageKeys = (sp) => sp.attributes.map((x) => x.key).filter((k) => /^(gen_ai\.usage\.|atelier\.usage\.|atelier\.cost\.)/.test(k));
		const names = (m) => m.map((x) => x.name).filter((n) => /^atelier\.(tokens|cost\.)/.test(n));
		const part = priced.stage("build");
		return [
			"none: spans=0 metrics=0 | partial: tokens=yes models=Sonnet 5.5,Haiku 5.5 cost=absent haiku-tokens=yes haiku-cost=none sonnet-cost=326154",
			[
				"none:", `spans=${none.spans.flatMap(usageKeys).length}`, `metrics=${names(none.metrics).length}`, "|",
				"partial:", `tokens=${attr(part, "gen_ai.usage.input_tokens") === 1300000 ? "yes" : "no"}`, `models=${attr(part, "atelier.usage.models")}`, `cost=${attr(part, "atelier.cost.usd") === undefined ? "absent" : "present"}`,
				`haiku-tokens=${priced.metrics.find((m) => m.name === "atelier.tokens").sum.dataPoints.some((p) => labels(p)["atelier.usage.model"] === "Haiku 5.5") ? "yes" : "no"}`,
				`haiku-cost=${priced.metrics.find((m) => m.name === "atelier.cost.micro_usd").sum.dataPoints.some((p) => labels(p)["atelier.usage.model"] === "Haiku 5.5") ? "yes" : "none"}`,
				`sonnet-cost=${Number(priced.metrics.find((m) => m.name === "atelier.cost.micro_usd").sum.dataPoints.filter((p) => labels(p)["atelier.usage.model"] === "Sonnet 5.5").at(-1).asInt)}`,
			].map(String),
		];
	},
	// A failing or hanging amp changes nothing about the finished run, its stdout, or its exit code; a repo price replaces the shipped one.
	"never-decides": async () => {
		const dir = mkdtempSync(join(tmpdir(), "atelier-usage-"));
		try {
			const bin = (name, body) => { const f = join(dir, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };
			const calls = join(dir, "calls");
			const fail = bin("amp-fail", `echo called >> ${calls}; echo "boom"; exit 1`);
			const hang = bin("amp-hang", `echo called >> ${calls}; sleep 30`);
			const good = bin("amp-good", `echo called >> ${calls}; cat ${fileURLToPath(script("fixtures/usage-report.txt"))}`);
			const { appendRecord } = await load("telemetry.mjs");
			const finish = (label, extra) => {
				const run = join(dir, `run-${label}`);
				for (const r of ledger().filter((x) => x.t !== "finish")) appendRecord(run, r);
				const env = { ...process.env, ATELIER_OTLP_ENDPOINT: "http://127.0.0.1:9", ATELIER_SMOKE: "", ATELIER_TELEMETRY: "", PR_REVIEWER_TELEMETRY: "", ATELIER_USAGE_TIMEOUT_MS: "400", ...extra };
				const r = spawnSync(process.execPath, [fileURLToPath(script("telemetry.mjs")), "finish", "--run-dir", run, "--outcome", "stopped", "--reason", "x"], { encoding: "utf8", env });
				const sum = JSON.parse(readFileSync(join(run, "telemetry-summary.json"), "utf8"));
				return `exit=${r.status} stdout=${JSON.stringify(r.stdout)} ${sum.outcome} ${sum.stage_reached} ${sum.stages.map((x) => x.name).join(",")} exported=${sum.exported}`;
			};
			const off = finish("off", { ATELIER_USAGE: "off", ATELIER_AMP_BIN: fail });
			const failed = finish("fail", { ATELIER_AMP_BIN: fail });
			const hung = finish("hang", { ATELIER_AMP_BIN: hang });
			const goodRead = finish("good", { ATELIER_AMP_BIN: good });
			const called = readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
			// a repo atelier.yml price replaces the shipped entry for that model only
			const repo = join(dir, "repo");
			mkdirSync(join(repo, ".agents", "aw"), { recursive: true });
			writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), 'version: 1\ntelemetry:\n  pricing:\n    "Sonnet 5.5": { input: 3, output: 15, cache_read: 0.3 }\n');
			const { loadPricing, repoRoot } = await load("usage.mjs");
			const p = await loadPricing(repo);
			// the top level is found from a subdirectory, and an invalid repo file leaves the shipped prices
			spawnSync("git", ["init", "-q", repo]);
			mkdirSync(join(repo, "a", "b"), { recursive: true });
			const top = repoRoot(join(repo, "a", "b")) === realpathSync(repo) ? "top" : `cwd:${repoRoot(join(repo, "a", "b"))}`;
			const outside = repoRoot(dir) === dir ? "cwd" : `other:${repoRoot(dir)}`;
			writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), 'version: 1\ntelemetry:\n  pricing:\n    "Sonnet 5.5": { input: -1, output: 15, cache_read: 0.3 }\n');
			const bad = await loadPricing(repo);
			return [
				"same same same | called>=2 | 3/15/0.3 4/20/0.2 | top cwd | invalid-file=2/10/0.1",
				[
					off === failed ? "same" : `DIFF ${off} <> ${failed}`, off === hung ? "same" : `DIFF ${off} <> ${hung}`, off === goodRead ? "same" : `DIFF ${off} <> ${goodRead}`, "|",
					called >= 2 ? "called>=2" : `called=${called}`, "|",
					`${p["Sonnet 5.5"].input}/${p["Sonnet 5.5"].output}/${p["Sonnet 5.5"].cache_read}`, `${p["Opus 5.5"].input}/${p["Opus 5.5"].output}/${p["Opus 5.5"].cache_read}`, "|",
					top, outside, "|", `invalid-file=${bad["Sonnet 5.5"].input}/${bad["Sonnet 5.5"].output}/${bad["Sonnet 5.5"].cache_read}`,
				],
			];
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	// The shipped prices, and what the schema refuses in a repo's file.
	"pricing-config": async () => {
		const { loadConfig, validate, loadSchema } = await load("config.mjs");
		const { config } = await loadConfig(mkdtempSync(join(tmpdir(), "atelier-nocfg-")));
		const t = config.telemetry.pricing;
		const errs = (pricing) => validate(loadSchema(), { version: 1, telemetry: { pricing } });
		const row = { input: 1, output: 1, cache_read: 1 };
		return [
			"Sonnet 5.5=2/10/0.1 Opus 5.5=4/20/0.2 Fable 5.2=8/40/0.2 | ok=0 negative=1 string=1 unknown-key=1 missing=1",
			[
				...["Sonnet 5.5", "Opus 5.5", "Fable 5.2"].map((m) => `${m}=${t[m].input}/${t[m].output}/${t[m].cache_read}`), "|",
				`ok=${errs({ X: row }).length}`, `negative=${errs({ X: { ...row, input: -1 } }).length ? 1 : 0}`, `string=${errs({ X: { ...row, output: "a" } }).length ? 1 : 0}`,
				`unknown-key=${errs({ X: { ...row, extra: 1 } }).length ? 1 : 0}`, `missing=${errs({ X: { input: 1, output: 1 } }).length ? 1 : 0}`,
			],
		];
	},
	// Valid JSON; the cost panels are in the layout and read only metrics the exporter emits.
	dashboard: async () => {
		const tel = await load("telemetry.mjs");
		const d = JSON.parse(readFileSync(fileURLToPath(script("../dashboards/atelier.json")), "utf8"));
		const emitted = new Set([tel.TOKENS_COUNTER, tel.COST_COUNTER, tel.RUN_COUNTER, tel.MERGED_COUNTER, tel.LOOP_COUNTER, tel.STATE_GAUGE, "atelier.stage.duration", "atelier.wait.duration", "deployment.rollout.state"]);
		const want = { cost_per_pr: tel.COST_COUNTER, cost_by_stage_model: tel.COST_COUNTER, cost_unproductive: tel.COST_COUNTER, cost_loop_end: tel.COST_COUNTER };
		const queryOf = (id) => d.spec.panels[id]?.spec.queries[0].spec.plugin.spec.query ?? "";
		const laidOut = JSON.stringify(d.spec.layouts);
		const unknownNames = ["cost_per_pr", "cost_by_stage_model", "cost_unproductive", "cost_loop_end", "tokens"].map((id) => d.spec.panels[id]).flatMap((p) => p.spec.queries.flatMap((q) => [...q.spec.plugin.spec.query.matchAll(/otel_metric_name="([^"]+)"/g)].map((m) => m[1]))).filter((n) => !emitted.has(n));
		return [
			"present=4 uses-cost=4 laid-out=5 outcome-filter=1 loop-filter=1 unknown-metrics=0",
			[
				`present=${Object.keys(want).filter((id) => d.spec.panels[id]).length}`, `uses-cost=${Object.entries(want).filter(([id, n]) => queryOf(id).includes(`"${n}"`)).length}`,
				`laid-out=${["cost_per_pr", "cost_by_stage_model", "cost_unproductive", "cost_loop_end", "tokens"].filter((id) => laidOut.includes(`#/spec/panels/${id}"`)).length}`,
				`outcome-filter=${queryOf("cost_unproductive").includes('atelier_run_outcome=~"held|failed"') ? 1 : 0}`, `loop-filter=${queryOf("cost_loop_end").includes('atelier_run_loop_end!=""') ? 1 : 0}`,
				`unknown-metrics=${unknownNames.length}${unknownNames.length ? ` (${unknownNames.join(",")})` : ""}`,
			],
		];
	},
	// The docs name only what the exporter emits, carry the per-PR query, and state the source's limits.
	docs: async () => {
		const tel = await load("telemetry.mjs");
		const read = (p) => readFileSync(fileURLToPath(script(p)), "utf8");
		const docs = { rule: read("../rules/telemetry.md"), why: read("../references/telemetry.md"), queries: read("../references/telemetry-queries.md") };
		const { estimateCost, parseUsageReport } = await load("usage.mjs");
		const u = estimateCost(parseUsageReport(fixture("usage-report.txt")), { "Sonnet 5.5": SONNET });
		const emitted = new Set([...Object.keys(tel.usageAttrs(u)), tel.TOKENS_COUNTER, tel.COST_COUNTER, "atelier.usage.model", "gen_ai.token.type"]);
		const named = new Set(Object.values(docs).flatMap((t) => [...t.matchAll(/`((?:gen_ai\.usage\.|atelier\.usage\.|atelier\.cost\.|atelier\.tokens)[A-Za-z0-9_.]*)`/g)].map((m) => m[1].replace(/\.$/, ""))));
		const stray = [...named].filter((n) => !emitted.has(n));
		const missing = [...emitted].filter((n) => !Object.values(docs).some((t) => t.includes(`\`${n}\``)));
		return [
			"stray=0 missing=0 | per-pr=1 sub-agent=1 cache-writes=1 subscription=1 window=1",
			[
				`stray=${stray.length}${stray.length ? ` (${stray.join(",")})` : ""}`, `missing=${missing.length}${missing.length ? ` (${missing.join(",")})` : ""}`, "|",
				`per-pr=${/GROUP BY workflow/.test(docs.queries) && docs.queries.includes("atelier.workflow.id") ? 1 : 0}`,
				`sub-agent=${/sub-agent requests included/.test(docs.queries) && /sub-agent/.test(docs.why) ? 1 : 0}`,
				`cache-writes=${/Cache writes are not separated/.test(docs.queries) ? 1 : 0}`, `subscription=${/subscription-routed request shows `\$0\.00`/.test(docs.queries) ? 1 : 0}`,
				`window=${/run's own window/.test(docs.queries) ? 1 : 0}`,
			],
		];
	},

	// Claude model ids map to the price table's names; anything else stays as it is.
	"claude-model": async () => {
		const { claudeModelName } = await load("usage.mjs");
		const ids = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-4-5-20250929", "claude-sonnet-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-sonnet-4-5-v1:0", "anthropic.claude-sonnet-4-5-20250929-v1:0", "us.anthropic.claude-opus-5-5-v1:0", "claude-sonnet-4-5@20250929", "global.anthropic.claude-sonnet-4-5-20250929-v1:0", "apac.anthropic.claude-sonnet-4-5-20250929-v1:0", "us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-3-5-sonnet-20241022", "gpt-6-sol", "<synthetic>", "", undefined];
		return ["Sonnet 5.5 | Opus 5.5 | Sonnet 4.5 | Sonnet 5 | Haiku 5.5 | Fable 5.2 | Sonnet 4.5 | Sonnet 4.5 | Opus 5.5 | Sonnet 4.5 | Sonnet 4.5 | Sonnet 4.5 | Sonnet 4.5 | claude-3-5-sonnet-20241022 | gpt-6-sol | <synthetic> | unknown | unknown", [ids.map((id) => claudeModelName(id)).join(" | ")]];
	},
	// A session's transcripts into windows: dedupe by message id, sub-agents included, boundaries, torn lines, unsafe ids.
	"claude-transcripts": async () => {
		const { readClaudeUsage } = await load("usage.mjs");
		const dir = mkdtempSync(join(tmpdir(), "atelier-claude-"));
		try {
			const sid = "11111111-2222-4333-8444-555555555555";
			const proj = join(dir, "projects", "-work-repo");
			mkdirSync(join(proj, sid, "subagents", "nested"), { recursive: true });
			const at = (sec) => new Date(Date.UTC(2026, 11, 17, 10, 0, 0) + sec * 1000).toISOString();
			const a = (id, sec, model, u, extra = {}) => JSON.stringify({ type: "assistant", uuid: `u-${id}-${sec}`, timestamp: at(sec), sessionId: sid, requestId: `req-${id}`, message: { id, model, role: "assistant", content: [], usage: u }, ...extra });
			const U = (i, o, r, w) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: r, cache_creation_input_tokens: w });
			const main = [
				a("m1", 5, "claude-sonnet-5-5", U(10, 3, 1000, 200)),            // window A: the first line of a response, 3 output tokens so far
				a("m1", 5, "claude-sonnet-5-5", U(10, 100, 1000, 200)),          // the same response's last line: counted once, with the largest output
				a("m2", 10, "claude-sonnet-5-5", U(20, 50, 2000, 0)),            // exactly the start of window B: B, not A
				a("m3", 15, "claude-haiku-5-5", U(5, 5, 0, 0)),                  // window B, another model
				a("m4", 20, "claude-sonnet-5-5", U(1, 1, 1, 1)),                 // exactly the end of window B: outside
				a("m5", 12, "<synthetic>", U(9, 9, 9, 9)),                       // synthetic: skipped
				JSON.stringify({ type: "user", timestamp: at(12), message: { role: "user", content: "hi", usage: U(7, 7, 7, 7) } }), // not an assistant record
				'{"type":"assistant","timestamp":"' + at(11) + '","message":{"id":"torn","model":"claude-sonnet-5-5","usage":{"input_tok', // torn last line
			].join("\n");
			writeFileSync(join(proj, `${sid}.jsonl`), main);
			writeFileSync(join(proj, sid, "subagents", "agent-aaa.jsonl"), a("s1", 6, "claude-sonnet-5-5", U(3, 30, 300, 0), { isSidechain: true, agentId: "aaa" }) + "\n");
			writeFileSync(join(proj, sid, "subagents", "nested", "agent-bbb.jsonl"), a("s2", 11, "claude-sonnet-5-5", U(4, 40, 400, 0), { isSidechain: true, agentId: "bbb" }) + "\n");
			writeFileSync(join(proj, sid, "subagents", "agent-aaa.meta.json"), JSON.stringify({ agentType: "general-purpose" }));
			const win = (key, from, to) => ({ key, startNs: BigInt(Date.parse(at(from))) * 1_000_000n, endNs: BigInt(Date.parse(at(to))) * 1_000_000n });
			const r = readClaudeUsage({ sessionId: sid, configDir: dir, windows: [win("A", 0, 10), win("B", 10, 20), win("empty", 100, 200)] });
			const show = (k) => { const x = r.get(k); return x ? `${x.requests}req/cache=${x.cache_read}/${x.models.map((m) => `${m.model}:${m.requests}:${m.input}:${m.output}`).join(",")}` : "null"; };
			const capped = readClaudeUsage({ sessionId: sid, configDir: dir, windows: [win("A", 0, 10)], maxBytes: 100 });
			const sizes = [join(proj, `${sid}.jsonl`), join(proj, sid, "subagents", "agent-aaa.jsonl"), join(proj, sid, "subagents", "nested", "agent-bbb.jsonl")].map((f) => statSync(f).size);
			const eachUnder = Math.max(...sizes) + 1; // every file is under this alone, the three together are not
			const setCapped = readClaudeUsage({ sessionId: sid, configDir: dir, windows: [win("A", 0, 10)], maxBytes: eachUnder });
			const setFits = readClaudeUsage({ sessionId: sid, configDir: dir, windows: [win("A", 0, 10)], maxBytes: sizes.reduce((a, b) => a + b, 0) });
			const none = readClaudeUsage({ sessionId: "99999999-0000-4000-8000-000000000000", configDir: dir, windows: [win("A", 0, 10)] });
			const unsafe = readClaudeUsage({ sessionId: "../../etc/passwd", configDir: dir, windows: [win("A", 0, 10)] });
			const missingDir = readClaudeUsage({ sessionId: sid, configDir: join(dir, "nope"), windows: [win("A", 0, 10)] });
			return [
				"A 2req/cache=1300/Sonnet 5.5:2:1513:130 | B 3req/cache=2400/Sonnet 5.5:2:2424:90,Haiku 5.5:1:5:5 | empty null | no-transcript null unsafe null missing-dir null too-big null set-over-cap null set-fits ok",
				["A", show("A"), "|", "B", show("B"), "|", "empty", show("empty"), "|", "no-transcript", String(none.get("A")), "unsafe", String(unsafe.get("A")), "missing-dir", String(missingDir.get("A")), "too-big", String(capped.get("A")), "set-over-cap", String(setCapped.get("A")), "set-fits", setFits.get("A") ? "ok" : "null"],
			];
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	// collectUsage on a claude-code run: priced like Amp's, an unpriced model without cost, off switch, unreadable dir, Amp unchanged.
	"claude-collect": async () => {
		const { collectUsage } = await load("usage.mjs");
		const { buildRun } = await load("telemetry.mjs");
		const dir = mkdtempSync(join(tmpdir(), "atelier-claude-collect-"));
		try {
			const sid = "22222222-3333-4444-8555-666666666666";
			const proj = join(dir, "projects", "-work-repo");
			mkdirSync(proj, { recursive: true });
			const at = (sec) => new Date(Number(BigInt(S) / 1_000_000n) + sec * 1000).toISOString();
			const a = (id, sec, model, i, o, r, w) => JSON.stringify({ type: "assistant", timestamp: at(sec), message: { id, model, usage: { input_tokens: i, output_tokens: o, cache_read_input_tokens: r, cache_creation_input_tokens: w } } });
			writeFileSync(join(proj, `${sid}.jsonl`), [
				a("b1", 10, "claude-sonnet-5-5", 100, 1000, 900_000, 100_000), // build (2s..100s): 1,000,100 input (100 + 900,000 cache reads + 100,000 cache writes)
				a("b2", 20, "claude-sonnet-4-5-20250929", 1000, 10, 0, 0),     // build: a model with no price
				a("r1", 150, "claude-sonnet-5-5", 10, 100, 0, 0),              // ready (100s..200s)
			].join("\n") + "\n");
			const facts = (extra) => ({ repo: "acme/web", harness: "claude-code", usage_session: sid, ...extra });
			const run = (f) => buildRun(ledger().map((r) => (r.t === "run" ? { ...r, facts: f } : r)));
			const prices = { "Sonnet 5.5": SONNET };
			const env = { CLAUDE_CONFIG_DIR: dir };
			const u = await collectUsage(run(facts()), { env, pricing: prices });
			const off = await collectUsage(run(facts()), { env: { ...env, ATELIER_USAGE: "off" }, pricing: prices });
			const noDir = await collectUsage(run(facts()), { env: { CLAUDE_CONFIG_DIR: join(dir, "nope") }, pricing: prices });
			const noSession = await collectUsage(run(facts({ usage_session: undefined })), { env, pricing: prices });
			const codex = await collectUsage(run(facts({ harness: "codex" })), { env, pricing: prices });
			const amp = await collectUsage(run({ repo: "acme/web", harness: "amp", conversation: "T-x" }), { env, pricing: prices, exec: async () => ({ code: 0, stdout: fixture("usage-report.txt") }) });
			const round = (n) => Math.round(n * 1e6) / 1e6;
			// per-model cache reads are used as given: a cache-heavy Sonnet beside a cold Haiku is not smeared by input share
			const { estimateCost } = await load("usage.mjs");
			const given = estimateCost({ models: [{ model: "Sonnet 5.5", requests: 1, input: 1_000_000, output: 0, cache_read: 1_000_000 }, { model: "Haiku 5.5", requests: 1, input: 1_000_000, output: 0, cache_read: 0 }], cache_read: 1_000_000, requests: 2 }, { "Sonnet 5.5": SONNET, "Haiku 5.5": HAIKU });
			const build = u.stages[1];
			return [
				"stages preflight=null build=2req(Sonnet 5.5,Sonnet 4.5) build-cost=null sonnet-cost=0.3002 ready=Sonnet 5.5/0.00102 root-cost=null | off=null no-dir=null no-session=null codex=null | amp=18req | given: sonnet-cache=1000000 haiku-cache=0 usd=0.2",
				[
					"stages", `preflight=${u.stages[0]}`, `build=${build.requests}req(${build.models.map((m) => m.model).join(",")})`, `build-cost=${build.usd}`,
					`sonnet-cost=${round(build.models[0].usd)}`, `ready=${u.stages[2].models.map((m) => m.model).join(",")}/${round(u.stages[2].usd)}`, `root-cost=${u.root.usd}`, "|",
					`off=${off}`, `no-dir=${noDir}`, `no-session=${noSession}`, `codex=${codex}`, "|", `amp=${amp.root.requests}req`, "|",
					"given:", `sonnet-cache=${given.models[0].cache_read}`, `haiku-cache=${given.models[1].cache_read}`, `usd=${round(given.usd)}`,
				],
			];
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	// Claude Code's session id is kept as a usage fact, and the conversation id and trace link are untouched.
	"claude-session": async () => {
		const { hostFacts } = await load("telemetry.mjs");
		const base = { PATH: process.env.PATH, ATELIER_SMOKE: "1" };
		const cc = hostFacts({ ...base, CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "sess-1" });
		const ccNoId = hostFacts({ ...base, CLAUDECODE: "1" });
		const amp = hostFacts({ ...base, AMP_THREAD_ID: "T-1", CLAUDE_CODE_SESSION_ID: "stale" });
		const codex = hostFacts({ ...base, CODEX_THREAD_ID: "c-1", CLAUDE_CODE_SESSION_ID: "stale" });
		return [
			"cc: harness=claude-code usage_session=sess-1 conversation=none | no-id: usage_session=none | amp: conversation=T-1 usage_session=none | codex: conversation=c-1 usage_session=none",
			[
				"cc:", `harness=${cc.harness}`, `usage_session=${cc.usage_session}`, `conversation=${cc.conversation ?? "none"}`, "|",
				"no-id:", `usage_session=${ccNoId.usage_session ?? "none"}`, "|",
				"amp:", `conversation=${amp.conversation}`, `usage_session=${amp.usage_session ?? "none"}`, "|",
				"codex:", `conversation=${codex.conversation}`, `usage_session=${codex.usage_session ?? "none"}`,
			],
		];
	},
	// The docs name the transcript source and state its limits.
	"claude-docs": async () => {
		const read = (p) => readFileSync(fileURLToPath(script(p)), "utf8");
		const docs = { rule: read("../rules/telemetry.md"), why: read("../references/telemetry.md"), queries: read("../references/telemetry-queries.md") };
		const all = Object.values(docs).join("\n");
		const has = (re) => (re.test(all) ? 1 : 0);
		return [
			"transcripts=1 session-var=1 clear=1 writes=1 retention=1 format=1 codex=1 amp-still=1 lower-bound=1",
			[
				`transcripts=${has(/~\/\.claude\/projects|<config>\/projects|CLAUDE_CONFIG_DIR/)}`, `session-var=${has(/CLAUDE_CODE_SESSION_ID/)}`, `clear=${has(/\/clear/)}`,
				`writes=${has(/cache writes are priced as ordinary input|cache writes[^.\n]*ordinary input/i)}`, `retention=${has(/retention|deletes? (a |its )?(session|transcript)/i)}`,
				`format=${has(/format is internal|internal format/i)}`, `codex=${has(/Codex[^.\n]*(no usage|exports? no usage|no usage attribute)/i)}`,
				`amp-still=${has(/amp threads usage/)}`, `lower-bound=${has(/lower bound/i)}`,
			],
		];
	},
};

const names = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const selected = process.argv.includes("--self-test") || !names.length ? Object.keys(CASES) : names;
let failed = 0;
for (const name of selected) {
	let line;
	try {
		if (!CASES[name]) throw new Error(`no such case; the cases are ${Object.keys(CASES).join(", ")}`);
		const [expected, got] = await CASES[name]();
		line = got.join(" ") === expected ? `ok   ${name}` : `FAIL ${name}: expected "${expected}", got "${got.join(" ")}"`;
	} catch (e) {
		line = `FAIL ${name}: ${String(e.message).split("\n")[0].slice(0, 200)}`;
	}
	if (line.startsWith("FAIL")) failed++;
	console.log(line);
}
console.log(`usage acceptance: ${selected.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
