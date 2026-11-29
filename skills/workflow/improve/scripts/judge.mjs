#!/usr/bin/env node
// improve verdict rule. Deterministic: the agent measures, this script decides whether the INTENDED effect happened.
// deployment-verify's decide.mjs stays the regression authority; this one judges the improvement.
//
//   node judge.mjs < input.json     → one JSON line {verdict, effect_pct, band_pct, reason}
//   node judge.mjs --self-test      → runs the built-in cases, exit 1 on any mismatch
//
// input.json: {"direction":"down|up","baseline":{"value","n","stddev","buckets"?},"after":{"value","n","stddev"?,"buckets"?},
//   A window may instead give "samples":[the stat per sub-window] with "n" (total requests); value, stddev and
//   buckets are then derived here (value is the mean unless given).
//              "min_effect_pct"?,"min_n"?,"k"?}
//   direction down = lower is better (latency, error rate); up = higher is better.
//   effect_pct is signed so that positive always means "moved the intended way".
// Exit code: 0 CONFIRMED, 10 NEUTRAL, 11 INSUFFICIENT_DATA, 20 REGRESSED, 2 bad input.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULTS = { min_effect_pct: 10, min_n: 30, k: 2 };
const EXIT = { CONFIRMED: 0, NEUTRAL: 10, INSUFFICIENT_DATA: 11, REGRESSED: 20 };
const round = (x) => Math.round(x * 10) / 10;

/** A window given as `samples` (the stat per sub-window) is summarised here, so no caller does the arithmetic by hand. */
export function summarise(w) {
	if (!w || !Array.isArray(w.samples)) return w;
	const xs = w.samples;
	if (xs.length < 2 || !xs.every(Number.isFinite)) throw new Error("samples needs at least 2 numbers");
	const mean = xs.reduce((a, x) => a + x, 0) / xs.length;
	const sd = Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1));
	return { ...w, value: Number.isFinite(w.value) ? w.value : mean, stddev: sd, buckets: xs.length };
}

export function judge(input) {
	const t = { ...DEFAULTS, ...pick(input, ["min_effect_pct", "min_n", "k"]) };
	const { direction } = input;
	const baseline = summarise(input.baseline);
	const after = summarise(input.after);
	if (direction !== "down" && direction !== "up") throw new Error("direction must be down or up");
	for (const [name, s] of [["baseline", baseline], ["after", after]]) {
		if (!s || !Number.isFinite(s.value) || !Number.isFinite(s.n)) throw new Error(`${name}.value and ${name}.n must be numbers`);
	}

	// One window bucketed and the other a bare per-request stddev would compare a level's noise with a request's: refuse it.
	const bucketed = (w) => Number.isInteger(w.buckets) && w.buckets >= 2;
	if (Number.isFinite(baseline.stddev) && Number.isFinite(after.stddev) && bucketed(baseline) !== bucketed(after)) throw new Error("baseline and after must both give samples (or both a bare stddev), not one of each");

	if (bucketed(after) && !bucketed(baseline)) throw new Error("the after-window gives samples but the baseline has none: re-run validate to store the baseline as samples");

	if (baseline.n < t.min_n) return { verdict: "INSUFFICIENT_DATA", effect_pct: null, band_pct: null, reason: `baseline n ${baseline.n} < ${t.min_n}` };
	if (after.n < t.min_n) return { verdict: "INSUFFICIENT_DATA", effect_pct: null, band_pct: null, reason: `after n ${after.n} < ${t.min_n}` };

	// Positive = moved the intended way. A zero baseline has no ratio: any move off zero is a full-size effect.
	let effect;
	if (baseline.value === 0) {
		effect = after.value === 0 ? 0 : after.value > 0 === (direction === "up") ? 100 : -100;
	} else {
		const change = ((after.value - baseline.value) / Math.abs(baseline.value)) * 100;
		effect = direction === "down" ? -change : change;
	}
	// The band is the larger of the configured minimum and k standard errors of the difference between the windows.
	// A window that reports `buckets` (the stat per sub-window) contributes stddev/√buckets: the noise in its LEVEL.
	// Without `buckets`, stddev is taken as given and only the baseline's counts (the conservative legacy reading).
	const se = (s) => (!Number.isFinite(s?.stddev) ? null : Number.isInteger(s.buckets) && s.buckets >= 2 ? s.stddev / Math.sqrt(s.buckets) : s.stddev);
	const seBase = se(baseline);
	const seAfter = se(after) ?? (Number.isInteger(baseline.buckets) && baseline.buckets >= 2 ? seBase : 0);
	const noise = baseline.value !== 0 && seBase !== null ? ((t.k * Math.hypot(seBase, seAfter)) / Math.abs(baseline.value)) * 100 : 0;
	const band = Math.max(t.min_effect_pct, noise);
	const why = `${effect >= 0 ? "+" : ""}${round(effect)} % toward ${direction === "down" ? "lower" : "higher"} vs a ${round(band)} % band`;

	if (effect > 0 && effect >= band) return { verdict: "CONFIRMED", effect_pct: round(effect), band_pct: round(band), reason: why };
	if (effect < 0 && effect <= -band) return { verdict: "REGRESSED", effect_pct: round(effect), band_pct: round(band), reason: why };
	return { verdict: "NEUTRAL", effect_pct: round(effect), band_pct: round(band), reason: why };
}

function pick(o, keys) {
	return Object.fromEntries(keys.filter((k) => Number.isFinite(o?.[k])).map((k) => [k, o[k]]));
}

