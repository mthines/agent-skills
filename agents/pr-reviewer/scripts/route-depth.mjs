#!/usr/bin/env node
// @ts-check
// route-depth.mjs — Phase C depth routing. `routeDepth(i)` is pure: it takes scalar inputs that
// prepare-review.mjs gathers and returns a tier (deep | standard | quick) with the reasons.
// `budgetFor()` turns that tier into the finders, scope, topology, and tool-call budget a run uses.
// agents/pr-reviewer/rules/depth-routing.md states the rules; this file executes them. Change both together.
//
// Order of decisions: the quick override, the size exclusion, the deep triggers (any fires -> deep),
// the standard row, otherwise quick; then the capability cap (diff-only caps deep at standard).

import { readFileSync } from "node:fs";

/** @typedef {{delta: "major"|"minor"|"patch"|string, usageSites: number}} SemverDelta */
/** @typedef {{traffic_band?: string, change?: string}} ChangedSymbol */
/**
 * `zeroDelta` is accepted for forward compatibility with prepare-review.mjs's
 * context shape, but is NOT a routing input — a zero authored delta is Step
 * 0.8's short-circuit, decided BEFORE Phase C is ever reached
 * (depth-routing.md § Zero-delta: "downgrades cost; it never predicts a
 * clean pass" is a statement about what still runs, not a fourth tier this
 * function owns).
 * On a re-run `band` is this push's band and `prBand` the whole PR's, which only explains the decision in `why[]`.
 * @typedef {{
 *   firstRun?: boolean, full?: boolean,
 *   cumDeltaLines?: number, incrRunsSinceFull?: number, priorDeepRecorded?: boolean,
 *   highStakesFiles?: string[], propagation?: boolean, band?: string,
 *   semverDeltas?: SemverDelta[], symbols?: ChangedSymbol[],
 *   deltaLines?: number, newFiles?: number, prLines?: number,
 *   deltaShapes?: string[], deltaRiskyShapes?: string[],
 *   sameSymbolOverlap?: boolean, threadOverlap?: number,
 *   depthCapability?: string,
 *   zeroDelta?: boolean,
 *   prBand?: string,
 * }} RouteDepthInput
 * @typedef {{tier: "deep"|"standard"|"quick", triggers: string[],
 *   override: "quick"|null, sizeExcluded: boolean, capApplied: boolean,
 *   sizeScaled: boolean, deltaScaled: boolean, waived: string[], why: string[]}} RouteDepthResult
 */

export const FULL_REFRESH_DELTA = 150;
export const FULL_REFRESH_RUNS = 3;
/** D4's threshold scales with the PR (depth-routing.md § The deep-lens refresh): a fraction of the
 *  PR's changed lines, never below FULL_REFRESH_DELTA and never above MAX_REFRESH_DELTA. */
export const REFRESH_PR_FRACTION = 0.5;
export const MAX_REFRESH_DELTA = 500;
/** What a failed or untrusted cumulative-churn compare reports: over every threshold `refreshDeltaFor`
 *  can return, so "assume over, run deep" holds however large the PR is. */
export const CHURN_OVER_THRESHOLD = MAX_REFRESH_DELTA + 1;

/** @param {number|undefined} prLines the PR's changed lines; unknown or non-positive gives the floor. */
export function refreshDeltaFor(prLines) {
  const n = Number(prLines);
  if (!Number.isFinite(n) || n <= 0) return FULL_REFRESH_DELTA;
  return Math.max(FULL_REFRESH_DELTA, Math.min(Math.ceil(REFRESH_PR_FRACTION * n), MAX_REFRESH_DELTA));
}

/** The deep triggers, in order (D3 is retired) — the checklist depth-routing.md enumerates rather than
 *  packing into one table cell (the shape lesson: a 13-clause cell gets
 *  scanned until something matches and the tail clauses get missed). */
export const TRIGGERS = [
  "D1", "D2", "D4", "D5", "D6", "D7", "D8", "D9", "D10", "D11", "D12", "D13",
];

const SIZE_EXCLUDED_SHAPES = new Set(["docs-only", "test-only", "generated"]);

