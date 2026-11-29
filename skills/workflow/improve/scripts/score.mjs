#!/usr/bin/env node
// improve scoring. Deterministic: five scores rank the queue; a separate rule decides AUTO vs HUMAN.
// The composite only ranks. It never grants autonomy on its own, because a sum lets high impact hide high risk.
//
//   node score.mjs < input.json     → one JSON line {composite, eligibility, reason}
//   node score.mjs --self-test      → runs the built-in cases, exit 1 on any mismatch
//
// input.json: {"scores":{"evidence","impact","confidence","risk","reversibility"},   // each 0–5
//              "risk_class":"critical|data|api|config|ui|other",
//              "autonomy"?:{"min_composite","floors":{<score>:n},"min_streak"},       // unset = always HUMAN
//              "streak"?:n,                                                           // confirmed approvals for this risk class
//              "weights"?:{<score>:n}}
// Exit code: 0 AUTO, 10 HUMAN, 2 bad input.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SCORE_KEYS = ["evidence", "impact", "confidence", "risk", "reversibility"];
export const DEFAULT_WEIGHTS = { evidence: 2, impact: 1, confidence: 1, risk: 1, reversibility: 1 };
export const NEVER_AUTO = ["critical", "data"];
const EXIT = { AUTO: 0, HUMAN: 10 };

export function score(input) {
	const { scores, risk_class: riskClass, autonomy } = input;
	if (!scores) throw new Error("scores missing");
	for (const k of SCORE_KEYS) {
		if (!Number.isFinite(scores[k]) || scores[k] < 0 || scores[k] > 5) throw new Error(`scores.${k} must be a number 0–5`);
	}
	if (typeof riskClass !== "string") throw new Error("risk_class missing");
	const w = { ...DEFAULT_WEIGHTS, ...(input.weights || {}) };
	const composite = SCORE_KEYS.reduce((sum, k) => sum + scores[k] * w[k], 0);

	const human = (reason) => ({ composite, eligibility: "HUMAN", reason });
	if (!autonomy) return human("autonomy not configured");
	if (NEVER_AUTO.includes(riskClass)) return human(`risk class ${riskClass} is never AUTO`);
	for (const [k, floor] of Object.entries(autonomy.floors || {})) {
		if (!SCORE_KEYS.includes(k)) throw new Error(`autonomy.floors.${k} is not a score`);
		if (scores[k] < floor) return human(`${k} ${scores[k]} < floor ${floor}`);
	}
	if (Number.isFinite(autonomy.min_composite) && composite < autonomy.min_composite) {
		return human(`composite ${composite} < ${autonomy.min_composite}`);
	}
	const streak = Number.isFinite(input.streak) ? input.streak : 0;
	const need = Number.isFinite(autonomy.min_streak) ? autonomy.min_streak : Infinity;
	if (streak < need) return human(`${riskClass} streak ${streak} < ${need}`);
	return { composite, eligibility: "AUTO", reason: `composite ${composite}, every floor met, ${riskClass} streak ${streak} ≥ ${need}` };
}

const HIGH = { evidence: 5, impact: 5, confidence: 5, risk: 5, reversibility: 5 };
const AUTONOMY = { min_composite: 20, floors: { evidence: 3, risk: 3 }, min_streak: 5 };

const CASES = [
	["autonomy unset is always HUMAN, however high", { scores: HIGH, risk_class: "ui" }, "HUMAN"],
	["all met: AUTO", { scores: HIGH, risk_class: "ui", autonomy: AUTONOMY, streak: 5 }, "AUTO"],
	["a high composite cannot hide a low risk score", { scores: { ...HIGH, risk: 1 }, risk_class: "ui", autonomy: AUTONOMY, streak: 9 }, "HUMAN"],
	["a high composite cannot hide a low evidence score", { scores: { ...HIGH, evidence: 2 }, risk_class: "ui", autonomy: AUTONOMY, streak: 9 }, "HUMAN"],
	["critical is never AUTO", { scores: HIGH, risk_class: "critical", autonomy: AUTONOMY, streak: 99 }, "HUMAN"],
	["data is never AUTO", { scores: HIGH, risk_class: "data", autonomy: AUTONOMY, streak: 99 }, "HUMAN"],
	["streak short of min_streak", { scores: HIGH, risk_class: "api", autonomy: AUTONOMY, streak: 4 }, "HUMAN"],
	["composite under the bar with floors met", { scores: { evidence: 3, impact: 1, confidence: 1, risk: 3, reversibility: 1 }, risk_class: "ui", autonomy: AUTONOMY, streak: 9 }, "HUMAN"],
	["no streak given counts as zero", { scores: HIGH, risk_class: "ui", autonomy: AUTONOMY }, "HUMAN"],
];

function selfTest() {
	let failed = 0;
	for (const [name, input, expected] of CASES) {
		const { eligibility, reason } = score(input);
		const ok = eligibility === expected;
		if (!ok) failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${eligibility} (${reason})${ok ? "" : ` — expected ${expected}`}`);
	}
	const checks = [
		["composite weights evidence double", score({ scores: { evidence: 5, impact: 0, confidence: 0, risk: 0, reversibility: 0 }, risk_class: "ui" }).composite === 10],
		["a score out of range is refused", (() => { try { score({ scores: { ...HIGH, risk: 9 }, risk_class: "ui" }); return false; } catch { return true; } })()],
		["a floor on an unknown score is refused", (() => { try { score({ scores: HIGH, risk_class: "ui", autonomy: { floors: { vibes: 1 } } }); return false; } catch { return true; } })()],
	];
	for (const [name, ok] of checks) {
		if (!ok) failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
	}
	const total = CASES.length + checks.length;
	console.log(failed ? `${failed}/${total} failed` : `${total}/${total} passed`);
	process.exit(failed ? 1 : 0);
}

function main() {
	if (process.argv[2] === "--self-test") return selfTest();
	try {
		const result = score(JSON.parse(readFileSync(0, "utf8")));
		console.log(JSON.stringify(result));
		process.exit(EXIT[result.eligibility]);
	} catch (error) {
		console.error(`score.mjs: ${error.message}`);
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