const CASES = [
	["p95 drops 40 %", { direction: "down", baseline: { value: 500, n: 400, stddev: 40 }, after: { value: 300, n: 380 } }, "CONFIRMED"],
	["p95 drops 5 %: inside the 10 % floor", { direction: "down", baseline: { value: 500, n: 400, stddev: 10 }, after: { value: 475, n: 380 } }, "NEUTRAL"],
	["p95 drops 15 % but baseline is noisy (k·σ = 30 %)", { direction: "down", baseline: { value: 500, n: 400, stddev: 75 }, after: { value: 425, n: 380 } }, "NEUTRAL"],
	["p95 rises 25 % when lower was the goal", { direction: "down", baseline: { value: 500, n: 400, stddev: 20 }, after: { value: 625, n: 380 } }, "REGRESSED"],
	["throughput up 30 %: higher is the goal", { direction: "up", baseline: { value: 100, n: 400, stddev: 5 }, after: { value: 130, n: 380 } }, "CONFIRMED"],
	["throughput down 30 % when higher was the goal", { direction: "up", baseline: { value: 100, n: 400, stddev: 5 }, after: { value: 70, n: 380 } }, "REGRESSED"],
	["thin after window", { direction: "down", baseline: { value: 500, n: 400, stddev: 20 }, after: { value: 100, n: 5 } }, "INSUFFICIENT_DATA"],
	["thin baseline window", { direction: "down", baseline: { value: 500, n: 3, stddev: 20 }, after: { value: 100, n: 400 } }, "INSUFFICIENT_DATA"],
	["error rate 0 → 0", { direction: "down", baseline: { value: 0, n: 400 }, after: { value: 0, n: 400 } }, "NEUTRAL"],
	["error rate 0 → 2 % when lower was the goal", { direction: "down", baseline: { value: 0, n: 400 }, after: { value: 2, n: 400 } }, "REGRESSED"],
	["15 % drop with 24 hourly buckets, bucket stddev 75: level noise is 15 %/√24, so it is real", { direction: "down", baseline: { value: 500, n: 960, stddev: 75, buckets: 24 }, after: { value: 425, n: 950, stddev: 75, buckets: 24 } }, "CONFIRMED"],
	["the same drop with no bucket count stays inside the conservative legacy band", { direction: "down", baseline: { value: 500, n: 960, stddev: 75 }, after: { value: 425, n: 950 } }, "NEUTRAL"],
	["samples: the script derives mean, stddev and buckets (same verdict as the explicit form)", { direction: "down", baseline: { n: 960, samples: [440, 560, 500, 380, 620, 500, 470, 530, 410, 590, 500, 500] }, after: { n: 950, samples: [370, 480, 425, 330, 530, 425, 400, 450, 350, 500, 425, 425] } }, "CONFIRMED"],
	["samples: a single sub-window is refused, never guessed", { direction: "down", baseline: { n: 100, samples: [500] }, after: { n: 100, value: 1 } }, "THROWS"],
	["one window as samples and the other as a bare stddev is refused", { direction: "down", baseline: { n: 100, samples: [500, 520, 480, 510] }, after: { n: 100, value: 400, stddev: 300 } }, "THROWS"],
	["a sampled after-window against a baseline with no samples is refused (no noise band to judge by)", { direction: "down", baseline: { value: 500, n: 960 }, after: { n: 950, samples: [330, 520, 380, 470, 350, 500] } }, "THROWS"],
	["min_effect_pct 0 and a metric that did not move is NEUTRAL, never CONFIRMED", { direction: "down", min_effect_pct: 0, baseline: { value: 500, n: 400 }, after: { value: 500, n: 380 } }, "NEUTRAL"],
	["custom min_effect_pct 3 accepts a 5 % drop", { direction: "down", min_effect_pct: 3, baseline: { value: 500, n: 400, stddev: 1 }, after: { value: 475, n: 380 } }, "CONFIRMED"],
];

function selfTest() {
	let failed = 0;
	for (const [name, input, expected] of CASES) {
		if (expected === "THROWS") {
			let threw = false;
			try { judge(input); } catch { threw = true; }
			if (!threw) failed++;
			console.log(`${threw ? "ok  " : "FAIL"} ${name}`);
			continue;
		}
		const { verdict, reason } = judge(input);
		const ok = verdict === expected;
		if (!ok) failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${verdict} (${reason})${ok ? "" : ` — expected ${expected}`}`);
	}
	let threw = false;
	try {
		judge({ direction: "sideways", baseline: { value: 1, n: 1 }, after: { value: 1, n: 1 } });
	} catch {
		threw = true;
	}
	if (!threw) failed++;
	console.log(`${threw ? "ok  " : "FAIL"} bad direction is refused`);
	const total = CASES.length + 1;
	console.log(failed ? `${failed}/${total} failed` : `${total}/${total} passed`);
	process.exit(failed ? 1 : 0);
}

function main() {
	if (process.argv[2] === "--self-test") return selfTest();
	try {
		const result = judge(JSON.parse(readFileSync(0, "utf8")));
		console.log(JSON.stringify(result));
		process.exit(EXIT[result.verdict]);
	} catch (error) {
		console.error(`judge.mjs: ${error.message}`);
		process.exit(2);
	}
}

const self = (() => {
	try {
		return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
	} catch {
		return false;
	}
})();
if (self) main();