/** Size scaling (depth-routing.md § Size scaling): on a first run, a PR at or under SMALL_PR_LINES
 *  changed lines that fires no risk trigger is excused from the history and size triggers (D1, D6,
 *  D12, D13), and routes `quick` at or under TINY_PR_LINES and `standard` above. */
export const SMALL_PR_LINES = 400;
export const TINY_PR_LINES = 30;
/** Delta scaling (depth-routing.md § Delta scaling): on a re-review of a PR over BIG_PR_LINES changed
 *  lines whose only deep triggers are the size triggers (D12, D13), a push at or under BIG_PUSH_LINES is
 *  reviewed as a delta at `standard`; an unknown PR size is never scaled. */
export const BIG_PR_LINES = SMALL_PR_LINES;
export const BIG_PUSH_LINES = 400;
/** The triggers that measure risk; a small PR firing any of them still routes deep. */
const RISK_TRIGGERS = new Set(["D2", "D4", "D5", "D7", "D8", "D9", "D10", "D11"]);

/**
 * The size exclusion: shapes are a non-empty subset drawn EXCLUSIVELY from
 * {docs-only, test-only, generated}, and band == none.
 * @param {string[]} deltaShapes @param {string} band
 */
function isSizeExcluded(deltaShapes, band) {
  if (band !== "none") return false;
  if (!deltaShapes || deltaShapes.length === 0) return false;
  return deltaShapes.every((s) => SIZE_EXCLUDED_SHAPES.has(s));
}

