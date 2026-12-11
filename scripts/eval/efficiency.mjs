#!/usr/bin/env node
// @ts-check
/**
 * efficiency.mjs — did a skill change make a case cheaper or faster without losing quality?
 *
 * Reads two `claude plugin eval --json` result documents (before and after a change) and prints,
 * per case and arm, the mean score, turns, cost, and duration of each, with the delta.
 * A case whose cost or turns rose by more than the tolerance while its score did not rise gets a
 * `FLAG` line: the change made it more expensive and bought nothing.
 *
 * Rules:
 *   - A `partial: true` document (cost ceiling, interrupt, auth failure) is refused, exit 1:
 *     its unstarted runs would read as a saving.
 *   - Runs with a non-null `error` (API error, timeout) or an `aborted` object (mock abort) count toward score, but not
 *     turns, cost, or duration: they end early and cheap, so averaging them in hides a cost rise.
 *     A case-arm whose errored-run count differs between before and after prints a warning.
 *   - Runs with `skippedPaidGraders` count toward score, turns, and duration, but not cost:
 *     their judge cost was never spent, so their cost is not comparable.
 *   - Pin `--model` and `--judge-model` to the same values on both runs. The result document
 *     records no model pins the script can compare, so it cannot check them; it only warns, never
 *     refuses, on a `claudeVersion` change.
 *
 * Usage:
 *   node scripts/eval/efficiency.mjs <before.json> <after.json> [--tolerance 0.1] [--strict]
 *   node scripts/eval/efficiency.mjs --self-test
 *
 * Exit: 0 compared (flags are printed, not failed, unless --strict); 1 a FLAG under --strict,
 * or an input refused (partial); 2 bad arguments or unreadable input.
 */

import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ARMS = ["with", "without"];
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Per case and arm: mean score, turns, cost, duration, and how many runs fed each.
 * @param {any} doc a plugin-eval result document
 * @returns {Map<string, Record<string, {runs:number, errors:number, score:number|null, turns:number|null, cost:number|null, costRuns:number, duration:number|null}>>}
 */
export function summarize(doc) {
  if (doc?.partial === true) throw new RefusedError(`partial result (${doc.partialReason ?? "no reason given"}): unstarted runs would read as a saving`);
  if (!Array.isArray(doc?.cases)) throw new Error("not a plugin-eval result: no cases[]");
  const out = new Map();
  for (const c of doc.cases) {
    const arms = {};
    for (const arm of ARMS) {
      const runs = c.arms?.[arm];
      if (!Array.isArray(runs) || runs.length === 0) continue;
      const ok = runs.filter((r) => !r.error && !r.aborted);
      const paid = ok.filter((r) => !r.skippedPaidGraders);
      const pick = (rs, k) => rs.map((r) => num(r[k])).filter((v) => v !== null);
      arms[arm] = {
        runs: runs.length,
        errors: runs.length - ok.length,
        score: mean(pick(runs, "score")),
        turns: mean(pick(ok, "turns")),
        cost: mean(pick(paid, "costUsd")),
        costRuns: paid.length,
        duration: mean(pick(ok, "durationSeconds")),
      };
    }
    out.set(c.name, arms);
  }
  return out;
}

export class RefusedError extends Error {}

const rel = (b, a) => (b === null || a === null ? null : b === 0 ? (a === 0 ? 0 : Infinity) : (a - b) / b);

/**
 * @param {any} before
 * @param {any} after
 * @param {{tolerance?: number}} [opts]
 * @returns {{rows: any[], flags: string[], warnings: string[]}}
 */
