#!/usr/bin/env node
// Seeded Monte Carlo of judge.mjs against known ground truth: does the verdict rule see an effect that is there
// and stay quiet when there is none? The numbers it prints are the evidence behind judge's defaults.
//
//   node simulate.mjs              → the table, then PASS or FAIL against the gates; exit 1 on FAIL
//   node simulate.mjs --json       → the same rows as JSON
//
// Model: a window is split into hourly buckets; the stat in each bucket is the true level times (1 + noise),
// noise ~ N(0, bucket_noise). A window is summarised as {value: mean of buckets, stddev: stddev of buckets, buckets}.
// "Truth" is the relative change of the true level between the windows; direction is down (lower is better).

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { judge } from "./judge.mjs";

// mulberry32: a small seeded generator, so a run is reproducible and a gate cannot flake.
function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const normal = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

function window(r, level, noise, buckets, perBucketN) {
	const xs = Array.from({ length: buckets }, () => level * (1 + noise * normal(r)));
	const mean = xs.reduce((s, x) => s + x, 0) / buckets;
	const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (buckets - 1));
	return { value: mean, stddev: sd, buckets, n: buckets * perBucketN };
}

/** Fractions of CONFIRMED / REGRESSED / NEUTRAL / INSUFFICIENT_DATA over `trials` simulated before/after pairs. */
export function rates({ truth, noise, buckets = 24, perBucketN = 40, trials = 4000, seed = 7, cfg = {} }) {
	const r = rng(seed);
	const out = { CONFIRMED: 0, REGRESSED: 0, NEUTRAL: 0, INSUFFICIENT_DATA: 0 };
	for (let i = 0; i < trials; i++) {
		const baseline = window(r, 500, noise, buckets, perBucketN);
		const after = window(r, 500 * (1 - truth), noise, buckets, perBucketN); // truth 0.25 = a true 25 % drop
		out[judge({ direction: "down", baseline, after, ...cfg }).verdict]++;
	}
	for (const k of Object.keys(out)) out[k] /= trials;
	return out;
}

// [name, params, metric, comparison, limit]. A gate on "wrong" calls: a CONFIRMED when there is no effect, or any
// non-CONFIRMED when the effect is well past the floor.
export const GATES = [
	["no effect, 5 % bucket noise → false CONFIRMED", { truth: 0, noise: 0.05 }, "CONFIRMED", "<=", 0.05],
	["no effect, 15 % bucket noise → false CONFIRMED", { truth: 0, noise: 0.15 }, "CONFIRMED", "<=", 0.05],
	["no effect, 30 % bucket noise → false CONFIRMED", { truth: 0, noise: 0.3 }, "CONFIRMED", "<=", 0.05],
	["no effect, 15 % bucket noise → false REGRESSED", { truth: 0, noise: 0.15 }, "REGRESSED", "<=", 0.05],
	["a true 5 % drop (under the 10 % floor) → CONFIRMED", { truth: 0.05, noise: 0.05 }, "CONFIRMED", "<=", 0.15],
	["a true 25 % drop, 5 % noise → CONFIRMED", { truth: 0.25, noise: 0.05 }, "CONFIRMED", ">=", 0.8],
	["a true 25 % drop, 15 % noise → CONFIRMED", { truth: 0.25, noise: 0.15 }, "CONFIRMED", ">=", 0.8],
	["a true 40 % drop, 30 % noise → CONFIRMED", { truth: 0.4, noise: 0.3 }, "CONFIRMED", ">=", 0.8],
	["a true 25 % rise (a regression), 15 % noise → REGRESSED", { truth: -0.25, noise: 0.15 }, "REGRESSED", ">=", 0.8],
];

function run() {
	const rows = GATES.map(([name, params, metric, cmp, limit]) => {
		const got = rates(params)[metric];
		const pass = cmp === "<=" ? got <= limit : got >= limit;
		return { name, metric, got, cmp, limit, pass };
	});
	if (process.argv.includes("--json")) {
		console.log(JSON.stringify(rows, null, 2));
	} else {
		for (const r of rows) console.log(`${r.pass ? "ok  " : "FAIL"} ${r.name}: ${(r.got * 100).toFixed(1)} % (want ${r.cmp} ${(r.limit * 100).toFixed(0)} %)`);
	}
	const failed = rows.filter((r) => !r.pass).length;
	console.log(failed ? `FAIL ${failed}/${rows.length} gates` : `PASS ${rows.length}/${rows.length} gates`);
	process.exit(failed ? 1 : 0);
}

const self = (() => {
	try {
		return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
	} catch {
		return false;
	}
})();
if (self) run();