/** @param {RouteDepthInput} i @returns {RouteDepthResult} */
export function routeDepth(i) {
  const band = i.band ?? "none";
  const threadOverlap = i.threadOverlap ?? 0;
  const deltaShapes = i.deltaShapes ?? [];
  const deltaRiskyShapes = i.deltaRiskyShapes ?? [];
  const semverDeltas = i.semverDeltas ?? [];
  const symbols = i.symbols ?? [];
  const highStakesFiles = i.highStakesFiles ?? [];
  const deltaLines = i.deltaLines ?? 0;
  const newFiles = i.newFiles ?? 0;
  const cumDeltaLines = i.cumDeltaLines ?? 0;
  const incrRunsSinceFull = i.incrRunsSinceFull ?? 0;

  /** @type {string[]} */
  const why = [];
  if (i.prBand && i.prBand !== band) why.push(`blast radius scoped to this push: band=${band} (whole PR: ${i.prBand})`);

  // 1. The quick override — before the table, "whatever the table would say".
  if (threadOverlap >= 0.8 && band === "none") {
    why.push(`quick override: THREAD_OVERLAP=${threadOverlap} >= 0.8 and band=none`);
    return { tier: "quick", triggers: [], override: "quick", sizeExcluded: false, capApplied: false, sizeScaled: false, deltaScaled: false, waived: [], why };
  }

  // 2. The size exclusion — computed before the deep checklist so D12/D13
  // and the standard row's size band can both consult it.
  const sizeExcluded = isSizeExcluded(deltaShapes, band);
  if (sizeExcluded) why.push(`size exclusion: shapes=[${deltaShapes.join(",")}] band=none — D12/D13 and the standard size band are waived`);

  // 3. D1-D13 — ANY fires -> deep.
  /** @type {string[]} */
  const triggers = [];
  if (i.firstRun) triggers.push("D1");
  if (i.full) triggers.push("D2");
  if (cumDeltaLines > refreshDeltaFor(i.prLines)) triggers.push("D4");
  if (incrRunsSinceFull >= FULL_REFRESH_RUNS) triggers.push("D5");
  if (i.priorDeepRecorded === false) triggers.push("D6");
  if (highStakesFiles.length > 0) triggers.push("D7");
  if (i.propagation) triggers.push("D8");
  if (band === "medium" || band === "high") triggers.push("D9");
  if (semverDeltas.some((d) => d.delta === "major")) triggers.push("D10");
  if (symbols.some((s) => s.traffic_band === "high" && (s.change === "signature" || s.change === "removed"))) triggers.push("D11");
  if (!sizeExcluded && deltaLines > 100) triggers.push("D12");
  if (!sizeExcluded && newFiles > 0) triggers.push("D13");

  // Size scaling: a small PR with no risk trigger is excused from D1/D6/D12/D13. First runs only — there
  // DELTA_LINES is the whole PR; on a re-run it is one push, which says nothing about the PR's size.
  const sizeScaled = !!i.firstRun && deltaLines <= SMALL_PR_LINES
    && !triggers.some((t) => RISK_TRIGGERS.has(t));
  /** @type {string[]} */
  let waived = [];
  if (sizeScaled) {
    why.push(`size scaling: DELTA_LINES(${deltaLines}) <= ${SMALL_PR_LINES} and no risk trigger — waived ${triggers.join(", ")}`);
    waived = [...triggers];
    triggers.length = 0;
  }

  // Delta scaling: a re-review of a big PR whose only deep triggers are the size triggers reviews the
  // delta. Every other trigger (risk, refresh counters, a missing prior deep pass) still routes deep,
  // and `sizeScaled` stays false: it means "a whole-PR review at a lighter tier" and renders mode `full`.
  const deltaScaled = !sizeScaled && !i.firstRun && i.priorDeepRecorded === true
    && Number(i.prLines) > BIG_PR_LINES && deltaLines <= BIG_PUSH_LINES
    && triggers.length > 0 && triggers.every((t) => t === "D12" || t === "D13");
  if (deltaScaled) {
    why.push(`delta scaling: PR(${i.prLines}) > ${BIG_PR_LINES}, DELTA_LINES(${deltaLines}) <= ${BIG_PUSH_LINES}, prior deep pass recorded, no risk trigger — waived ${triggers.join(", ")}`);
    waived = [...triggers];
    triggers.length = 0;
  }

  if (triggers.length > 0) {
    why.push(`deep triggers: ${triggers.join(", ")}`);
    let tier = /** @type {"deep"|"standard"} */ ("deep");
    let capApplied = false;
    if (i.depthCapability === "diff-only") {
      tier = "standard";
      capApplied = true;
      why.push("capability cap: DEPTH_CAPABILITY=diff-only caps deep -> standard");
    }
    return { tier, triggers, override: null, sizeExcluded, capApplied, sizeScaled: false, deltaScaled: false, waived: [], why };
  }

  // 4. The standard row — five OR-conditions, any one fires.
  const usedSemverDelta = semverDeltas.find((d) => d.usageSites >= 1);
  // A size-scaled run reviews the whole PR, so its standard band starts above TINY_PR_LINES.
  // A delta-scaled run waived a trigger that measures something no other row does (D13's new file), so its
  // floor is 0: a tiny or empty push that adds a file keeps `standard`'s consumer-impact and standards finders.
  const bandFloor = sizeScaled ? TINY_PR_LINES + 1 : deltaScaled ? 0 : 11;
  const bandCeiling = sizeScaled ? SMALL_PR_LINES : deltaScaled ? BIG_PUSH_LINES : 100;
  // On a scaled run the size band replaces deep, so a size-excluded shape keeps it (and its standards finder).
  const inSizeBand = (sizeScaled || !sizeExcluded) && deltaLines >= bandFloor && deltaLines <= bandCeiling;
  if (deltaRiskyShapes.length > 0) why.push(`standard: DELTA_RISKY_SHAPES=[${deltaRiskyShapes.join(",")}]`);
  if (band === "low") why.push("standard: blast_radius.band=low");
  if (usedSemverDelta) why.push(`standard: semver_delta=${usedSemverDelta.delta} with ${usedSemverDelta.usageSites} usage site(s)`);
  if (i.sameSymbolOverlap) why.push("standard: overlaps[].kind=same-symbol");
  if (inSizeBand) why.push(`standard: ${bandFloor} <= DELTA_LINES(${deltaLines}) <= ${bandCeiling}`);

  if (deltaRiskyShapes.length > 0 || band === "low" || usedSemverDelta || i.sameSymbolOverlap || inSizeBand) {
    return { tier: "standard", triggers: [], override: null, sizeExcluded, capApplied: false, sizeScaled, deltaScaled, waived, why };
  }

  // 5. Otherwise -> quick.
  why.push("otherwise: no row above matched");
  return { tier: "quick", triggers: [], override: null, sizeExcluded, capApplied: false, sizeScaled, deltaScaled, waived, why };
}