export function compare(before, after, { tolerance = 0.1 } = {}) {
  const b = summarize(before);
  const a = summarize(after);
  const warnings = [];
  if (before.claudeVersion && after.claudeVersion && before.claudeVersion !== after.claudeVersion) {
    warnings.push(`claudeVersion differs (${before.claudeVersion} → ${after.claudeVersion}): a harness change can move cost on its own`);
  }
  const rows = [];
  const flags = [];
  for (const name of [...new Set([...b.keys(), ...a.keys()])].sort()) {
    if (!b.has(name) || !a.has(name)) {
      warnings.push(`${name}: only in ${b.has(name) ? "before" : "after"}`);
      continue;
    }
    for (const arm of ARMS) {
      const x = b.get(name)[arm];
      const y = a.get(name)[arm];
      if (!x || !y) continue;
      if (x.errors !== y.errors) warnings.push(`${name} [${arm}]: errored runs ${x.errors} → ${y.errors}`);
      const row = { case: name, arm, before: x, after: y,
        dScore: x.score === null || y.score === null ? null : y.score - x.score,
        rTurns: rel(x.turns, y.turns), rCost: rel(x.cost, y.cost), rDuration: rel(x.duration, y.duration) };
      rows.push(row);
      // An epsilon, so exactly +10% at tolerance 0.1 is not a rise: 1.1 / 1 − 1 is 0.10000000000000009 in floats.
      const over = (r) => r !== null && r > tolerance + 1e-9;
      const costlier = [];
      if (over(row.rCost)) costlier.push(`cost ${pct(row.rCost)}`);
      if (over(row.rTurns)) costlier.push(`turns ${pct(row.rTurns)}`);
      if (costlier.length && !(row.dScore !== null && row.dScore > 0)) {
        flags.push(`FLAG ${name} [${arm}]: ${costlier.join(", ")} with score ${signed(row.dScore, 2)}`);
      }
    }
  }
  return { rows, flags, warnings };
}