/* --------------------------------- the budget --------------------------------- */

/** The base tool-call budget per changed-file band; a ceiling, not a target. */
export const TOOL_CALL_BANDS = Object.freeze([
  { maxFiles: 10, calls: 60 },
  { maxFiles: 30, calls: 120 },
  { maxFiles: Infinity, calls: 200 },
]);
/** Each lens past the first three adds this many calls (select-lenses.mjs has no count cap). */
export const LENS_CALLS = 10;
const LENSES_IN_BAND = 3;
/** Run modes that review the whole PR; only these send the intent finder to its own worker. */
const WHOLE_PR_MODES = new Set(["full"]);

/** @param {number} changedFiles @returns {number} the base call budget for that many files */
export function toolCallBand(changedFiles) {
  const band = TOOL_CALL_BANDS.find((b) => changedFiles <= b.maxFiles);
  return (band ?? TOOL_CALL_BANDS[TOOL_CALL_BANDS.length - 1]).calls;
}

/**
 * @typedef {{ tier: "deep"|"standard"|"quick", runMode?: string, depthCapability?: string,
 *   changedFiles?: number, lensCount?: number }} BudgetInput
 * @typedef {{
 *   finders: {correctness: boolean, intent: boolean, quality: boolean, "consumer-impact": boolean, dependency: boolean, standards: boolean},
 *   finderScope: {"consumer-impact": "none"|"delta"|"all", standards: "none"|"delta"|"all"},
 *   topology: "in-context"|"hybrid", lean: boolean, impactImage: boolean, toolCalls: number|null,
 *   capabilityNotes: string[] }} Budget
 */

/**
 * The work a routed tier buys. `hybrid` means the caller runs the intent and other-finders workers
 * before dispatching the reviewer (pr-review SKILL.md § Step 2); only a deep or standard review of
 * the whole PR earns it. `quick` is lean: one context, no consumer-impact, dependency, or standards
 * finder, and no impact image.
 * @param {BudgetInput} i @returns {Budget}
 */
export function budgetFor(i) {
  const tier = i.tier;
  const notQuick = tier === "deep" || tier === "standard";
  /** @type {string[]} */
  const capabilityNotes = [];
  let consumerImpact = notQuick;
  if (consumerImpact && i.depthCapability === "diff-only") {
    consumerImpact = false;
    capabilityNotes.push("consumer-impact deactivated: DEPTH_CAPABILITY=diff-only (finder-consumer-impact.md excludes diff-only)");
  }
  const scope = tier === "deep" ? "all" : tier === "standard" ? "delta" : "none";
  const files = Number(i.changedFiles);
  return {
    finders: { correctness: true, intent: true, quality: true, "consumer-impact": consumerImpact, dependency: notQuick, standards: notQuick },
    finderScope: { "consumer-impact": consumerImpact ? scope : "none", standards: scope },
    topology: notQuick && WHOLE_PR_MODES.has(String(i.runMode ?? "full")) ? "hybrid" : "in-context",
    lean: tier === "quick",
    impactImage: tier !== "quick",
    toolCalls: Number.isFinite(files) && files >= 0
      ? Math.round(toolCallBand(files) * (tier === "deep" ? 1.5 : 1)) + LENS_CALLS * Math.max(0, (i.lensCount ?? 0) - LENSES_IN_BAND)
      : null,
    capabilityNotes,
  };
}

/* --------------------------------- self-test --------------------------------- */