const pct = (r) => (r === null ? "n/a" : r === Infinity ? "+∞%" : `${r >= 0 ? "+" : ""}${Math.round(r * 100)}%`);
const signed = (v, d) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(d)}`);
const fmt = (v, d) => (v === null ? "n/a" : v.toFixed(d));

/** @param {ReturnType<typeof compare>} result */
export function render({ rows, flags, warnings }) {
  const lines = ["| Case | Arm | Score | Turns | Cost (USD) | Duration (s) |", "| --- | --- | --- | --- | --- | --- |"];
  for (const r of rows) {
    const cell = (k, d, rk) => `${fmt(r.before[k], d)} → ${fmt(r.after[k], d)} (${rk === "dScore" ? signed(r.dScore, 2) : pct(r[rk])})`;
    lines.push(`| ${r.case} | ${r.arm} | ${cell("score", 2, "dScore")} | ${cell("turns", 1, "rTurns")} | ${cell("cost", 3, "rCost")} | ${cell("duration", 0, "rDuration")} |`);
  }
  for (const w of warnings) lines.push(`WARN ${w}`);
  lines.push(...flags);
  lines.push(`EFFICIENCY: ${rows.length} case-arm(s) compared, ${flags.length} flagged`);
  return lines.join("\n");
}

function selfTest() {
  let fail = 0;
  const t = (name, ok) => { console.log(`${ok ? "✓" : "✗"} ${name}`); if (!ok) fail++; };
  const run = (o) => ({ score: 1, turns: 10, costUsd: 1, judgeCostUsd: 0, durationSeconds: 60, error: null, skippedPaidGraders: false, ...o });
  const doc = (cases, extra = {}) => ({ partial: false, claudeVersion: "2.5.0", cases: cases.map(([name, w, wo]) => ({ name, arms: { with: w, ...(wo ? { without: wo } : {}) } })), ...extra });

  const base = doc([["c", [run({}), run({})]]]);
  const flagged = (after, opts) => compare(base, after, opts).flags;

  t("cost up 50% at the same score is flagged", flagged(doc([["c", [run({ costUsd: 1.5 }), run({ costUsd: 1.5 })]]])).length === 1);
  t("turns up 50% at the same score is flagged", /turns \+50%/.test(flagged(doc([["c", [run({ turns: 15 }), run({ turns: 15 })]]]))[0] ?? ""));
  t("cost up 50% with the score down is flagged", flagged(doc([["c", [run({ costUsd: 1.5, score: 0.5 }), run({ costUsd: 1.5 })]]])).length === 1);
  t("cost up 50% with the score up is not flagged", compare(doc([["c", [run({ score: 0.5 })]]]), doc([["c", [run({ costUsd: 1.5 })]]])).flags.length === 0);
  t("cheaper at the same score is not flagged", flagged(doc([["c", [run({ costUsd: 0.5 }), run({ costUsd: 0.5 })]]])).length === 0);
  t("a rise inside the tolerance is not flagged", flagged(doc([["c", [run({ costUsd: 1.05 }), run({ costUsd: 1.05 })]]])).length === 0);
  t("the tolerance boundary is exclusive: +10% at 0.1 is not flagged, +11% is",
    flagged(doc([["c", [run({ costUsd: 1.1 })]]]), { tolerance: 0.1 }).length === 0
    && flagged(doc([["c", [run({ costUsd: 1.11 })]]]), { tolerance: 0.1 }).length === 1);
  // Mean over two runs: one skipped-judge run at $0.10 would pull the mean to $0.55 and hide a $1 → $1.50 rise.
  const skip = compare(base, doc([["c", [run({ costUsd: 1.5 }), run({ costUsd: 0.1, skippedPaidGraders: true })]]]));
  t("a skippedPaidGraders run is left out of cost", skip.rows[0].after.cost === 1.5 && skip.rows[0].after.costRuns === 1 && skip.flags.length === 1);
  t("a skippedPaidGraders run still counts toward turns", skip.rows[0].after.runs === 2);
  // Mean over two runs: one errored run at $0.05 would pull the mean to $0.78 and hide a $1 → $1.50 rise.
  const errored = compare(base, doc([["c", [run({ costUsd: 1.5 }), run({ costUsd: 0.05, score: 0, error: "API error" })]]]));
  t("an errored run is left out of cost, so the rise is flagged", errored.rows[0].after.cost === 1.5 && errored.flags.length === 1);
  t("a change in the errored-run count is warned", errored.warnings.includes("c [with]: errored runs 0 → 1"));
  // plugin-eval leaves `error` null on a mock abort and sets `aborted`; that run must be left out too.
  const aborted = compare(base, doc([["c", [run({ costUsd: 1.5 }), run({ costUsd: 0.05, score: 0, aborted: { reason: "mock" } })]]]));
  t("an aborted run is left out of cost, so the rise is flagged", aborted.rows[0].after.cost === 1.5 && aborted.flags.length === 1);
  let refused = null;
  try { compare(doc([["c", [run({})]]], { partial: true, partialReason: "cost_ceiling" }), base); } catch (e) { refused = e; }
  t("a partial document is refused with its reason", refused instanceof RefusedError && /cost_ceiling/.test(refused.message));
  t("arms are compared separately", compare(doc([["c", [run({})], [run({})]]]), doc([["c", [run({})], [run({ costUsd: 3 })]]])).flags[0]?.includes("[without]") === true);
  t("a case in one document only is a warning, not a row",
    (() => { const r = compare(base, doc([["c", [run({})]], ["d", [run({})]]])); return r.rows.length === 1 && r.warnings.some((w) => /d: only in after/.test(w)); })());
  t("a claudeVersion change is warned", compare(base, doc([["c", [run({})]]], { claudeVersion: "2.6.0" })).warnings.some((w) => /claudeVersion/.test(w)));
  t("zero before-cost rising to non-zero is flagged", compare(doc([["c", [run({ costUsd: 0 })]]]), doc([["c", [run({ costUsd: 0.2 })]]])).flags.length === 1);
  const text = render(compare(base, doc([["c", [run({ costUsd: 1.5 })]]])));
  t("render names the flagged case and ends with the summary line", /^FLAG c \[with\]: cost \+50% with score \+0\.00$/m.test(text) && /EFFICIENCY: 1 case-arm\(s\) compared, 1 flagged$/.test(text));

  console.log(fail ? `efficiency self-test: ${fail} FAILED` : "efficiency self-test: PASS");
  process.exit(fail ? 1 : 0);
}

function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
  const files = argv.filter((x, i) => !x.startsWith("--") && argv[i - 1] !== "--tolerance");
  const ti = argv.indexOf("--tolerance");
  const tolerance = ti >= 0 ? Number(argv[ti + 1]) : 0.1;
  if (files.length !== 2 || !Number.isFinite(tolerance) || tolerance < 0) {
    console.error("usage: efficiency.mjs <before.json> <after.json> [--tolerance 0.1] [--strict]");
    process.exit(2);
  }
  let docs;
  try {
    docs = files.map((f) => JSON.parse(readFileSync(f, "utf8")));
  } catch (e) {
    console.error(`efficiency.mjs: ${e.message}`);
    process.exit(2);
  }
  try {
    const result = compare(docs[0], docs[1], { tolerance });
    console.log(render(result));
    process.exit(argv.includes("--strict") && result.flags.length ? 1 : 0);
  } catch (e) {
    console.error(`efficiency.mjs: refused — ${e.message}`);
    process.exit(e instanceof RefusedError ? 1 : 2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main(process.argv.slice(2));