function selfTest() {
  /** @type {string[]} */
  const fails = [];
  let total = 0;
  const check = (/** @type {string} */ name, /** @type {boolean} */ ok) => { total++; if (!ok) fails.push(name); };

  const path = new URL("../../../scripts/eval/fixtures/route-depth/cases.json", import.meta.url);
  /** @type {{id: string, inputs: RouteDepthInput, expected: string, expectedDeltaScaled?: boolean}[]} */
  let cases;
  try {
    cases = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.log(`✗ route-depth self-test: could not read fixtures — ${/** @type {Error} */ (e).message}`);
    process.exit(1);
  }
  for (const c of cases) {
    const r = routeDepth(c.inputs);
    const okScaled = c.expectedDeltaScaled === undefined || r.deltaScaled === c.expectedDeltaScaled;
    check(`${c.id}: expected ${c.expected}${c.expectedDeltaScaled !== undefined ? ` deltaScaled=${c.expectedDeltaScaled}` : ""}, got ${r.tier} deltaScaled=${r.deltaScaled} (${r.why.join(" | ")})`,
      r.tier === c.expected && okScaled);
  }

  check("the refresh constants match depth-routing.md",
    FULL_REFRESH_DELTA === 150 && FULL_REFRESH_RUNS === 3 && !TRIGGERS.includes("D3") && TRIGGERS.length === 12
    && refreshDeltaFor(undefined) === 150 && refreshDeltaFor(563) === 282 && refreshDeltaFor(5000) === 500
    && CHURN_OVER_THRESHOLD > MAX_REFRESH_DELTA);
  const capped = routeDepth({ firstRun: true, deltaLines: 500, depthCapability: "diff-only" });
  check("the capability cap downgrades a deep diff-only run to standard", capped.tier === "standard" && capped.capApplied === true);
  {
    const base = { priorDeepRecorded: true, incrRunsSinceFull: 0, deltaLines: 20 };
    const scoped = routeDepth({ ...base, band: "none", prBand: "high" });
    check("prBand explains a push-scoped band and never routes on its own",
      !scoped.triggers.includes("D9") && scoped.why.some((w) => w.includes("band=none (whole PR: high)")));
  }

  const q = budgetFor({ tier: "quick", changedFiles: 4 });
  check("quick is lean, in-context, and runs only the three core finders",
    q.lean && q.topology === "in-context" && !q.impactImage && !q.finders["consumer-impact"] && !q.finders.dependency
    && !q.finders.standards && q.finderScope.standards === "none" && q.toolCalls === 60);
  const st = budgetFor({ tier: "standard", runMode: "full", changedFiles: 12 });
  check("standard on a full review is hybrid with delta-scoped consumer-impact and standards",
    st.topology === "hybrid" && st.finders["consumer-impact"] && st.finderScope["consumer-impact"] === "delta"
    && st.finderScope.standards === "delta" && st.toolCalls === 120);
  const dp = budgetFor({ tier: "deep", runMode: "full", changedFiles: 40, lensCount: 5 });
  check("deep widens scope to all and grows the budget by half plus each lens past three",
    dp.finderScope.standards === "all" && dp.finderScope["consumer-impact"] === "all" && dp.toolCalls === 300 + 2 * LENS_CALLS);
  check("an incremental re-review runs the intent finder in-context", budgetFor({ tier: "standard", runMode: "incremental" }).topology === "in-context");
  const diffOnly = budgetFor({ tier: "deep", runMode: "full", depthCapability: "diff-only" });
  check("diff-only turns consumer-impact off and says why",
    !diffOnly.finders["consumer-impact"] && diffOnly.finderScope["consumer-impact"] === "none" && diffOnly.capabilityNotes.length === 1);
  check("an unknown file count leaves the tool-call budget unset", budgetFor({ tier: "standard" }).toolCalls === null);

  if (fails.length) {
    for (const f of fails) console.log(`✗ ${f}`);
    console.log(`✗ route-depth self-test: ${total - fails.length}/${total} passed`);
    process.exit(1);
  }
  console.log(`✓ route-depth self-test: ${total}/${total} passed`);
}

const isEntryPoint = process.argv[1] && process.argv[1].endsWith("route-depth.mjs");
if (isEntryPoint && process.argv.includes("--self-test")) {
  selfTest();
}
