#!/usr/bin/env node
// @ts-check
/**
 * finalize.mjs — CLI + orchestration for the deterministic half of the
 * pr-reviewer pipeline's post-judgment steps (R6, D5, D18).
 *
 * Pipeline: dedupe -> agreement-promotion -> per-candidate threshold dispose
 * (clear/defer/drop) -> memory suppression (on cleared findings only) ->
 * line-validity pre-flight (retarget/drop) -> placement (inline/deferred) ->
 * gates -> verdict -> payload.
 *
 * The finalize/*.mjs modules are a PURE CORE (D18): no I/O, clock, or env.
 * Only this file's CLI `main()` layer does I/O (reading --context/--judgments,
 * spawning renderers, writing the write plan / findings bus). Every fixture
 * used by `--replay-fixtures` carries its own `render.at` timestamp, so no
 * live-clock injection is needed for byte-determinism.
 *
 * SCOPE NOTE (documented honestly, not silently dropped):
 * AC-10 (this file's own --self-test) and AC-19 (the findings-bus writer) are
 * implemented and green. AC-11 (`--replay-fixtures`, byte-identical replay
 * against the report-body / inline-comment fixtures) is now implemented below
 * and gets 8/9 fixtures byte-identical + validate-report-shape.mjs-conformant
 * — the 9th (deep.expected.md) is a documented, evidenced fixture-internal
 * inconsistency this pipeline cannot honestly reproduce; see
 * `runReplayFixtures()`'s own `KNOWN_FIXTURE_DEFECTS` comment and
 * `.agent/{branch}/checks.yaml`'s AC-11 entry (status: unsatisfiable, with
 * evidence). AC-13 (the dash0hq/dash0#20230 shadow-report comparison) is a
 * separate deliverable — see the plan's Progress Log.
 */

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, rmSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

import { dedupe, markAgreementPromoted, semanticDedupe } from "./finalize/dedupe.mjs";
import { resolveThreshold, reviewConfigOptions, dispose, deferFloor, recomputeFinal, CLAIM_PREFIXES } from "./finalize/thresholds.mjs";
import { applySuppression } from "./finalize/suppression.mjs";
import { validateLine } from "./finalize/line-validity.mjs";
import { place } from "./finalize/placement.mjs";
import { computeGates, gate6, incompletePhrase } from "./finalize/gates.mjs";
import {
  buildReportPayload, buildQualitySummary,
  toFindingBullet, toAdvisoryFinding, toOpenThreadBullet, toInlineCommentPayload,
  buildOptimalityCard,
} from "./finalize/payload.mjs";
import { renderComment } from "./render-comment.mjs";
import { resolveFixLinks, applyFixLinks } from "./finalize/fix-links.mjs";
import { TITLE_MAX, PROSE_MAX, UNVERIFIED_MAX, EVIDENCE_REFS_MAX, SHA7, sentenceCount, worklistCounts } from "./comment-spine.mjs";
import { toFindingsBusRecords } from "./finalize/findings-bus.mjs";
import { buildWritePlan } from "./finalize/write-plan.mjs";
import { buildCoverage, buildImpact } from "./finalize/reach.mjs";
import { scratchRoot } from "./prepare-review.mjs";
import { MARKER_RE, buildFingerprint, extractFingerprint } from "./fingerprint.mjs";
import { appendRecord, finishRun, readLedger, stepStartAttrs, modelSteps, LENS_ORIGINS, ALLOWED_SPAN_KEY, lensItems as exportedLensItems } from "./review-telemetry.mjs";
import { LENS_DIR, GATED_LENSES } from "./select-lenses.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FINALIZE_SELF_TESTS = [
  "finalize/dedupe.mjs", "finalize/thresholds.mjs", "finalize/suppression.mjs",
  "finalize/placement.mjs", "finalize/line-validity.mjs", "finalize/gates.mjs",
  "finalize/payload.mjs", "finalize/findings-bus.mjs", "finalize/write-plan.mjs",
  "finalize/fix-links.mjs", "finalize/reach.mjs",
];

// render-report.mjs's SHA7 check requires RUN.sha/RUN.prior_sha to be EXACTLY 7 lowercase hex
// chars. prepare-review.mjs's `headSha` (and a judgment's own `head_sha`, and any caller-supplied
// `--sha`) is real-world length (a full 40-char GitHub SHA, or already-abbreviated) — this is the
// one normalization point every source funnels through, so a live run never has to hand-truncate
// before calling finalize.mjs. A value that is not hex-shaped (e.g. the "unknown" placeholder) is
// left untouched: truncating a non-sha string would silently manufacture a fake-looking sha rather
// than surfacing that no real sha was ever supplied.
/** @param {string} raw @returns {string} */
export function sha7(raw) {
  if (typeof raw !== "string") return raw;
  const lower = raw.toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(lower) ? lower.slice(0, 7) : raw;
}

// render-report.mjs requires RUN.at unconditionally (an ISO-8601 UTC timestamp). prepare-review.mjs
// never sets it — `at` names the moment the REPORT rendered, which finalize.mjs, not prepare, is
// the one to know. The clock read stays at this CLI I/O boundary (`main()` below), never inside
// `finalizeReview()` itself (D18's pure core) — `now` is injectable so the self-test stays
// deterministic without a live-clock dependency, exactly as `--replay-fixtures`'s fixtures already
// avoid it by carrying their own `render.at`.
/** @param {any} context @param {string} [now] @returns {any} */
export function withRenderAt(context, now = new Date().toISOString()) {
  if (context?.render?.at) return context;
  return { ...context, render: { ...(context?.render || {}), at: now } };
}

/**
 * D5/AC-11 real gap (arm B's first live A/B run, `ab/B/20230/1/meta.json`): prepare-review.mjs
 * deliberately strips `files[].patch` from the context by default (D5's "the context is an
 * INDEX, not an ARCHIVE") — the full per-file patch text lives instead in the `paths.files` /
 * `filesPath` sidecar (pr-files.json, one JSON object per line). finalizeReview()'s line-validity
 * pre-flight reads `f.patch` straight off `context.files` and has no other way to anchor a
 * candidate's line — against a real (non-`--inline-payloads`) context every candidate came back
 * anchorless, which a hand run had to work around by hand-copying the sidecar's patches into a
 * throwaway context copy. This is the I/O boundary (D18: only `main()` reads files) that closes
 * that gap at the source: re-hydrate `context.files[].patch` from the sidecar before
 * `finalizeReview()` (the pure core) ever sees the context, so a live run needs zero manual
 * patching. A context that already carries inline patches (`--inline-payloads`, or a hand-crafted
 * AC-11 fixture) is left untouched, and a missing/unreadable sidecar degrades to the pre-fix
 * behavior (patch-less files, everything anchorless) rather than throwing — finalize.mjs has
 * always been able to run against a partial context.
 * @param {any} context @returns {any}
 */
export function hydrateFilePatches(context) {
  const files = context?.files;
  if (!Array.isArray(files) || files.length === 0) return context;
  if (files.every((f) => typeof f?.patch === "string" && f.patch.length > 0)) return context;
  const sidecarPath = context?.paths?.files || context?.filesPath;
  if (!sidecarPath) return context;
  let raw;
  try {
    raw = readFileSync(sidecarPath, "utf8");
  } catch {
    return context;
  }
  /** @type {Record<string, string>} */
  const patchByFile = {};
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // one malformed sidecar line never blocks the rest
    }
    if (row && typeof row.filename === "string" && typeof row.patch === "string") {
      patchByFile[row.filename] = row.patch;
    }
  }
  return {
    ...context,
    files: files.map((f) => (
      f && typeof f.filename === "string" && patchByFile[f.filename] !== undefined
        ? { ...f, patch: patchByFile[f.filename] }
        : f
    )),
  };
}

/**
 * The report's Reach, Dependencies, and Overlapping PRs rows are built from impact.json (finalize/reach.mjs),
 * which prepare-review.mjs parks in a sidecar unless --inline-payloads was passed. Same I/O
 * boundary and the same degrade-don't-throw rule as hydrateFilePatches above.
 * @param {any} context @returns {any}
 */
export function hydrateImpact(context) {
  if (context?.impact && typeof context.impact === "object") return context;
  const impactPath = context?.paths?.impact;
  if (!impactPath) return context;
  try {
    return { ...context, impact: JSON.parse(readFileSync(impactPath, "utf8")) };
  } catch {
    // An unreadable impact graph degrades to no auto-built reach section, never a failed run.
    return context;
  }
}

/**
 * RUN_ANOMALY — render-report.mjs's own docstring: "one line naming something that changed what
 * this run actually reviewed". Pure (D18): the caller resolves `capApplied`/`depthCapability`/
 * `contextAnomalies` from the context; this only formats them, and never begins with a glyph
 * (the renderer prepends its own ⚠️ — a value that did would double it).
 * @param {{ capApplied: boolean, depthCapability?: string, contextAnomalies?: any[], noDispatchAt?: number, secondPassMissing?: string[], secondPassNotUnioned?: string[], incompleteSteps?: string[] }} args
 * @returns {string|undefined}
 */
export function buildAutoRunAnomaly({ capApplied, depthCapability, contextAnomalies, noDispatchAt, secondPassMissing, secondPassNotUnioned, incompleteSteps }) {
  const parts = [];
  // A planned review step with no ledger record leads the line: it is the anomaly that changes
  // what the verdict can claim (dispatch-topology.md § An incomplete review is never a clean verdict).
  const incomplete = Array.isArray(incompleteSteps) ? incompleteSteps.filter(Boolean) : [];
  if (incomplete.length) parts.push(incompletePhrase(incomplete));
  // A/B iteration 2: every in-context arm hand-wrote dispatch-topology.md's no-dispatch line into
  // context.render.RUN_ANOMALY, which REPLACED this function's output and dropped prepare-review's
  // own anomalies (two arms re-merged them by hand, one re-ran finalize three times). `--no-dispatch`
  // makes the line computed, with the budget's own effective thoroughness.
  // A/B round 8: the only topology that dispatches is `hybrid` (the intent finder is its own
  // sub-agent), so the no-dispatch degrade names what it actually lost on that path.
  if (typeof noDispatchAt === "number") {
    parts.push("no sub-agent dispatch available — the intent finder ran in-context with the other finders"
      + ` at effective thoroughness ${noDispatchAt}, instead of as its own sub-agent`);
  }
  // finder_passes: 2 whose second pass did not deliver (dispatch-topology.md § Two finder passes): a
  // review resting on one pass must never read as a two-pass review.
  const missing = Array.isArray(secondPassMissing) ? secondPassMissing.filter(Boolean) : [];
  if (missing.length) {
    parts.push(`finder_passes: 2, but finder pass 2 delivered nothing from ${missing.join(", ")}`
      + " — those finders ran once, in pass 1 only");
  }
  // A pass-2 unit that delivered counts only once the union merged it with pass 1 (step 4): with no
  // union record on the run ledger, its candidates never went through the documented merge.
  const notUnioned = Array.isArray(secondPassNotUnioned) ? secondPassNotUnioned.filter(Boolean) : [];
  if (notUnioned.length) {
    parts.push(`finder_passes: 2, but finder pass 2 was never unioned with pass 1 — ${notUnioned.join(", ")}`
      + " delivered, and the run ledger holds no finalize.mjs --first-pass/--second-pass record");
  }
  if (capApplied) {
    parts.push(`depth capability (${depthCapability || "diff-only"}) capped this run below the deep tier its mode would otherwise require`);
  }
  const anomalies = Array.isArray(contextAnomalies) ? contextAnomalies : [];
  if (anomalies.length) {
    const n = anomalies.length;
    const lead = String(anomalies[0]).replace(/\s+/g, " ").trim();
    parts.push(`${n} prepare-time anomal${n === 1 ? "y" : "ies"} (${lead}${n > 1 ? `, +${n - 1} more` : ""})`);
  }
  return parts.length ? parts.join(" — ") : undefined;
}

/**
 * The workers a run ledger proves delivered: a `worker <unit> end` record carrying `delivered: true`,
 * which review-telemetry.mjs stamps only when the `--done` file it was given parses as a candidate
 * array. A bare `end` proves the worker returned, not that it left a readable file — on Agent0 the
 * marker rides the command that reads the file, whatever the file holds — so it never counts.
 * @param {Array<{ t?: string, unit?: unknown, phase?: string, attrs?: Record<string, unknown> }>} ledger
 * @returns {string[]}
 */
export function deliveredWorkers(ledger) {
  return [...new Set(ledger.filter((r) => r.t === "worker" && r.phase === "end" && r.attrs?.delivered === true)
    .map((r) => String(r.unit)))];
}

/**
 * Whether a run ledger proves the finder_passes: 2 union ran: the run `attr` record the
 * `--first-pass/--second-pass` branch appends when given `--run-dir`, read by its `finder_union_kept`
 * count (a number, `0` included). A union that exited 2, or ran without `--run-dir`, leaves no record.
 * @param {Array<{ t?: string, target?: unknown, unit?: unknown, phase?: string, attrs?: Record<string, unknown> }>} ledger
 * @returns {boolean}
 */
export function finderUnionRan(ledger) {
  return ledger.some((r) => r.t === "attr" && typeof r.attrs?.finder_union_kept === "number");
}

/** The review steps whose absence means the review did not finish: finding, the holistic pass,
 *  consolidation, and verification. Bookkeeping steps (memory, judgments, assert, …) are not here. */
export const REQUIRED_REVIEW_STEPS = Object.freeze(["finders", "lenses", "consolidate", "verify"]);

/** What the CLI line adds after the incomplete phrase on both finalize exit paths. */
const INCOMPLETE_VERDICT_NOTE = "the verdict cannot be PASS";

/**
 * The required review steps this run planned but never recorded: a `REQUIRED_REVIEW_STEPS` name in
 * `planned` (context.telemetry.markers.steps, which already drops `lenses` on `quick`) with no
 * `step <name>` start record on the ledger. No plan (a context without run telemetry, e.g.
 * branch-reviewer's) means nothing is required. `skippable` names planned steps the run may skip
 * by rule this time (see lensesSkippable).
 * @param {Array<{ t?: string, phase?: string, name?: unknown }>} ledger
 * @param {unknown} planned
 * @param {string[]} [skippable]
 * @returns {string[]}
 */
export function incompleteSteps(ledger, planned, skippable = []) {
  if (!Array.isArray(planned) || planned.length === 0) return [];
  const recorded = new Set(ledger.filter((r) => r.t === "step" && r.phase === "start").map((r) => String(r.name)));
  return REQUIRED_REVIEW_STEPS.filter((s) => planned.includes(s) && !skippable.includes(s) && !recorded.has(s));
}

/**
 * Whether Step 2.4's holistic pass — the `lenses` step — may be skipped by rule on this run
 * (inline-pipeline.md § 2.4): any mode but `full` (an incremental re-review), the trivial-skip set,
 * or `--no-holistic`. The token-economy skip needs no case: it fires on ≥ 3 failing gates, a FAIL.
 * @param {any} context @param {boolean} noHolistic @returns {boolean}
 */
export function lensesSkippable(context, noHolistic) {
  return noHolistic || context?.mode !== "full" || context?.trivialSkip?.value === true;
}

/**
 * A caller-supplied RUN_ANOMALY is MERGED with the computed one, never a replacement for it: a
 * supplied value used to win outright, silently dropping a capability cap or a prepare-time
 * anomaly the caller never saw. Parts are joined with " — " and exact repeats are dropped, so a
 * caller that already copied the computed text does not see it twice.
 * @param {string|undefined|null} supplied @param {string|undefined} computed
 * @returns {string|undefined}
 */
export function mergeRunAnomaly(supplied, computed) {
  /** @type {string[]} */
  const parts = [];
  for (const v of [supplied, computed]) {
    if (typeof v !== "string") continue;
    for (const p of v.split(" — ")) {
      const t = p.trim();
      if (t && !parts.includes(t)) parts.push(t);
    }
  }
  return parts.length ? parts.join(" — ") : undefined;
}

/**
 * Item 4 (A/B round 2): `QUALITY_DROPPED` (render-report.mjs's `OPTIONAL_SCALARS`, "Dropped — …")
 * was defined on the renderer side since the field's introduction, but `finalize.mjs` never
 * computed it — a caller-supplied `context.render.QUALITY_DROPPED` was the only way it was ever
 * populated. `confidenceDropped` (a candidate whose score never cleared even the near-miss defer
 * band) and `anchorless` (a candidate whose proposed line failed validation) are both fully
 * disposed of by `finalizeReview()`'s own pipeline but were invisible in the rendered output —
 * the direct cause of the "candidate lost from the report" defect: a real run's final=67.5,
 * severity=low candidate landed in `confidenceDropped` (balanced profile: threshold 90, defer
 * floor 75, 67.5 < 75) and simply never appeared anywhere.
 * @param {{ confidenceDropped: any[], anchorless: any[] }} args
 * @returns {string|null}
 */
export function buildAutoQualityDropped({ confidenceDropped, anchorless }) {
  const parts = [];
  if (confidenceDropped.length > 0) parts.push(`${confidenceDropped.length} below-bar`);
  if (anchorless.length > 0) parts.push(`${anchorless.length} anchorless`);
  return parts.length ? parts.join(", ") : null;
}

/** The `gh pr checks` bucket that means a check failed. `cancel` is listed apart: a cancelled run is
 *  usually one a newer push superseded, not a failure of this commit. prepare-review.mjs reads the
 *  buckets through `--json`, because the plain non-TTY table prints `cancel` as `fail`. */
const CI_RED_BUCKETS = new Set(["fail"]);
/** How many check names one CI_NOTE list spells out before folding the rest into `+N more`. */
export const CI_NOTE_NAMES_MAX = 5;

/**
 * Reads the non-TTY `gh pr checks` table prepare-review.mjs stores as `context.checks.raw`: one check
 * per line, `name<TAB>bucket<TAB>elapsed<TAB>link[<TAB>description]`, where bucket is `pass`, `fail`,
 * `pending`, `skipping`, or `cancel`. A line with no tab, no name, or another bucket is skipped. A
 * name listed more than once in a bucket (the same job in two workflows) is kept once.
 * @param {string|null|undefined} raw
 * @returns {{ red: string[], cancelled: string[], pending: string[], passed: number }}
 */
export function parseChecksTable(raw) {
  /** @type {string[]} */
  const red = [];
  /** @type {string[]} */
  const cancelled = [];
  /** @type {string[]} */
  const pending = [];
  let passed = 0;
  for (const line of String(raw || "").split("\n")) {
    const cols = line.split("\t");
    if (cols.length < 2) continue;
    // Backticks would close the code span the name renders in.
    const name = cols[0].replace(/`/g, "'").replace(/\s+/g, " ").trim();
    const bucket = cols[1].trim().toLowerCase();
    if (!name) continue;
    if (CI_RED_BUCKETS.has(bucket)) { if (!red.includes(name)) red.push(name); }
    else if (bucket === "cancel") { if (!cancelled.includes(name)) cancelled.push(name); }
    else if (bucket === "pending") { if (!pending.includes(name)) pending.push(name); }
    else if (bucket === "pass") passed += 1;
  }
  return { red, cancelled, pending, passed };
}

/** @param {string[]} names @returns {string} */
function ciNameList(names) {
  const shown = names.slice(0, CI_NOTE_NAMES_MAX).map((n) => `\`${n}\``).join(", ");
  const more = names.length - CI_NOTE_NAMES_MAX;
  return more > 0 ? `${shown}, +${more} more` : shown;
}

/**
 * CI_NOTE — Gate 2's substance, rendered as the report's `CI` row in the Run table: the red, cancelled,
 * and still-pending checks by name (a cancelled-only run still gets a row, never as red), read from the `gh pr checks` table prepare-review.mjs fetched.
 * Pure (D18). Returns null, so no CI row renders, when:
 *   - every check passed or was skipped — CI_NOTE says which checks are red, cancelled, or pending;
 *   - the table was unreadable — prepare-review.mjs already names that in `anomalies[]`, which
 *     reaches RUN_ANOMALY;
 *   - the context is historical (`--review-sha`) — CI was never read, because the current check run
 *     describes a different commit (rules/pipeline.md § --review-sha).
 * Informational only: nothing here reaches a gate, a reason phrase, or the verdict.
 * @param {{ checks?: { raw?: string|null, readable?: boolean } | null, historical?: unknown }} args
 * @returns {string|null}
 */
export function buildAutoCiNote({ checks, historical }) {
  if (historical || checks?.readable !== true) return null;
  const { red, cancelled, pending, passed } = parseChecksTable(checks.raw);
  if (red.length === 0 && cancelled.length === 0 && pending.length === 0) return null;
  const parts = [];
  if (red.length > 0) parts.push(`red: ${ciNameList(red)}`);
  if (cancelled.length > 0) parts.push(`cancelled: ${ciNameList(cancelled)}`);
  if (pending.length > 0) parts.push(`still pending: ${ciNameList(pending)}`);
  if (passed > 0) parts.push(`${passed} passed`);
  return parts.join(" · ");
}

/**
 * Item 4 (A/B round 2): fails CLOSED when any candidate in the raw `judgments.candidates` array
 * ends with zero or more than one disposition. `buckets` maps a disposition LABEL to the array of
 * candidates that landed there; every entry in every array must carry the `_orig_index` tag
 * `finalizeReview()` applies to the raw array before any spread/filter/dedupe runs. This is a
 * structural invariant check (the pipeline is already exhaustive/disjoint by construction, traced
 * bucket-by-bucket in `finalizeReview()`'s own comment above the call site) — its job is to keep
 * that invariant load-bearing rather than incidental, so a future change that breaks it fails the
 * run instead of silently dropping (or double-counting) a finding.
 * @param {number} total
 * @param {Record<string, any[]>} buckets
 */
export function assertEveryCandidateDisposed(total, buckets) {
  /** @type {Map<number, string[]>} */
  const seenBy = new Map();
  for (const [label, items] of Object.entries(buckets)) {
    for (const c of items) {
      if (typeof c?._orig_index !== "number") {
        throw new Error(`finalizeReview: a candidate in bucket "${label}" carries no _orig_index — the disposition-completeness check cannot account for it (candidate: ${JSON.stringify(c).slice(0, 200)})`);
      }
      const existing = seenBy.get(c._orig_index) || [];
      existing.push(label);
      seenBy.set(c._orig_index, existing);
    }
  }
  /** @type {string[]} */
  const problems = [];
  for (let i = 0; i < total; i++) {
    const labels = seenBy.get(i);
    if (!labels || labels.length === 0) problems.push(`candidate[${i}]: no disposition — silently dropped`);
    else if (labels.length > 1) problems.push(`candidate[${i}]: ${labels.length} dispositions (${labels.join(", ")}) — double-counted`);
  }
  if (problems.length > 0) {
    throw new Error(`finalizeReview: disposition-completeness check failed (fails closed rather than silently dropping a finding):\n${problems.join("\n")}`);
  }
}

/**
 * ab/B/20230/2's explicit ask: a finalize-level cross-check that FAILS CLOSED — the write-plan
 * (the artifact a caller actually posts to GitHub from) must never carry a claim-comment count
 * that disagrees with what the SAME payload's FINDINGS table (and QUALITY's `posted inline N`,
 * render-report.mjs's own invariant) already claimed was posted. Exact total equality against
 * write-plan's FULL inline-comment count is deliberately NOT the check: a cleared
 * nitpick:/question:/praise: one-liner legitimately posts its own inline comment without a
 * FINDINGS row (render-comment.mjs forbids a TITLE on a one-liner; render-report.mjs requires one
 * on every FINDINGS row — the two renderers already agree a one-liner cannot be a table row), so
 * `renderedInlineComments.length` can exceed `findingsCount` BY DESIGN (this is the exact shape
 * ab/B/20230/2's `pipeline_observations` flagged, and the shape this run's own headline fix
 * addresses). What must never diverge is the CLAIM subset: every rendered inline comment carrying
 * a v2 fingerprint marker (`<!-- fp:v2:… -->`, only ever added by toInlineCommentPayload for a
 * CLAIM_PREFIXES candidate) is counted directly off the REAL rendered bytes write-plan.json is
 * about to ship — not re-derived from the same in-memory array FINDINGS came from, which would
 * only prove the two computations agree with themselves, never that the renderer actually
 * produced what finalize.mjs believes it produced. Matched via fingerprint.mjs's own `MARKER_RE`
 * (never `extractFingerprint`, which falls back to a legacy v1 derivation off the comment's
 * conventional-comment prefix — a plain `nitpick:`/`question:` one-liner derives a legacy
 * fingerprint too, so that fallback is not a claim/non-claim discriminator; only the literal v2
 * marker tells us toInlineCommentPayload actually gated FP on CLAIM_PREFIXES for this comment).
 * Pure (D18) — the I/O boundary (stderr + process.exit) stays in main().
 * @param {{ renderedInlineComments: Array<{ body: string }>, findingsCount: number }} args
 * @returns {{ ok: boolean, detail: string }}
 */
export function checkPostedInlineMatchesClaims({ renderedInlineComments, findingsCount }) {
  const claimCommentsRendered = (renderedInlineComments || []).filter(
    (c) => MARKER_RE.test(c.body),
  ).length;
  const ok = claimCommentsRendered === findingsCount;
  return {
    ok,
    detail: ok
      ? `${findingsCount} claim comment(s) rendered, FINDINGS carries ${findingsCount} row(s)`
      : `posted-inline mismatch — FINDINGS carries ${findingsCount} row(s) but `
        + `${claimCommentsRendered} of the ${(renderedInlineComments || []).length} rendered `
        + "inline comment(s) carry a claim fingerprint",
  };
}

/**
 * `judgments.memory.{relevance_rules,lessons_used}` → render-report.mjs `MEMORIES_USED[]` rows
 * (D4: "copied verbatim from MCP reads … finalize.mjs decides the lifecycle"). A relevance rule
 * IS a suppression rule, so it is always `kind: "rule"`; a lesson's kind is derived from its
 * LoreKit key prefix (`hotspot::…` / `knowledge::…`), defaulting to `lesson` for anything else
 * (e.g. an `aw-lessons`-namespaced record).
 * @param {string|null|undefined} key @param {string} fallback @returns {string}
 */
function deriveMemoryKind(key, fallback) {
  const k = String(key || "");
  if (k.startsWith("hotspot::")) return "hotspot";
  if (k.startsWith("knowledge::")) return "knowledge";
  return fallback;
}

/** @param {any} record @param {string|null} kindOverride @returns {Record<string, any>} */
function toMemoryUsedItem(record, kindOverride) {
  const kind = kindOverride || deriveMemoryKind(record?.key, "lesson");
  /** @type {Record<string, any>} */
  const out = { key: record?.key, kind };
  const note = record?.used_as || record?.note;
  if (note) out.note = note;
  if (Array.isArray(record?.evidence) && record.evidence.length) out.evidence = record.evidence;
  if (record?.url) out.url = record.url;
  return out;
}

/**
 * With `outcome` (finalizeReview's run), a relevance rule is listed only when it acted (ruleActed);
 * without it, every rule is listed.
 * @param {any} memory @param {{ suppressed: any[] }} [outcome]
 * @returns {Record<string, any>[]}
 */
export function buildMemoriesUsed(memory, outcome) {
  const counts = outcome ? suppressedCounts(outcome.suppressed) : null;
  return [
    ...(memory?.relevance_rules || [])
      .filter((/** @type {any} */ r) => !outcome || ruleActed(r, /** @type {Map<string, number>} */ (counts)))
      .map((/** @type {any} */ r) => toMemoryUsedItem(r, "rule")),
    ...(memory?.lessons_used || []).map((/** @type {any} */ r) => toMemoryUsedItem(r, null)),
  ];
}

/** How many findings each relevance rule suppressed this run, keyed by fingerprint.
 *  @param {any[]} [suppressed] finalizeReview's `suppressed` @returns {Map<string, number>} */
function suppressedCounts(suppressed = []) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const f of Array.isArray(suppressed) ? suppressed : []) {
    if (typeof f?._suppressed_by_fp === "string") counts.set(f._suppressed_by_fp, (counts.get(f._suppressed_by_fp) || 0) + 1);
  }
  return counts;
}

/** The `action` values comment-relevance-memory.md records only when a memory fired against a real
 *  finding. Anything else (`"none (seen_count < 2, no promotion)"`, a rule's `amplify` direction) is
 *  a rule that changed nothing; a suppression is credited through `counts` instead. */
const APPLIED_ACTIONS = new Set(["drop", "downgrade", "promote"]);

/** A relevance rule shaped the review iff it carries an applied `action` or suppressed a finding
 *  this run. The one predicate the trace's `used`, Step 4c's `cited`, and MEMORIES_USED share, so
 *  the three cannot drift apart. @param {any} r @param {Map<string, number>} counts @returns {boolean} */
function ruleActed(r, counts) {
  const fp = typeof r?.fp === "string" && r.fp ? r.fp : typeof r?.fingerprint === "string" ? r.fingerprint : "";
  const action = typeof r?.action === "string" ? r.action.trim().toLowerCase() : "";
  return APPLIED_ACTIONS.has(action) || (fp !== "" && (counts.get(fp) || 0) > 0);
}

/**
 * The run trace's memory (review-telemetry.mjs `memory` record): one item per LoreKit memory the
 * review used or read, from the same `judgments.memory` arrays MEMORIES_USED renders, plus the
 * optional `read[]`. A memory named in more than one array is one item, matched by `id`, else by
 * `key` within the same scope. A relevance rule's item counts the findings it suppressed this run.
 * A relevance rule is used only when it acted (ruleActed — the same rules Step 4c cites); an idle
 * one is a read item.
 * Used memories come first, so the telemetry cap never drops one for a read-only one.
 * @param {any} memory judgments.memory @param {any[]} [suppressed] finalizeReview's `suppressed`
 * @returns {Record<string, any>[]}
 */
export function memoryTelemetryItems(memory, suppressed = []) {
  /** @type {Record<string, any>[]} */
  const items = [];
  const kindOf = (/** @type {any} */ key, /** @type {string} */ fallback) =>
    String(key || "").startsWith("reviewer-comment-relevance::") ? "rule" : deriveMemoryKind(key, fallback);
  const str = (/** @type {any} */ v) => (typeof v === "string" && v ? v : undefined);
  /** @param {any} r @param {Record<string, any>} facts */
  const add = (r, facts) => {
    if (!r || typeof r !== "object") return;
    /** @type {Record<string, any>} */
    const entry = { id: str(r.id), scope: str(r.scope), key: str(r.key), ...facts };
    if (!entry.id && !entry.key) return;
    const same = items.find((it) => (entry.id && it.id === entry.id)
      || (entry.key && it.key === entry.key && (!entry.scope || !it.scope || entry.scope === it.scope)));
    if (!same) { items.push(Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined))); return; }
    for (const [k, v] of Object.entries(entry)) {
      if (k === "used" || k === "read") same[k] = same[k] === true || v === true;
      else if (v !== undefined && same[k] === undefined) same[k] = v;
    }
  };
  const suppressedBy = suppressedCounts(suppressed);
  for (const r of Array.isArray(memory?.relevance_rules) ? memory.relevance_rules : []) {
    const fp = str(r?.fp) || str(r?.fingerprint);
    const direction = ["suppress", "amplify"].includes(r?.direction) ? r.direction : ["suppress", "amplify"].includes(r?.kind) ? r.kind : undefined;
    add(r, {
      used: ruleActed(r, suppressedBy), read: true, kind: "rule", fingerprint: fp,
      action: str(r?.action) || direction,
      seen_count: Number.isInteger(r?.seen_count) ? r.seen_count : undefined,
      suppressed: fp ? (suppressedBy.get(fp) || 0) : undefined,
    });
  }
  for (const r of Array.isArray(memory?.lessons_used) ? memory.lessons_used : []) {
    add(r, { used: true, kind: kindOf(r?.key, "lesson"), note: str(r?.used_as) || str(r?.note) });
  }
  for (const r of Array.isArray(memory?.read) ? memory.read : []) add(r, { read: true, kind: kindOf(r?.key, "lesson") });
  return items.map((it) => ({ used: it.used === true, read: it.read === true, ...it }))
    .sort((a, b) => Number(b.used) - Number(a.used));
}

/** LoreKit truncates a `cited` list past this many refs (`MEMORY_CITED_MAX`); stop at it ourselves. */
export const CITED_MAX = 32;

/**
 * The LoreKit `cited` refs the Step 4c state write passes (posting.md § 4c): `scope::key` for
 * every memory that shaped this review — each `lessons_used[]` entry, and each `relevance_rules[]`
 * entry that acted (it carries an applied `action`, or suppressed a finding this run). A rule that
 * was loaded and changed nothing is not credited. An entry with no scope cannot be referenced, so
 * a ref is never built from a key alone. Deduped, acting rules first, at most CITED_MAX.
 * @param {any} memory judgments.memory @param {any[]} [suppressed] finalizeReview's `suppressed`
 * @returns {string[]}
 */
export function citedRefs(memory, suppressed = []) {
  const counts = suppressedCounts(suppressed);
  /** @type {string[]} */
  const refs = [];
  const add = (/** @type {any} */ r) => {
    const scope = typeof r?.scope === "string" ? r.scope.trim() : "";
    const key = typeof r?.key === "string" ? r.key.trim() : "";
    if (scope && key && !refs.includes(`${scope}::${key}`)) refs.push(`${scope}::${key}`);
  };
  for (const r of Array.isArray(memory?.relevance_rules) ? memory.relevance_rules : []) {
    if (ruleActed(r, counts)) add(r);
  }
  for (const r of Array.isArray(memory?.lessons_used) ? memory.lessons_used : []) add(r);
  return refs.slice(0, CITED_MAX);
}

/**
 * render-report.mjs requires MEMORIES_SUMMARY to be exactly `<N> indexed` (with `N >=` the
 * MEMORIES_USED count) whenever MEMORIES_USED is non-empty, and rejects any string carrying the
 * word "used" (that half is derived from MEMORIES_USED.length). Computed from the SAME array
 * MEMORIES_USED renders, so the two can never disagree.
 * @param {Record<string, any>[]} memoryUsed @returns {string}
 */
export function memoriesSummaryFor(memoryUsed, indexed = 0) {
  const n = Math.max(memoryUsed.length, Number.isInteger(indexed) ? indexed : 0);
  return n > 0 ? `${n} indexed` : "no relevance rules or lessons consulted";
}

/**
 * A lens candidate's body names the lens that raised it (rubric-composition.md § Review lenses).
 * @param {any} c
 */
export function lensTagged(c) {
  if (c?.finder !== "lens" || !c.lens || typeof c.body !== "string") return c;
  const tag = `[lens:${c.lens}]`;
  return c.body.startsWith(tag) ? c : { ...c, body: `${tag} ${c.body}` };
}

/**
 * The report's `Lenses` row: every lens select-lenses.mjs loaded, with the first clause of its reason.
 * @param {any} lenses context.lenses
 * @returns {string | undefined}
 */
export function lensesLine(lenses) {
  const loaded = Array.isArray(lenses?.loaded) ? lenses.loaded : [];
  if (!loaded.length) return undefined;
  return loaded.map((/** @type {any} */ l) => `${l.name} (${String(l.reason || "").split(";")[0].trim()})`).join(" · ");
}

/** How select-lenses.mjs loaded a lens — the first clause of its reason — as a value a dashboard can group by. */
const LENS_TRIGGERS = /** @type {Record<string, string>} */ ({ "auto": "auto", "repo lens": "repo", ".review.yaml lenses:": "review-yaml", "--with": "with" });

/**
 * The composed lenses (agents/shared/rules/lens-invocation.md § The three invocation sites): run by
 * their own pipeline step through Skill(), never by select-lenses.mjs. Each maps to the
 * `judgments.lenses` log its step writes (2.4e, 2.7, 2.6b); a log that starts with `ran` is that
 * lens loading.
 */
const COMPOSED_LENSES = /** @type {Record<string, string>} */ ({ "measurable": "measurability_log", "confidence": "confidence_log", "verify-behavior": "verify_behavior_log" });

/**
 * Where a loaded lens's file came from, read from its source path: the reviewed repo's lens
 * directory, a repo skill's `lens.md`, or a lens bundled with the agent. The fallback for a
 * context whose `lenses.loaded[]` predates select-lenses.mjs's own `origin`, which alone tells
 * a user-installed lens (`installed`) from a shipped one.
 * @param {unknown} source @returns {"repo"|"repo-skill"|"bundled"|undefined}
 */
export function lensOrigin(source) {
  if (typeof source !== "string" || !source) return undefined;
  if (source.startsWith(`${LENS_DIR}/`)) return "repo";
  if (source.startsWith(".agents/skills/")) return "repo-skill";
  return "bundled";
}

/**
 * The impact image's outcome for the root span (rules/run-telemetry-export.md § The trace): `added` when the
 * context carries the rendered image, `skipped` with prepare-review.mjs's reason when the run was not
 * eligible, `failed` with the agent's `context.impactImage.failure` when it was eligible and no image
 * arrived. Empty for a context with no `impactImage` (one from before the gate): unknown, never skipped.
 * @param {any} context @returns {Record<string, string>}
 */
export function impactImageOutcome(context) {
  const gate = context?.impactImage;
  if (!gate || typeof gate !== "object") return {};
  if (context?.render?.IMPACT_IMAGE?.light) return { impact_image: "added" };
  if (!gate.eligible) return { impact_image: "skipped", "impact_image.reason": String(gate.reason || "unknown") };
  return { impact_image: "failed", "impact_image.reason": String(gate.failure || "no image reached the renderer") };
}

/**
 * Where the scored candidates went that did not post inline, one count per finalizeReview() bucket,
 * so the root span explains every confirmed finding that never became a comment. A bucket the
 * result does not carry is omitted: unknown, never zero.
 * @param {any} result finalizeReview()'s return @returns {Record<string, number>}
 */
export function dispositionCounts(result) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const [attr, key] of [["dedupe_dropped", "dedupeDropped"], ["confidence_dropped", "confidenceDropped"],
    ["advisory_deferred", "advisoryDeferred"], ["anchorless", "anchorless"]]) {
    if (Array.isArray(result?.[key])) out[attr] = result[key].length;
  }
  return out;
}

/** The severity tiers judgments.schema.json's `severity_tier` allows, in the order the root span lists them. */
export const SEVERITY_TIERS = Object.freeze(["critical", "high", "medium", "low"]);

/**
 * The severity of the findings the review reported — posted inline (`result.inline`) or listed in the
 * report body over the inline cap (`result.deferred`) — one count per tier, plus how many of them are
 * (blocking). The tiers are the four `dash0.darkplane.review.findings.*` counts, so the two reviewers
 * compare on severity. The four tiers sum to `posted_inline + deferred`, because the schema requires a
 * tier on every candidate. Every count is written, zero included, once the result carries both
 * arrays; a result without them records nothing: unknown, never zero.
 * @param {any} result finalizeReview()'s return @returns {Record<string, number>}
 */
export function severityCounts(result) {
  if (!Array.isArray(result?.inline) || !Array.isArray(result?.deferred)) return {};
  /** @type {Record<string, number>} */
  const out = Object.fromEntries([...SEVERITY_TIERS.map((t) => [`findings.${t}`, 0]), ["findings.blocking", 0]]);
  for (const f of [...result.inline, ...result.deferred]) {
    if (SEVERITY_TIERS.includes(f?.severity)) out[`findings.${f.severity}`] += 1;
    if (f?.blocking === true) out["findings.blocking"] += 1;
  }
  return out;
}

/** The finder names `findings.by_finder.<finder>` carries, as span keys: judgments.schema.json's `finder`
 *  enum with each non-alphanumeric run as `_` (`consumer-impact` → `consumer_impact`), plus `unknown`. */
export const FINDER_KEYS = Object.freeze([
  "correctness", "consumer_impact", "dependency", "intent", "standards", "quality",
  "ux", "critical", "optimality", "lens", "unknown",
]);

/**
 * How many of the reported findings each finder raised — posted inline or listed over the inline cap,
 * the same population severityCounts counts — as `findings.by_finder.<finder>`. Every name in
 * FINDER_KEYS is written, zero included, so a finalize re-run overwrites a finder the first run
 * counted (the run ledger merges attrs; a failed render records before the fixed re-run). A name is
 * lowercased with each run of non-alphanumerics as `_`, because a span key allows no hyphen; a
 * finding with no finder, or one outside the schema enum, counts under `unknown`. A result without
 * both arrays records nothing: unknown, never zero.
 * @param {any} result finalizeReview()'s return @returns {Record<string, number>}
 */
export function finderCounts(result) {
  if (!Array.isArray(result?.inline) || !Array.isArray(result?.deferred)) return {};
  /** @type {Record<string, number>} */
  const out = Object.fromEntries(FINDER_KEYS.map((k) => [`findings.by_finder.${k}`, 0]));
  for (const f of [...result.inline, ...result.deferred]) {
    const name = typeof f?.finder === "string" ? f.finder.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") : "";
    out[`findings.by_finder.${FINDER_KEYS.includes(name) ? name : "unknown"}`] += 1;
  }
  return out;
}

/**
 * Whether this run skipped Step 2, the inline review: an unmoved head (`mode: zero-delta`, Step 0.8),
 * or a re-review the Zero-delta short-circuit stops (fetch-and-triage.md): no delta lines and no new
 * file — a rebase, a base merge, or a binary-, mode-, or rename-only push, which runs as
 * `incremental*` even when it lists a changed file. Such a run re-admits no carried finding and drops
 * nothing. A context without `deltaNewFiles` (one from before it existed) is never read as skipped.
 * @param {any} context @returns {boolean}
 */
export function step2Skipped(context) {
  if (context?.mode === "zero-delta") return true;
  return typeof context?.mode === "string" && context.mode !== "full"
    && context.deltaLines === 0 && context.deltaNewFiles === 0;
}

/** A head SHA as judgments.schema.json's first_seen_sha pattern allows it. */
const SHA_RE = /^[0-9a-f]{7,40}$/;
const hasSha = (/** @type {unknown} */ v) => typeof v === "string" && SHA_RE.test(v);

/** The order pr_review.prior.check lists its problems in, so the value stays one of a few. */
export const PRIOR_CHECKS = Object.freeze(["reposted", "carried_lost", "unrecorded"]);

/**
 * This agent's own review threads on the PR: those whose first comment ends with a v2 fingerprint
 * marker, with that fingerprint. Matched by the marker, never by login — on Agent0 every automation
 * posts as the same GitHub App, so a login match would count another reviewer's thread as this one's.
 * @param {any} threads context.threads (prepare-review.mjs buildThreads)
 * @returns {Array<{ thread_id: string, root_comment_id: number|null, is_resolved: boolean, fp: string }>}
 */
export function ownThreads(threads) {
  /** @type {Array<{ thread_id: string, root_comment_id: number|null, is_resolved: boolean, fp: string }>} */
  const out = [];
  for (const t of Array.isArray(threads) ? threads : []) {
    const got = typeof t?.root_body === "string" ? extractFingerprint(t.root_body) : null;
    if (got?.source !== "marker" || got.fp_v !== 2) continue;
    out.push({ thread_id: String(t.thread_id), root_comment_id: Number.isInteger(t.root_comment_id) ? t.root_comment_id : null,
      is_resolved: t.is_resolved === true, fp: got.fp });
  }
  return out;
}

/**
 * The re-review counts for the root span (rules/run-telemetry-export.md § Re-reviews), from the
 * reported findings (`result.inline` + `result.deferred`, the population severityCounts counts),
 * `judgments.prior_dedup`, `judgments.threads`, and the context's threads and prior run:
 *
 * - `findings.new` / `findings.carried`: reported findings without / with `first_seen_sha`; they sum
 *   to `posted_inline + deferred`.
 * - `findings.repeat_dropped` (`_foreign`: those whose prior comment is not on one of this agent's
 *   threads), `findings.flip_flop_dropped`, and `findings.withdrawn` (`addressed` entries plus this
 *   agent's own threads classified fixed or obsolete): every prior_dedup entry counted once.
 * - `findings.reposted`: inline findings whose fingerprint is an open thread of this agent's — the
 *   duplicate comment the dedup exists to prevent, counted without trusting the model.
 * - `prior.carried_in` / `findings.carried_unaccounted`: carried findings the state record handed
 *   in, and those neither back as candidates nor in prior_dedup.
 * - `prior.check` (re-reviews only): `ok`, or the problems among PRIOR_CHECKS — the one bounded
 *   value an alert can match, since PromQL label matchers on numeric attributes find nothing.
 *
 * Unknown is never zero: a re-review whose judgments carry no `prior_dedup` records none of the
 * model-dependent counts, only `findings.reposted` and `prior.check=unrecorded`, plus a warning. A
 * first run needs no prior_dedup: everything it reports is new. Neither does a run that skipped
 * Step 2 (step2Skipped), which drops nothing and re-admits no carried entry: it is not held to
 * prior_dedup, and its carried findings are not checked (Step 4c keeps the record's list).
 * @param {any} context @param {any} judgments @param {any} result finalizeReview()'s return
 * @returns {{ attrs: Record<string, number|string>, warnings: string[] }}
 */
export function priorCounts(context, judgments, result) {
  /** @type {Record<string, number|string>} */
  const attrs = {};
  /** @type {string[]} */
  const warnings = [];
  if (!Array.isArray(result?.inline) || !Array.isArray(result?.deferred)) return { attrs, warnings };
  const source = context?.priorRun?.source;
  const reReview = typeof source === "string" && source !== "none";
  const noStep2 = step2Skipped(context);
  const threadsKnown = Array.isArray(context?.threads);
  const own = ownThreads(context?.threads);
  /** @type {string[]} */
  const problems = [];

  if (threadsKnown) {
    const openFps = new Set(own.filter((t) => !t.is_resolved).map((t) => t.fp));
    const reposted = result.inline.filter((/** @type {any} */ f) => f?.finder && f?.path
      && openFps.has(buildFingerprint({ finder: f.finder, defectClass: f.defect_class, symbol: f.symbol || "", path: f.path }))).length;
    attrs["findings.reposted"] = reposted;
    if (reposted > 0) {
      problems.push("reposted");
      warnings.push(`${reposted} inline finding(s) repeat an open pr-reviewer thread on this PR — the prior-comment dedup missed them`);
    }
  }

  const priorDedup = judgments?.prior_dedup;
  if (reReview && !noStep2 && !Array.isArray(priorDedup)) {
    problems.push("unrecorded");
    warnings.push("re-review wrote no prior_dedup — new, carried, repeat_dropped, and withdrawn are not recorded");
  } else {
    const entries = Array.isArray(priorDedup) ? priorDedup : [];
    const reported = [...result.inline, ...result.deferred];
    const carried = reported.filter((/** @type {any} */ f) => hasSha(f?.first_seen_sha)).length;
    attrs["findings.new"] = reported.length - carried;
    attrs["findings.carried"] = carried;
    const byReason = (/** @type {string} */ reason) => entries.filter((/** @type {any} */ d) => d?.reason === reason);
    const repeats = byReason("already-posted");
    attrs["findings.repeat_dropped"] = repeats.length;
    if (threadsKnown) {
      const ownComments = new Set(own.map((t) => t.root_comment_id).filter((id) => id !== null));
      attrs["findings.repeat_dropped_foreign"] = repeats.filter((/** @type {any} */ d) => !ownComments.has(d?.comment_id)).length;
    }
    attrs["findings.flip_flop_dropped"] = byReason("flip-flop").length;
    const ownIds = new Set(own.map((t) => t.thread_id));
    const withdrawnThreads = (Array.isArray(judgments?.threads) ? judgments.threads : [])
      .filter((/** @type {any} */ t) => (t?.classification === "fixed" || t?.classification === "obsolete") && ownIds.has(String(t.thread_id))).length;
    attrs["findings.withdrawn"] = byReason("addressed").length + withdrawnThreads;

    const carriedIn = context?.priorRun?.carriedIn;
    if (reReview && !noStep2 && Number.isInteger(carriedIn)) {
      const candidates = Array.isArray(judgments?.candidates) ? judgments.candidates : [];
      const accounted = candidates.filter((/** @type {any} */ c) => hasSha(c?.first_seen_sha)).length
        + entries.filter((/** @type {any} */ d) => hasSha(d?.first_seen_sha)).length;
      const lost = Math.max(0, carriedIn - accounted);
      attrs["prior.carried_in"] = carriedIn;
      attrs["findings.carried_unaccounted"] = lost;
      if (lost > 0) {
        problems.push("carried_lost");
        warnings.push(`${lost} of ${carriedIn} carried finding(s) are neither back as candidates nor recorded in prior_dedup`);
      }
    }
  }
  if (reReview) attrs["prior.check"] = problems.length ? PRIOR_CHECKS.filter((p) => problems.includes(p)).join(",") : "ok";
  return { attrs, warnings };
}

/**
 * The PR-state record's next `carried_findings` (run-writes.md § 4c): every finding deferred over the
 * inline cap, in the record's shape. A carried finding keeps the `first_seen_sha` it arrived with; a
 * finding deferred for the first time gets this run's head SHA, so it reads as carried, not new, on
 * every later review.
 * @param {any[]|undefined} deferred finalizeReview()'s `deferred` (anything else is no findings) @param {string} runSha this run's 7-char head SHA
 * @returns {Array<{ path: string, line?: number, prefix: string, body: string, confidence: number, first_seen_sha: string }>}
 */
export function carriedFindingsFor(deferred, runSha) {
  return (Array.isArray(deferred) ? deferred : []).map((/** @type {any} */ f) => ({
    path: f.path,
    ...(Number.isInteger(f.line) ? { line: f.line } : {}),
    prefix: f.prefix,
    body: f.body,
    confidence: f.final,
    first_seen_sha: hasSha(f.first_seen_sha) ? f.first_seen_sha : runSha,
  }));
}

/**
 * The run trace's lenses (review-telemetry.mjs § THE LENSES): one item per lens select-lenses.mjs
 * loaded, with where it came from, how it loaded, and the candidates it raised; one per composed
 * lens whose step log says it ran (`origin: composed`, `trigger: step`), raised or not; one per lens
 * a candidate names that nothing above listed (`trigger: unlisted`: the gated animations lens is
 * `bundled`, a composed lens `composed`, any other name has no origin); and one per skipped lens
 * with its reason. Null when the context carries no lens selection (a context from before lenses):
 * unknown, never "none loaded".
 * @param {any} lenses context.lenses @param {any[]} [candidates] judgments.candidates
 * @param {any} [logs] judgments.lenses — the composed lenses' step logs
 * @returns {Array<Record<string, any>> | null}
 */
export function lensTelemetryItems(lenses, candidates = [], logs = {}) {
  if (!lenses || typeof lenses !== "object" || !Array.isArray(lenses.loaded)) return null;
  /** @type {Map<string, { findings: number, confirmed: number }>} */
  const raised = new Map();
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (c?.finder !== "lens" || typeof c.lens !== "string" || !c.lens) continue;
    const n = raised.get(c.lens) || { findings: 0, confirmed: 0 };
    n.findings += 1;
    if (c.verdict === "confirmed") n.confirmed += 1;
    raised.set(c.lens, n);
  }
  /** @type {Array<Record<string, any>>} */
  const items = [];
  const has = (/** @type {string} */ name) => items.some((i) => i.name === name);
  for (const l of lenses.loaded) {
    if (typeof l?.name !== "string" || !l.name || has(l.name)) continue;
    const reason = typeof l.reason === "string" ? l.reason : "";
    items.push({
      status: "loaded", name: l.name, origin: LENS_ORIGINS.includes(l.origin) ? l.origin : lensOrigin(l.source), source: l.source,
      trigger: LENS_TRIGGERS[reason.split(";")[0].trim()] || "other", reason: reason || undefined,
      files: Array.isArray(l.files) ? l.files.length : undefined,
      ...(raised.get(l.name) || { findings: 0, confirmed: 0 }),
    });
  }
  for (const [name, log] of Object.entries(COMPOSED_LENSES)) {
    const ran = typeof logs?.[log] === "string" && /^ran\b/.test(logs[log]) ? logs[log] : null;
    if (!ran || has(name)) continue;
    items.push({ status: "loaded", name, origin: "composed", trigger: "step", reason: ran, ...(raised.get(name) || { findings: 0, confirmed: 0 }) });
  }
  const unlistedOrigin = (/** @type {string} */ name) => (Object.hasOwn(COMPOSED_LENSES, name) ? "composed" : GATED_LENSES.includes(name) ? "bundled" : undefined);
  for (const [name, n] of raised) if (!has(name)) items.push({ status: "loaded", name, origin: unlistedOrigin(name), trigger: "unlisted", ...n });
  for (const s of Array.isArray(lenses.skipped) ? lenses.skipped : []) {
    if (typeof s?.name !== "string" || !s.name || has(s.name)) continue;
    items.push({ status: "skipped", name: s.name, reason: s.reason });
  }
  return items;
}

/**
 * The pure orchestration core: everything finalize.mjs does to turn
 * (context, judgments) into a disposition for every candidate. No I/O.
 *
 * @param {{
 *   context: any, judgments: any,
 *   profile?: string, flatOverride?: number, severityThresholds?: Record<string, number>,
 *   skipGates?: boolean, sha?: string, iteration?: number,
 * }} args
 */
export function finalizeReview({ context, judgments, profile = "balanced", flatOverride, severityThresholds, skipGates = false, sha, iteration = 1 }) {
  /** @type {Record<string, string>} */
  const patches = {};
  for (const f of context?.files || []) {
    if (f && typeof f.filename === "string") patches[f.filename] = f.patch || "";
  }

  // Item 4 (A/B round 2): every candidate must end with exactly one disposition. `_orig_index`
  // is tagged once, on the raw array, and threads through every downstream spread (`{...c}`) the
  // rest of this pipeline already uses — checked, not assumed, by
  // assertEveryCandidateDisposed()'s own self-test below.
  const rawCandidates = (judgments?.candidates || [])
    .map((/** @type {any} */ c, /** @type {number} */ i) => ({ ...lensTagged(c), _orig_index: i }));

  // A candidate the verifier CONTRADICTED never enters scoring at all — it is disposed as
  // "contradicted" before dedupe, rather than left to clear or defer on its score alone (which is
  // what the pipeline did before this delta: `finalizeReview()` never read `.verdict`, so a
  // contradicted candidate with a high self-reported score could still post inline).
  const contradicted = rawCandidates.filter((/** @type {any} */ c) => c.verdict === "contradicted");
  const scorable = rawCandidates.filter((/** @type {any} */ c) => c.verdict !== "contradicted");

  const { kept: dedupedKept, dropped: dedupeDropped } = dedupe(scorable);
  const promoted = markAgreementPromoted(dedupedKept);

  /** @type {any[]} */
  const cleared = [];
  /** @type {any[]} */
  const advisoryDeferred = [];
  /** @type {any[]} */
  const confidenceDropped = [];

  for (const c0 of promoted) {
    // judgments.schema.json's own `final` field description: "finalize.mjs recomputes and
    // cross-checks this rather than trusting it blindly" — done here, once, before ANY
    // consumer (dispose, placement ordering, the displayed confidence score) ever reads
    // `.final`, so a model-reported score that does not follow from its own R/A/Ac axes can
    // never survive downstream (thresholds.mjs's own docstring on recomputeFinal has the
    // full rationale, including the empirical proof this is a no-op on well-formed input).
    const c = { ...c0, final: recomputeFinal(c0) };
    const threshold = resolveThreshold({ profile, severityTier: c.severity || "medium", flatOverride, severityThresholds });
    const decision = dispose({ final: c.final, threshold, prefix: c.prefix, agreementPromoted: c.agreement_promoted, verdict: c.verdict });
    if (decision === "clear") cleared.push({ ...c, _threshold: threshold });
    else if (decision === "defer") advisoryDeferred.push({ ...c, _threshold: threshold, _defer_floor: deferFloor(threshold) });
    else confidenceDropped.push({ ...c, _threshold: threshold });
  }

  const { findings: postSuppression, suppressed } = applySuppression(cleared, judgments?.memory?.relevance_rules || []);

  /** @type {any[]} */
  const anchorless = [];
  /** @type {any[]} */
  const lineValidated = [];
  for (const f of postSuppression) {
    if (typeof f.line !== "number") { lineValidated.push(f); continue; } // no line target (e.g. package.json-level) — nothing to validate
    const r = validateLine(f.path, f.line, patches);
    if (!r.isValid) {
      anchorless.push({ ...f, _line_validity_reason: r.reason });
      continue;
    }
    if (r.retarget !== null) {
      // Appended on the SAME paragraph: render-comment.mjs rejects a multi-paragraph BODY, so a
      // `\n\n`-joined note made every retargeted finding fail to render at the write step.
      lineValidated.push({ ...f, line: r.retarget, body: `${f.body} (originally proposed for line ${f.line} — moved to nearest hunk line)` });
    } else {
      lineValidated.push(f);
    }
  }

  const placed = place(lineValidated, { profile });
  const overCapDeferred = placed.deferred;

  // The shape fallback: a verified finding that still fails render-comment.mjs's
  // shape after its one repair round is NEVER dropped. A non-blocking one moves to the report
  // body's deferred section (it cannot post inline as-is, and a mechanically truncated
  // non-blocker is worth less than its full text in the report); a blocking one posts inline with
  // a renderer-legal truncated title/body (`coerceShape`), and only if even that cannot render
  // does it join the deferred section — where Gate 6 still counts it as blocking.
  const shaForShape = sha7(sha || context?.headSha || context?.head_sha || judgments?.head_sha || "0000000");
  /** @type {any[]} */
  const inline = [];
  /** @type {any[]} */
  const shapeCoerced = [];
  for (const f of placed.inline) {
    if (rendersInline(f, shaForShape)) { inline.push(f); continue; }
    if (f.blocking === true) {
      const coerced = coerceShape(f);
      if (rendersInline(coerced, shaForShape)) {
        inline.push(coerced);
        shapeCoerced.push({ path: f.path, line: f.line, finder: f.finder, action: "truncated-inline" });
        continue;
      }
    }
    overCapDeferred.push(f);
    shapeCoerced.push({ path: f.path, line: f.line, finder: f.finder, action: "report-body" });
  }

  // AC-11/D5: the REPORT's FINDINGS table (and the Code review gate it feeds) is for
  // claim-prefix findings — the same `issue:`/`suggestion:` split dispose()/thresholds.mjs
  // already use to decide clear vs. defer. A posted `nitpick:`/`question:` DOES still go out as
  // its own inline PR review comment (render-comment.mjs has no such split) — it just does not
  // also earn a FINDINGS[] table row, the same way it earns no claim-threshold defer band. It
  // renders instead in the "verified, too minor to comment on" ADDITIONAL_FINDINGS appendix,
  // alongside genuine per-file/total-cap overflow. `inline`/`overCapDeferred` (undivided) still
  // feed the identity check and the findings-bus writer below — this split is report-rendering
  // only.
  //
  // Ordering: `inline`'s non-blocking slice is sorted by place()'s compareForPlacement
  // (prefix priority, then materiality, then score, then line) — a ranking meant to decide
  // which CLAIMS earn a scarce inline slot. A non-claim item never competes for that slot
  // (its `nitpick:`/`question:` comment posts regardless, cap or no cap), so re-using that
  // ranking for the ADDITIONAL_FINDINGS appendix would apply a claim-scarcity ordering to
  // items that were never scarce. Re-derive inlineNonClaims from `lineValidated` (the
  // pre-place, original-candidate-order array) filtered to the same object identities
  // place() decided were inline — this restores candidate order without re-running or
  // second-guessing place()'s own clear/defer decision.
  const inlineNonClaimsSet = new Set(inline.filter((f) => !CLAIM_PREFIXES.has(f.prefix)));
  const inlineClaims = inline.filter((f) => CLAIM_PREFIXES.has(f.prefix));
  const inlineNonClaims = lineValidated.filter((f) => inlineNonClaimsSet.has(f));

  // Item 4 (A/B round 2): fail-closed disposition-completeness check. Every candidate in
  // judgments.candidates must land in EXACTLY one bucket: posted inline, deferred/less-certain,
  // below-bar-dropped, suppressed, contradicted, or merged. This is the fix for the observed
  // defect — a final=67.5, severity=low candidate (balanced profile: threshold 90, defer floor
  // max(90-15,50)=75; 67.5 < 75 -> "drop") ended up in `confidenceDropped`, which was silently
  // computed and NEVER surfaced anywhere (no QUALITY count, no report line) — appearing in
  // neither the report's Less-certain section nor its counts, exactly as observed. The pipeline
  // was already structurally exhaustive/disjoint by construction (traced bucket-by-bucket below);
  // this assertion makes that invariant load-bearing rather than incidental, so a future change
  // that breaks it fails the run instead of silently dropping a finding.
  assertEveryCandidateDisposed(rawCandidates.length, {
    "posted inline": inline,
    "deferred": [...advisoryDeferred, ...overCapDeferred],
    "below-bar-dropped": [...confidenceDropped, ...anchorless],
    "suppressed": suppressed,
    "contradicted": contradicted,
    "merged": dedupeDropped,
  });

  // AC-11/D5: report-rendering.md's PARTIAL_REVIEW banner ({calls, scanned, total},
  // scanned < total) means the code-review finders never finished a pass — Gate 6 renders
  // ⏭️ "not evaluated this run" instead of claiming a verdict it can't honestly make.
  const pr = context?.render?.PARTIAL_REVIEW;
  const partialReview = !!(pr && typeof pr.scanned === "number" && typeof pr.total === "number" && pr.scanned < pr.total);

  const gates = computeGates({
    skipGates,
    judgmentsGates: judgments?.gates,
    contextThreads: context?.threads || [],
    judgmentThreads: judgments?.threads || [],
    placement: { inline: inlineClaims, deferred: overCapDeferred },
    partialReview,
    incompleteSteps: context?.incompleteSteps,
  });

  const produced = (judgments?.candidates || []).length;
  // D5/AC-11: the rendered QUALITY line's "cleared" reads as the posted count, not the
  // pre-placement dispose-clear pool (`cleared.length`, kept internally for the identity check
  // below) — every report-body fixture shows `cleared N == posted inline N`, and the pool
  // concept (what got suppressed/anchorless/over-cap out of the pool) is already visible via
  // "carried forward"/"deferred"/"below-bar" plus the optional QUALITY_DROPPED breakdown, so
  // showing the pre-placement number a second time under a different label would be redundant,
  // never observed, and unexplained by any fixture.
  const quality = buildQualitySummary({
    produced,
    confidenceDeferred: advisoryDeferred.length,
    suppressed: suppressed.length,
    cleared: inlineClaims.length,
    // A/B iteration 2: a cleared one-liner is POSTED inline as a note; counting it as "deferred"
    // made the quality line read "posted inline 5 · deferred 1" under a heading of
    // "5 findings · 1 note" on a run that posted 6 comments (two arms flagged the mismatch).
    deferredOverCap: overCapDeferred.length,
    notes: inlineNonClaims.length,
    posted: inlineClaims.length,
    carriedForward: context?.render?.carriedForward ?? 0,
  });

  // The identity finalize must never violate: cleared - deferred(over cap) == posted-worthy.
  const identityHolds = cleared.length - suppressed.length - anchorless.length - overCapDeferred.length === inline.length;

  // A SIXTH field-bridging gap, found only by running this against a real prepare-review.mjs
  // context (not a hand-crafted fixture): prepare-review.mjs's context carries the head sha as
  // `headSha` (camelCase — see prepare-review.mjs's own context object and its CLI summary line),
  // never `head_sha`. `context.head_sha` stays as a fallback for the AC-11 replay fixtures
  // (scripts/eval/fixtures/finalize/*.context.json), which are hand-crafted in snake_case and
  // AC-12 forbids editing.
  const runSha = sha7(sha || context?.headSha || context?.head_sha || judgments?.head_sha || "unknown");

  // D5: the diff-only-cap carve-out (Phase 1, render-report.mjs's TIER_FOR_MODE) — a
  // capability-capped run auto-names its own anomaly rather than requiring the caller to
  // remember to. An explicit context.render.RUN_ANOMALY always wins (a real anomaly, e.g. a
  // base-branch merge pollution, is never masked by the cap-derived one). Also folds in
  // prepare-review.mjs's own `anomalies[]` — workspace-ladder exhaustion, a failed shape
  // classifier, an incomplete threads read, and the like are exactly the "something changed
  // what this run actually reviewed" class RUN_ANOMALY exists for, and were previously dropped
  // entirely unless a caller hand-authored one into context.render.RUN_ANOMALY (which is how
  // arm B's first live run — ab/B/20230/1/meta.json — got the leading-glyph rule wrong: a
  // hand-typed value defensively prefixed with the same ⚠️ the rest of the report shows,
  // duplicating the renderer's own prefix). Computed here, a live run never hand-authors this
  // and can never reintroduce the glyph.
  const capApplied = context?.routing?.capApplied === true;
  const noDispatchTopology = context?.budget?.topology;
  // Round 10: under `hybrid` the reviewer never dispatches — the caller sends the intent worker —
  // so a delivered worker (context.intentIsolated, read from the run ledger) means nothing was lost,
  // and the line would claim an in-context intent finder that never ran.
  const noDispatchAt = context?.dispatchUnavailable === true
    && noDispatchTopology === "hybrid" && context?.intentIsolated !== true
    && typeof context?.budget?.effectiveThoroughness === "number"
    ? context.budget.effectiveThoroughness : undefined;
  // finder_passes: 2 — a second-pass worker is delivered when the run ledger holds a `worker <unit>
  // end` record stamped `delivered: true` (context.workersDelivered, read by the CLI through
  // deliveredWorkers()); any unit the budget planned without one is named, so a single-pass review
  // never passes for a two-pass one. A delivered unit is named too when the ledger holds no union
  // record (context.finderUnionRan, read through finderUnionRan()): delivery without the union is not
  // a two-pass review either.
  const delivered = new Set(Array.isArray(context?.workersDelivered) ? context.workersDelivered.map(String) : []);
  const plannedSecondPass = context?.budget?.finderPasses === 2 && Array.isArray(context?.budget?.secondPassUnits)
    ? context.budget.secondPassUnits.map(String) : [];
  const secondPassMissing = plannedSecondPass.filter((/** @type {string} */ u) => !delivered.has(u));
  const secondPassNotUnioned = context?.finderUnionRan === true ? []
    : plannedSecondPass.filter((/** @type {string} */ u) => delivered.has(u));
  const autoRunAnomaly = buildAutoRunAnomaly({
    capApplied,
    depthCapability: context?.workspace?.depthCapability || context?.depthCapability,
    contextAnomalies: context?.anomalies,
    noDispatchAt,
    secondPassMissing,
    secondPassNotUnioned,
    incompleteSteps: context?.incompleteSteps,
  });

  // MEMORIES_USED / MEMORIES_SUMMARY — computed from judgments.memory's two arrays (D4:
  // "copied verbatim from MCP reads … finalize.mjs decides the lifecycle"; the schema forbids a
  // `summary` field on judgments.memory outright, additionalProperties:false, so the OLD
  // `judgments?.memory?.summary` read here could never be populated by a real run). Built from
  // the SAME array MEMORIES_USED renders, so the two can never disagree — arm B's first live run
  // hand-typed a MEMORIES_SUMMARY that used the wrong vocabulary (render-report.mjs requires the
  // literal `<N> indexed` shape and rejects any string carrying "used", which is derived).
  const memoryUsed = buildMemoriesUsed(judgments?.memory, { suppressed });
  // Indexed is at least every rule, knowledge, and hotspot body the run read, even when the caller
  // did not count the listing; reviewer-lessons are never part of MEMORIES_READ_COUNT.
  const readCount = (Array.isArray(judgments?.memory?.read) ? judgments.memory.read : [])
    .filter((/** @type {any} */ r) => /^(reviewer-comment-relevance|knowledge|hotspot)::/.test(String(r?.key || ""))).length;
  const memoriesSummary = memoriesSummaryFor(memoryUsed, Math.max(readCount, Number.isInteger(judgments?.memory?.indexed) ? judgments.memory.indexed : 0));

  const tier = context?.routing?.tier;
  const depth = context?.workspace?.depthCapability || context?.depthCapability;
  // prepare-review.mjs emits the prior SHA NESTED, as `context.priorRun.priorSha` (full 40-char);
  // reading only the top-level `context.priorSha` (the AC-11 fixtures' shape, kept as the fallback)
  // left RUN.prior_sha unset on every real incremental re-review, and render-report.mjs failed
  // closed with "RUN.prior_sha is required when RUN.mode is incremental" (mthines/agent-skills#213).
  // Normalised through sha7() like runSha, since the renderer requires exactly 7 lowercase hex.
  const priorShaRaw = context?.priorSha ?? context?.priorRun?.priorSha;
  const run = {
    mode: context?.mode || "unknown",
    sha: runSha,
    ...(priorShaRaw ? { prior_sha: sha7(priorShaRaw) } : {}),
    // A SEVENTH field-bridging gap, the same class as headSha above and found the same way (a real
    // prepare-review.mjs context, not a hand-crafted fixture): prepare-review.mjs's context carries
    // this as `deltaLines` (camelCase — see prepare-review.mjs's own context object and CLI summary
    // line), never `delta_lines`. `context.delta_lines` stays as the AC-11 fixtures' fallback.
    delta_lines: context?.deltaLines ?? context?.delta_lines ?? 0,
    ...(context?.render?.at ? { at: context.render.at } : {}),
    // RUN.tier/RUN.depth are OPTIONAL to render-report.mjs (only validated when present) — a run
    // with no routed tier (e.g. gates-only / zero-delta) must OMIT them, never fall back to a
    // literal "unknown", which is not a member of VALID_TIERS/VALID_DEPTHS and would fail render.
    ...(tier ? { tier } : {}),
    ...(tier && context?.routing?.sizeScaled === true ? { scaled: true } : {}),
    ...(depth ? { depth } : {}),
    summary: judgments?.summary || "",
    memoriesSummary: context?.render?.MEMORIES_SUMMARY ?? memoriesSummary,
    integrations: context?.render?.INTEGRATIONS,
    optimalityLog: judgments?.lenses?.optimality_log,
    standardsLog: judgments?.lenses?.standards_log,
    measurabilityLog: judgments?.lenses?.measurability_log,
    lenses: lensesLine(context?.lenses),
    skippedFiles: context?.render?.SKIPPED_FILES,
  };

  // Item 4: the literal fix for the vanishing-candidate defect — confidenceDropped and
  // anchorless were computed all along but NEVER passed to the renderer under any field. Only
  // emitted when non-empty, so the huge majority of runs (nothing dropped) get no new "Dropped —"
  // line and every existing report-body fixture stays byte-identical. `context.render.QUALITY_DROPPED`
  // still wins when the caller hand-supplies one (the existing passthrough precedent RUN_ANOMALY uses).
  const autoQualityDropped = buildAutoQualityDropped({ confidenceDropped, anchorless });
  // Gate 2's `CI — …` line, from the checks table prepare-review.mjs read. A caller-supplied
  // context.render.CI_NOTE wins, as every other computed slot here does.
  const autoCiNote = buildAutoCiNote({ checks: context?.checks, historical: context?.historical });

  const autoCoverage = buildCoverage({
    scopePaths: context?.scopePaths, scanned: judgments?.scanned_files, partial: context?.render?.PARTIAL_REVIEW,
    skipped: context?.render?.SKIPPED_FILES,
  });
  const autoImpact = buildImpact({
    impact: context?.impact,
    inlineClaims,
    trace: judgments?.impact_trace,
    repo: context?.target?.repo ?? null,
  });
  const extras = {
    ...(context?.render || {}),
    RUN_ANOMALY: mergeRunAnomaly(context?.render?.RUN_ANOMALY, autoRunAnomaly),
    MEMORIES_USED: context?.render?.MEMORIES_USED ?? memoryUsed,
    ...(context?.render?.QUALITY_DROPPED === undefined && autoQualityDropped !== null
      ? { QUALITY_DROPPED: autoQualityDropped }
      : {}),
    ...(context?.render?.CI_NOTE === undefined && autoCiNote !== null ? { CI_NOTE: autoCiNote } : {}),
    // BUILT from judgments.lenses.optimality_cards' structured fields (buildOptimalityCard), never
    // `card.markdown ?? card` — see buildOptimalityCard's own docstring for why the pass-through
    // was wrong (arm B's first live run, ab/B/20230/1/meta.json).
    ...(judgments?.lenses?.optimality_cards?.length
      ? { OPTIMALITY_CARDS: judgments.lenses.optimality_cards.map((/** @type {any} */ c) => buildOptimalityCard(c)) }
      : {}),
    // The Checked row and the Reach, Dependencies, and Overlapping PRs rows, built from what the run
    // recorded (finalize/reach.mjs). A caller-supplied context.render value always wins.
    ...(context?.render?.COVERAGE === undefined && autoCoverage ? { COVERAGE: autoCoverage } : {}),
    // An impact graph that reached nothing still sends `{}`, so the renderer can say why there is no
    // diagram. A diff-only run sends `{}` too: prepare-review builds no graph without a workspace, and
    // the renderer's `(no workspace to trace)` footnote needs an IMPACT to fire. Any other run with no
    // impact graph sends nothing, and the report claims nothing about reach.
    ...(context?.render?.IMPACT === undefined
      && (autoImpact || (context?.impact && typeof context.impact === "object") || depth === "diff-only")
      ? { IMPACT: autoImpact ?? {} } : {}),
  };

  const payload = buildReportPayload({
    gates,
    run,
    findings: inlineClaims.map(toFindingBullet),
    notes: inlineNonClaims.map(toAdvisoryFinding),
    deferred: overCapDeferred.map(toAdvisoryFinding),
    lowConfidence: advisoryDeferred.map(toAdvisoryFinding),
    quality,
    extras,
  });
  payload.OPEN_THREADS = (gates.g3?.open || []).map(toOpenThreadBullet);
  // The `Progress` row's history: the worklist each earlier run left, read off the PR-state
  // record by prepare-review.mjs (empty under --isolated, so a comparability run shows none). Set
  // here, never relayed from context.render: the history is the record's, not the run's to supply.
  if (Array.isArray(context?.priorRun?.rounds) && context.priorRun.rounds.length) payload.ROUNDS = context.priorRun.rounds;
  // What this run leaves open, computed from the same arrays and by the same function the report's
  // `Progress` row uses — Step 4c stores it as this run's `open`/`blocking` in runs[].
  const round = worklistCounts({ openThreads: payload.OPEN_THREADS, findings: payload.FINDINGS, notes: payload.NOTES || [] });

  const findingsBusRecords = toFindingsBusRecords(inline.concat(overCapDeferred), {
    iteration, sha: runSha,
  });

  return {
    verdict: gates.verdict,
    gates,
    dedupeDropped,
    confidenceDropped,
    contradicted,
    advisoryDeferred,
    suppressed,
    anchorless,
    inline,
    deferred: overCapDeferred,
    shapeCoerced,
    identityHolds,
    quality,
    payload,
    round,
    findingsBusRecords,
    // The Step 4c state write's `cited` (posting.md § 4c) — copied from finalize-result.json.
    citedRefs: citedRefs(judgments?.memory, suppressed),
    // The Step 4c state write's `carried_findings` (run-writes.md § 4c), each with its first_seen_sha.
    // Null when Step 2 never ran (step2Skipped): no carried entry was re-admitted, and an empty list
    // would erase the record's — null tells Step 4c to keep the record's own list.
    carriedFindings: step2Skipped(context) ? null : carriedFindingsFor(overCapDeferred, runSha),
  };
}

/**
 * D17: the pre-verification candidate merge. Finders each emit
 * finders.md's PRE-verification candidate record (`finder`, `defect_class`, `path`, `line`,
 * `symbol`, `claim`, `bad_outcome`, `evidence`, `severity_hint`, `fix`, `verify_by` — no
 * `prefix`, no `body`, both of which are the VERIFIER's fields per judgments.schema.json). The
 * reviewer concatenates every finder's output (the hybrid intent worker's included) and merges cross-finder duplicates before
 * spending verifier budget on the same defect twice — the exact job `finalize/dedupe.mjs`'s
 * `dedupe()` already does for the post-verification pool inside `finalizeReview()`.
 *
 * Rather than a second dedupe implementation keyed on the pre-verification field names, this
 * adapts the SAME module: `defect_class` stands in for `prefix` and `claim` stands in for `body`
 * for identity purposes only (an exact `(path, line, defect_class)` match, or an adjacent-line
 * `(path, line±2, defect_class, same 40-char claim prefix)` fuzzy match — `dedupe()`'s own two
 * rules, unchanged), and the adapter fields are stripped back off before returning. `kept[0]` of
 * an agreement group is whichever candidate appeared first in the merged array — orchestrator
 * responsibility, not this function's: pass finder outputs in the table order
 * (`finders.md`'s `correctness, consumer-impact, dependency, intent, standards, quality`) so the
 * kept record is deterministic across runs.
 *
 * D5: after the exact/adjacent pass, `semanticDedupe()` runs a SECOND pass over the survivors —
 * the same defect filed under a DIFFERENT `defect_class` per finder (the live dash0hq/dash0#20230
 * run's real failure: one issue filed four times as `edge-case` / `contract-break` / `scope-creep`
 * / `missing-update`) can never match on `prefix` equality by construction, since each finder's
 * taxonomy differs. Order matters: semantic dedupe runs AFTER exact/adjacent, never before it, so
 * an exact duplicate is still caught by the cheaper, higher-precision rule first. Never
 * agreement-promoted (`markAgreementPromoted` runs once, on the exact/adjacent survivors only,
 * before the semantic pass sees them) — see `finalize/dedupe.mjs`'s own docstring on
 * `semanticDedupe` for why.
 * @param {any[]} candidates
 * @returns {{ kept: any[], dropped: any[] }}
 */
export function dedupeCandidates(candidates) {
  const adapted = candidates.map((c) => ({ ...c, prefix: c.defect_class, body: c.claim }));
  const { kept, dropped } = dedupe(adapted);
  const promoted = markAgreementPromoted(kept);
  const { kept: semKept, dropped: semDropped } = semanticDedupe(promoted);
  /** @param {any} c */
  const strip = (c) => {
    const rest = { ...c };
    delete rest.prefix;
    delete rest.body;
    return rest;
  };
  return { kept: semKept.map(strip), dropped: [...dropped, ...semDropped].map(strip) };
}

/** finding-verifier.md's verdicts, strongest first: a union group holding several verified members keeps
 *  the strongest, so a merge never turns a confirmed defect into a contradicted one. */
const VERDICT_RANK = /** @type {Record<string, number>} */ ({ confirmed: 4, ambiguous: 3, unobtainable: 2, contradicted: 1 });

/**
 * `finder_passes: 2` (dispatch-topology.md § Two finder passes): the union of independent finder
 * passes, deduped by the same rules as one pass (`dedupeCandidates`), before verification.
 * `passes[n]` is pass n+1's candidates, every finder of that pass concatenated; list pass 1 first so
 * an exact-duplicate group keeps pass 1's record. Each kept record gains:
 *   - `_found_in_passes` — the passes whose candidates merged into it, e.g. `[1, 2]`. Recorded for the
 *     report and the trace only: being raised twice is NOT agreement and never lowers a bar.
 *   - `_needs_verification` — false when a member of its group already carries a `verdict` (the
 *     reviewer verified it before the union). The kept record is then that member, never an unverified
 *     framing the dedupe order ranked first, and the group's other members go to `dropped`; with
 *     several verified members the strongest verdict is kept (`VERDICT_RANK`).
 * Every kept record is rebuilt from its own input, so `dedupeCandidates()`'s `prefix` / `body` strip
 * never reaches it: a verified record keeps every field it had.
 * No record carries `agreement_promoted` or `_also_flagged_by`: they are `dedupeCandidates()`'s
 * cross-finder agreement signal, a union is not a vote, and judgments.schema.json rejects both.
 * A semantic survivor keeps `_semantic_merged`, the audit record rubric-composition.md § Dedupe
 * names; the reviewer drops it with the union's own fields before writing judgments.json.
 * @param {any[][]} passes
 * @returns {{ kept: any[], dropped: any[], stats: { passes: number, raised: number[], kept: number,
 *   inEveryPass: number, onlyIn: number[], toVerify: number } }}
 */
export function unionFinderPasses(passes) {
  const lists = (Array.isArray(passes) ? passes : []).map((p) => (Array.isArray(p) ? p : []));
  const tagged = lists.flatMap((list, pi) => list.map((c, ci) => ({ ...c, _pass: pi + 1, _uid: `p${pi + 1}:${ci}` })));
  const { kept, dropped } = dedupeCandidates(tagged);
  // The pre-dedupe input, `prefix` / `body` intact: every kept record is rebuilt from it.
  const src = new Map(tagged.map((t) => [t._uid, t]));

  // A dropped record may point at a candidate that was itself dropped later (an exact merge followed
  // by a semantic one), so walk each link to the record that survived.
  const parentOf = new Map(dropped.map((d) => [d._uid, d._dedupe_dropped_for_uid]));
  /** @param {string} uid */
  const rootOf = (uid) => {
    let u = uid;
    for (let hops = 0; parentOf.get(u) !== undefined && hops < tagged.length; hops++) u = parentOf.get(u);
    return u;
  };
  /** @type {Map<string, any[]>} */
  const members = new Map(kept.map((k) => [k._uid, [k]]));
  for (const d of dropped) members.get(rootOf(d._uid))?.push(d);

  /** @param {any} c */
  const clean = (c) => {
    const rest = { ...c };
    delete rest._uid;
    delete rest._dedupe_dropped_for_uid;
    delete rest.agreement_promoted;
    delete rest._also_flagged_by;
    return rest;
  };
  /** @param {any} m */
  const framing = (m) => ({ finder: m.finder, defect_class: m.defect_class, line: m.line, claim: m.claim });
  // Dropped members promoted to represent their group, and the dedupe survivors they replaced.
  /** @type {Set<string>} */
  const promoted = new Set();
  /** @type {any[]} */
  const demoted = [];
  const out = kept.map((k) => {
    const group = members.get(k._uid) || [k];
    // A verified group is represented by its strongest verdict (ties: the dedupe survivor, then drop
    // order), never by an unverified framing the exact or semantic order happened to rank first.
    const verified = group.filter((m) => m.verdict !== undefined && m.verdict !== null)
      .sort((a, b) => (VERDICT_RANK[b.verdict] || 0) - (VERDICT_RANK[a.verdict] || 0));
    const rep = verified[0] ?? k;
    let semanticMerged = k._semantic_merged;
    if (rep !== k) {
      // The record the semantic pass saw for `rep`: itself, or the exact-pass survivor it merged into.
      const repNode = rep._dedupe_reason === "semantic" ? rep._uid : parentOf.get(rep._uid);
      if (repNode !== k._uid) {
        semanticMerged = [k, ...group.filter((m) => m._dedupe_reason === "semantic")]
          .filter((m) => m._uid !== repNode).map(framing);
      }
      promoted.add(rep._uid);
      const replaced = { ...k, _dedupe_dropped_for: rep.finder, _dedupe_reason: repNode === k._uid ? rep._dedupe_reason : "semantic" };
      delete replaced._semantic_merged;
      demoted.push(replaced);
    }
    return {
      ...clean(src.get(rep._uid)),
      ...(semanticMerged ? { _semantic_merged: semanticMerged } : {}),
      _found_in_passes: [...new Set(group.map((m) => m._pass))].sort((a, b) => a - b),
      _needs_verification: verified.length === 0,
    };
  });

  const n = lists.length;
  const onlyIn = Array.from({ length: n }, (_, pi) => out.filter((k) => k._found_in_passes.length === 1 && k._found_in_passes[0] === pi + 1).length);
  return {
    kept: out,
    dropped: [...dropped.filter((d) => !promoted.has(d._uid)), ...demoted].map(clean),
    stats: {
      passes: n,
      raised: lists.map((l) => l.length),
      kept: out.length,
      inEveryPass: n > 0 ? out.filter((k) => k._found_in_passes.length === n).length : 0,
      onlyIn,
      toVerify: out.filter((k) => k._needs_verification).length,
    },
  };
}

/**
 * Reads one pass's candidate files (comma-separated paths), each a JSON array or `{candidates:[...]}`,
 * and concatenates them in the order given. A file that is missing or does not parse throws, naming
 * it: a pass that silently contributed nothing would read as a pass that found nothing.
 * @param {string} list
 * @returns {any[]}
 */
export function readPassFiles(list) {
  return String(list || "").split(",").map((p) => p.trim()).filter(Boolean).flatMap((p) => {
    let raw;
    try {
      raw = JSON.parse(readFileSync(p, "utf8"));
    } catch (e) {
      throw new Error(`${p}: ${/** @type {Error} */ (e).message}`);
    }
    const candidates = Array.isArray(raw) ? raw : raw?.candidates;
    if (!Array.isArray(candidates)) throw new Error(`${p}: not a JSON array or {candidates:[...]}`);
    return candidates;
  });
}

/**
 * Whether a finding renders as an inline comment through the REAL payload -> render path.
 * @param {any} f @param {string} sha
 */
function rendersInline(f, sha) {
  try {
    renderComment(toInlineCommentPayload(f, { sha: SHA7.test(sha) ? sha : "0000000" }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Cut `text` to at most `max` chars at a word boundary, keeping backtick spans balanced.
 * @param {string} text @param {number} max
 */
function cutAtWord(text, max) {
  let t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length > max) {
    t = t.slice(0, max);
    const sp = t.lastIndexOf(" ");
    if (sp > max / 2) t = t.slice(0, sp);
  }
  if ((t.match(/`/g) || []).length % 2 === 1) t = t.replace(/`/g, "");
  return t.trim();
}

/**
 * The renderer-legal fallback for a verified BLOCKING finding whose verifier-authored prose still
 * breaks render-comment.mjs's caps after the one repair round: the title becomes a noun phrase
 * (no sentence punctuation, no pipe) of at most TITLE_MAX chars — synthesized from the body when
 * absent — and the body keeps at most two sentences within PROSE_MAX. Evidence past the ref cap,
 * an over-long UNVERIFIED reason, and a fix FENCE (a truncated patch would be a wrong patch) are
 * trimmed or removed. The claim itself, its severity, and its blocking flag never change.
 * @param {any} f
 * @returns {any}
 */
export function coerceShape(f) {
  const out = { ...f };
  const bodyFlat = String(f.body || "").replace(/\s+/g, " ").trim();
  const sentences = bodyFlat.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [bodyFlat];
  let body = cutAtWord(sentences.slice(0, 2).join(" "), PROSE_MAX - 1);
  if (!/[.!?]$/.test(body)) body = `${body.replace(/[,;:\s-]+$/, "")}.`;
  out.body = body;
  const titleSrc = f.title ? String(f.title) : bodyFlat;
  let title = titleSrc.replace(/\|/g, "/").replace(/[.!?;:]+(\s|$)/g, " ").replace(/\s+/g, " ").trim();
  title = cutAtWord(title, TITLE_MAX).replace(/[,\s-]+$/, "");
  if (sentenceCount(title) > 0) title = title.replace(/[.!?]/g, "");
  out.title = title;
  if (Array.isArray(f.evidence_anchors)) out.evidence_anchors = f.evidence_anchors.slice(0, EVIDENCE_REFS_MAX);
  if (f.unverified_reason) out.unverified_reason = cutAtWord(f.unverified_reason, UNVERIFIED_MAX);
  delete out.fence;
  return out;
}

/**
 * D4 / AC-10: the post-synthesis shape pre-flight (one repair round).
 * Maps every judgments.json candidate through the REAL `toInlineCommentPayload` -> `renderComment`
 * path — the exact code the posting run itself calls, not a second hand-rolled shape validator —
 * and reports which candidates would fail to render, naming the candidate's index and the FIELD
 * `render-comment.mjs`'s rejection names (its error messages open with the field, e.g. `TITLE is
 * 61 chars, over the 60-char cap`). A candidate that fails here failed closed live on arm C
 * (dash0hq/dash0#20230): "verifier-authored title/body exceeded comment-shape caps (not in
 * fan-out prompt)" — this is the mechanical check that would have caught it before verification
 * spend, not after.
 * @param {any} judgments
 * @returns {{ok: boolean, violations: {index: number, finder: string, field: string, reason: string}[]}}
 */
export function checkShape(judgments) {
  const candidates = Array.isArray(judgments?.candidates) ? judgments.candidates : [];
  const shaSrc = String(judgments?.head_sha || "");
  const sha = /^[0-9a-f]{7,40}$/.test(shaSrc) ? shaSrc.slice(0, 7) : "0000000";
  /** @type {{index: number, finder: string, field: string, reason: string}[]} */
  const violations = [];
  candidates.forEach((/** @type {any} */ c, /** @type {number} */ index) => {
    try {
      // finalizeReview tags a lens body ([lens:<name>]); the inline payload drops that tag for the footer's lens, so the shape check measures the untagged body.
      const payload = toInlineCommentPayload(lensTagged(c), { sha });
      renderComment(payload);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const m = /^([A-Z][A-Z_]{1,24})\b/.exec(msg);
      violations.push({ index, finder: c?.finder, field: m ? m[1] : "UNKNOWN", reason: msg });
    }
  });
  return { ok: violations.length === 0, violations };
}

// ── CLI ──

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string|boolean>} */
  const opts = { writer: "github" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // The union's value flags are declared one per branch, the shape L1 G43a reads a parser contract
    // from, because the docs invoke them in a bash block; every other flag keeps the generic parse.
    if (a === "--first-pass") opts.firstPass = argv[++i];
    else if (a === "--second-pass") opts.secondPass = argv[++i];
    else if (a === "--out") opts.out = argv[++i];
    else if (a === "--run-dir") opts.runDir = argv[++i];
    else if (a === "--self-test" || a === "--replay-fixtures" || a === "--dry-run" || a === "--no-telemetry" || a === "--skip-gates" || a === "--no-dispatch" || a === "--no-holistic" || a === "--no-fix-links" || a === "--fix-links") opts[a.slice(2)] = true;
    else if (a.startsWith("--")) { opts[a.slice(2)] = argv[i + 1]; i++; }
  }
  return opts;
}

function usage() {
  console.error("usage: finalize.mjs --context <ctx.json> --judgments <j.json> [--config <review.yaml>] --out-dir <dir> [--writer github|findings-bus] [--bus-path <file>] [--dry-run] [--no-telemetry] [--no-dispatch] [--no-holistic] [--skip-gates] [--no-fix-links] [--fix-links] [--self-test] [--replay-fixtures]\n"
    + "   or: finalize.mjs --dedupe-candidates <candidates.json> [--out <file>]\n"
    + "   or: finalize.mjs --first-pass <a.json,b.json> --second-pass <c.json,d.json> [--out <file>] [--run-dir <dir>]\n"
    + "   or: finalize.mjs --check-shape <judgments.json>");
}

// AC-11: the 5 report-body fixtures this replay drives — each backed by a
// scripts/eval/fixtures/finalize/{name}.{context,judgments}.json pair, crafted
// to make finalizeReview()'s real dispose/suppress/place/gate pipeline land on
// the exact payload scripts/eval/fixtures/report-body/{name}.json already
// encodes, then diffed byte-for-byte against {name}.expected.md.
const REPORT_BODY_FIXTURES = ["pass", "pass-ci-pending", "warn", "fail", "deep"];
// AC-11: the 4 inline-comment fixtures — each pair's judgments.json carries
// exactly one candidate that clears, and the replay maps finalizeReview()'s
// sole r.inline[0] through toInlineCommentPayload() before rendering.
const INLINE_COMMENT_FIXTURES = ["issue-blocking", "nitpick", "question-unverified", "suggestion-pseudo"];
const INLINE_COMMENT_SHA = "7389036"; // matches every inline-comment/*.expected.md's SHA verbatim

/**
 * A known, evidenced boundary (not a silent gap): scripts/eval/fixtures/report-body/deep.json's
 * own QUALITY string claims "below-bar 1" with a matching LOW_CONFIDENCE_FINDINGS array entirely
 * ABSENT from the same fixture — free text asserting a fact its own structured sibling contradicts.
 * render-report.mjs never cross-checks QUALITY's prose against LOW_CONFIDENCE_FINDINGS (only the
 * `posted inline N == FINDINGS.length` regex is enforced), so this shipped unnoticed; a real
 * finalizeReview() run cannot reproduce it, because THIS pipeline computes both from the SAME
 * advisoryDeferred array by construction (the real invariant every other fixture already proves:
 * pass/pass-ci-pending/warn/fail all replay byte-identical, INCLUDING fail.json's own below-bar
 * case with a populated LOW_CONFIDENCE_FINDINGS section). Reproducing deep.json's exact bytes
 * would mean deliberately breaking that invariant for one candidate — modeling the bug rather than
 * the renderer. AC-12 holds scripts/eval/fixtures/report-body/** byte-unchanged vs origin/main, so
 * this file cannot be corrected here either. Documented per the check-gaming-forbidden /
 * unsatisfiable-abort-affordance rule, not worked around.
 */
/** @type {Record<string, string>} */
const KNOWN_FIXTURE_DEFECTS = {
  deep: "scripts/eval/fixtures/report-body/deep.json QUALITY says \"below-bar 1\" with no "
    + "LOW_CONFIDENCE_FINDINGS entry backing it — a pre-existing fixture-internal inconsistency "
    + "(not a finalize.mjs defect); see finalize.mjs's runReplayFixtures() comment.",
};

const RENDER_REPORT_SCRIPT = join(HERE, "render-report.mjs");
const RENDER_POINTER_SCRIPT = join(HERE, "render-pointer.mjs");
const RENDER_COMMENT_SCRIPT = join(HERE, "render-comment.mjs");

/**
 * Spawns a renderer CLI (render-report.mjs / render-pointer.mjs / render-comment.mjs) against a
 * payload written to `<scratchDir>/<tag>.payload.json`. Shared by `--replay-fixtures` and the live
 * `main()` render step below — one spawn wrapper, one behavior, never two.
 * @param {string} scratchDir @param {string} script @param {any} payload @param {string} tag
 */
function renderVia(scratchDir, script, payload, tag) {
  const payloadPath = join(scratchDir, `${tag}.payload.json`);
  writeFileSync(payloadPath, JSON.stringify(payload, null, 2));
  const r = spawnSync(process.execPath, [script, payloadPath], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return { ok: r.status === 0, stdout: r.stdout || "", stderr: r.stderr || "" };
}

async function runReplayFixtures() {
  const repoRoot = join(HERE, "..", "..", "..");
  const finalizeFixturesDir = join(repoRoot, "scripts", "eval", "fixtures", "finalize");
  const reportBodyDir = join(repoRoot, "scripts", "eval", "fixtures", "report-body");
  const inlineCommentDir = join(repoRoot, "scripts", "eval", "fixtures", "inline-comment");
  const validateShapeScript = join(repoRoot, "scripts", "validate-report-shape.mjs");

  const scratchDir = join(scratchRoot(), "finalize-replay");
  mkdirSync(scratchDir, { recursive: true });

  let failed = 0;
  let knownDefects = 0;
  const results = [];

  for (const name of REPORT_BODY_FIXTURES) {
    const context = JSON.parse(readFileSync(join(finalizeFixturesDir, `${name}.context.json`), "utf8"));
    const judgments = JSON.parse(readFileSync(join(finalizeFixturesDir, `${name}.judgments.json`), "utf8"));
    const { payload } = finalizeReview({ context, judgments });
    const rendered = renderVia(scratchDir, RENDER_REPORT_SCRIPT, payload, `report-${name}`);
    const expected = readFileSync(join(reportBodyDir, `${name}.expected.md`), "utf8");
    const byteIdentical = rendered.ok && rendered.stdout === expected;

    let shapeOk = true;
    let shapeNote = "";
    if (rendered.ok) {
      const renderedPath = join(scratchDir, `report-${name}.rendered.md`);
      writeFileSync(renderedPath, rendered.stdout);
      const shape = spawnSync(process.execPath, [validateShapeScript, renderedPath], { encoding: "utf8" });
      shapeOk = shape.status === 0;
      shapeNote = shapeOk ? "" : (shape.stderr || "").trim();
    }

    const known = KNOWN_FIXTURE_DEFECTS[name];
    const ok = byteIdentical && shapeOk;
    if (ok) {
      console.log(`  ✓ report-body/${name}.expected.md — byte-identical, validate-report-shape.mjs conforms`);
    } else if (known) {
      knownDefects++;
      console.error(`  ⏭️ report-body/${name}.expected.md — KNOWN fixture defect, not a finalize.mjs gap: ${known}`);
    } else {
      failed++;
      console.error(`  ✗ report-body/${name}.expected.md — ${!rendered.ok ? `render-report.mjs failed: ${rendered.stderr}` : !byteIdentical ? "byte diff vs .expected.md" : `validate-report-shape.mjs: ${shapeNote}`}`);
    }
    results.push({ name, kind: "report-body", ok, known: Boolean(known) });
  }

  for (const name of INLINE_COMMENT_FIXTURES) {
    const context = JSON.parse(readFileSync(join(finalizeFixturesDir, `inline-${name}.context.json`), "utf8"));
    const judgments = JSON.parse(readFileSync(join(finalizeFixturesDir, `inline-${name}.judgments.json`), "utf8"));
    const { inline } = finalizeReview({ context, judgments, sha: INLINE_COMMENT_SHA });
    if (inline.length !== 1) {
      failed++;
      console.error(`  ✗ inline-comment/${name}.expected.md — expected exactly 1 inline finding, got ${inline.length}`);
      results.push({ name, kind: "inline-comment", ok: false, known: false });
      continue;
    }
    const commentPayload = toInlineCommentPayload(inline[0], { sha: INLINE_COMMENT_SHA });
    const rendered = renderVia(scratchDir, RENDER_COMMENT_SCRIPT, commentPayload, `inline-${name}`);
    const expected = readFileSync(join(inlineCommentDir, `${name}.expected.md`), "utf8");
    const ok = rendered.ok && rendered.stdout === expected;
    if (ok) {
      console.log(`  ✓ inline-comment/${name}.expected.md — byte-identical`);
    } else {
      failed++;
      console.error(`  ✗ inline-comment/${name}.expected.md — ${!rendered.ok ? `render-comment.mjs failed: ${rendered.stderr}` : "byte diff vs .expected.md"}`);
    }
    results.push({ name, kind: "inline-comment", ok, known: false });
  }

  console.log(`\nfinalize.mjs --replay-fixtures: ${results.filter((r) => r.ok).length}/${results.length} byte-identical`
    + (knownDefects > 0 ? `, ${knownDefects} known fixture defect(s) (not finalize.mjs gaps, see comment above)` : ""));

  if (failed > 0) {
    console.error(`\n${failed} unexplained mismatch(es) — this is a real finalize.mjs/renderer gap, not a known fixture defect.`);
    process.exit(1);
  }
  if (knownDefects > 0) {
    // AC-11's own ears text demands byte-identical replay against EVERY fixture with no carve-out —
    // a known, evidenced, non-finalize.mjs defect still means the check is unsatisfiable exactly as
    // specified. Exiting non-zero here is that honesty, not a bug: checks.yaml marks this AC
    // `unsatisfiable` with this same evidence rather than `pass`, per the abort-affordance rule.
    process.exit(1);
  }
  console.log("✓ finalize.mjs --replay-fixtures: all fixtures byte-identical");
}

async function selfTest() {
  let failed = 0;
  const check = (/** @type {string} */ label, /** @type {boolean} */ cond, /** @type {string} */ detail = "") => {
    if (!cond) { failed++; console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); }
    else console.log(`  ✓ ${label}`);
  };

  const patch = [
    "@@ -10,6 +10,8 @@",
    " unchanged line",
    " unchanged line",
    "+new line I want",
    "+another new line",
    " unchanged line",
    "-deleted line",
    " unchanged line",
  ].join("\n");

  const baseContext = {
    mode: "full", head_sha: "a1b2c3d", delta_lines: 8, routing: { tier: "deep" },
    workspace: { depthCapability: "checkout" },
    files: [{ filename: "a.ts", patch }],
    threads: [],
  };

  // R/A/Ac default to the SAME value as `final` (never an independent 90) — finalizeReview() now
  // recomputes `final` from R/A/Ac (recomputeFinal, thresholds.mjs) rather than trusting a
  // model-reported `final` blindly, and 0.4x + 0.3x + 0.3x == x for any x, so a test that
  // overrides only `final` (the overwhelming majority below) still gets the score it asked for
  // through the recompute, exactly as before that fix.
  const mkCandidate = (/** @type {any} */ over = {}) => {
    const final = over.final ?? 90;
    return {
      finder: "correctness", defect_class: "nil-deref", path: "a.ts", line: 12, symbol: "foo",
      claim: "x", bad_outcome: "y", evidence: ["e"], verify_by: "z",
      verdict: "confirmed", R: final, A: final, Ac: final, final,
      severity: "medium", prefix: "issue", blocking: false, title: "T", body: "B",
      materiality: true, category: "c",
      ...over,
    };
  };

  // Field-bridging gaps closed at the source. Five were named in ab/DISPATCH-READY.md's manual
  // patches (context.mode, a 7-char sha, render.at, non-empty SKIPPED_FILES, a length-capped
  // GATE_DESCRIPTION_DETAILS); two more (headSha, deltaLines) surfaced only when this file was
  // actually run against a real prepare-review.mjs context, per this task's own "prove it
  // end-to-end" mandate — every AC-11 fixture happens to already use the field names finalize.mjs
  // expected, so the fixture replay alone could never have found them. Each is proven here,
  // independently of the fixture replay above.
  {
    check("sha7 truncates a full 40-char hex sha to 7 lowercase chars",
      sha7("906A74781990f75607f0234de963fdbbc3953f2c") === "906a747");
    check("sha7 is a no-op on an already-7-char sha", sha7("a1b2c3d") === "a1b2c3d");
    check("sha7 leaves a non-hex placeholder untouched rather than truncating it into a fake sha",
      sha7("unknown") === "unknown");
  }
  {
    // context.headSha (prepare-review.mjs's real field) wins over context.head_sha (the
    // AC-11 fixtures' hand-crafted field) when both are present, and head_sha alone still works —
    // the fixture replay above depends on this fallback never regressing.
    const camel = finalizeReview({
      context: { ...baseContext, headSha: "deadbeef00000000000000000000000000000000", head_sha: undefined },
      judgments: { candidates: [], gates: { gate1: { status: "PASS", details: "d" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "d" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "s" },
    });
    check("headSha (real prepare-review.mjs field name) is read when present", camel.payload.RUN.sha === "deadbee");
    const snake = finalizeReview({
      context: baseContext, // baseContext above carries only head_sha, no headSha
      judgments: { candidates: [], gates: { gate1: { status: "PASS", details: "d" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "d" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "s" },
    });
    check("head_sha (AC-11 fixtures' hand-crafted field) still works as the fallback", snake.payload.RUN.sha === "a1b2c3d");
  }
  {
    // Same class of gap, found the same way: context.deltaLines (prepare-review.mjs's real
    // camelCase field) vs context.delta_lines (the AC-11 fixtures' hand-crafted field).
    const camel = finalizeReview({
      context: { ...baseContext, deltaLines: 8810, delta_lines: undefined },
      judgments: { candidates: [], gates: { gate1: { status: "PASS", details: "d" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "d" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "s" },
    });
    check("deltaLines (real prepare-review.mjs field name) is read when present", camel.payload.RUN.delta_lines === 8810);
    const snake = finalizeReview({
      context: { ...baseContext, delta_lines: 8 }, // baseContext carries no deltaLines
      judgments: { candidates: [], gates: { gate1: { status: "PASS", details: "d" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "d" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "s" },
    });
    check("delta_lines (AC-11 fixtures' hand-crafted field) still works as the fallback", snake.payload.RUN.delta_lines === 8);
  }
  {
    const noAt = { render: {} };
    const withAt = withRenderAt(noAt, "2026-09-25T12:00:00Z");
    check("withRenderAt injects the given `now` when render.at is absent", withAt.render.at === "2026-09-25T12:00:00Z");
    const already = { render: { at: "2020-01-01T00:00:00Z" } };
    check("withRenderAt never overwrites an already-set render.at", withRenderAt(already, "2026-09-25T12:00:00Z").render.at === "2020-01-01T00:00:00Z");
  }
  {
    // End-to-end: a context shaped exactly as prepare-review.mjs now emits it — top-level `mode`,
    // camelCase `headSha`/`deltaLines` (the REAL field names; the sixth and seventh field-bridging
    // gaps, found only by running this against a real prepare-review.mjs context in the plan's
    // end-to-end proof, since every hand-crafted AC-11 fixture happens to already use snake_case),
    // no render.at — renders a payload the renderer accepts with zero hand-bridging, proven at the
    // finalizeReview() + render-report.mjs boundary rather than asserted.
    const liveShapedContext = withRenderAt({
      mode: "full",
      headSha: "906a74781990f75607f0234de963fdbbc3953f2c",
      deltaLines: 3, routing: { tier: "deep" }, workspace: { depthCapability: "checkout" },
      files: [{ filename: "a.ts", patch }], threads: [],
    }, "2026-09-25T12:00:00Z");
    const judgments = { candidates: [], gates: { gate1: { status: "PASS", details: "matches the diff" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "docs unaffected" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "clean pass, no findings" };
    const r = finalizeReview({ context: liveShapedContext, judgments });
    check("RUN.mode passes through from prepare-review.mjs's top-level context.mode", r.payload.RUN.mode === "full");
    check("RUN.sha is exactly 7 lowercase hex chars from prepare-review.mjs's real camelCase headSha", r.payload.RUN.sha === "906a747");
    check("RUN.at is populated even though the live-shaped context never set render.at", r.payload.RUN.at === "2026-09-25T12:00:00Z");
    check("RUN.delta_lines reads prepare-review.mjs's real camelCase deltaLines", r.payload.RUN.delta_lines === 3);
    check("SKIPPED_FILES is never empty when the context supplies none", r.payload.SKIPPED_FILES === "none");
    const renderReportCheck = renderVia(scratchRoot(), RENDER_REPORT_SCRIPT, r.payload, "self-test-live-shaped");
    check("the resulting payload renders through render-report.mjs with zero manual edits",
      renderReportCheck.ok, renderReportCheck.stderr.trim());
  }

  // buildAutoRunAnomaly — ab/B/20230/1/meta.json: RUN_ANOMALY must never start with a glyph
  // (the renderer prepends its own ⚠️), and prepare-review.mjs's own anomalies[] were previously
  // dropped entirely rather than surfaced.
  {
    check("buildAutoRunAnomaly returns undefined when nothing anomalous happened",
      buildAutoRunAnomaly({ capApplied: false, contextAnomalies: [] }) === undefined);
    const capOnly = buildAutoRunAnomaly({ capApplied: true, depthCapability: "diff-only", contextAnomalies: [] });
    check("buildAutoRunAnomaly names the depth-capability cap, never with a leading glyph",
      typeof capOnly === "string" && !/^\s*[⚠️❌✅⏭️]/.test(capOnly) && capOnly.includes("diff-only"));
    const anomaliesOnly = buildAutoRunAnomaly({ capApplied: false, contextAnomalies: ["workspace ladder exhausted — DEPTH_CAPABILITY=diff-only, tier capped at standard"] });
    check("buildAutoRunAnomaly folds prepare-review.mjs's context.anomalies[] in, never with a leading glyph",
      typeof anomaliesOnly === "string" && !/^\s*[⚠️❌✅⏭️]/.test(anomaliesOnly) && anomaliesOnly.includes("1 prepare-time anomaly"));
    const both = buildAutoRunAnomaly({ capApplied: true, depthCapability: "diff-only", contextAnomalies: ["a", "b", "c"] });
    check("buildAutoRunAnomaly combines the cap note and the anomaly count when both apply",
      typeof both === "string" && both.includes("diff-only") && both.includes("3 prepare-time anomalies"));
    // The trace records the topology that ran, not the one budgeted at prepare time.
    check("a hybrid budget whose intent worker never delivered is recorded as in-context",
      effectiveTopology({ budget: { topology: "hybrid" } }) === "in-context"
        && effectiveTopology({ budget: { topology: "hybrid" }, dispatchUnavailable: true }) === "in-context");
    check("a hybrid budget with a delivered intent worker stays hybrid; in-context stays in-context",
      effectiveTopology({ budget: { topology: "hybrid" }, intentIsolated: true }) === "hybrid"
        && effectiveTopology({ budget: { topology: "in-context" } }) === "in-context"
        && effectiveTopology({}) === undefined);
    // The routing decision rides the run span: deep triggers (absent when none), delta scaling, and state source.
    check("routingAttrs records the triggers that fired, whether delta scaling applied, and the state status",
      JSON.stringify(routingAttrs({ triggers: ["D12", "D13"], deltaScaled: false }, "none")) === JSON.stringify({ triggers: "D12,D13", delta_scaled: false, state_status: "none" }));
    check("routingAttrs omits an empty trigger list and an unknown state status, and records nothing without routing",
      JSON.stringify(routingAttrs({ triggers: [], deltaScaled: true }, undefined)) === JSON.stringify({ delta_scaled: true })
        && JSON.stringify(routingAttrs(undefined, "read")) === "{}");
    check("routingAttrs records where the state record came from when it is known",
      JSON.stringify(routingAttrs({ triggers: ["D9"], deltaScaled: false }, "read", "lorekit")) === JSON.stringify({ triggers: "D9", delta_scaled: false, state_status: "read", state_source: "lorekit" }));
    // A/B iteration 2: --no-dispatch renders dispatch-topology.md's line from the budget.
    const noDispatch = buildAutoRunAnomaly({ capApplied: false, contextAnomalies: [], noDispatchAt: 0.8 });
    check("the no-dispatch line names the intent finder it could not isolate, with the effective thoroughness",
      typeof noDispatch === "string" && noDispatch.startsWith("no sub-agent dispatch available")
        && noDispatch.includes("the intent finder ran in-context") && noDispatch.includes("at effective thoroughness 0.8"));
    // Round 10: a delivered hybrid intent worker (the ledger folded it in) means nothing was lost.
    {
      const j0 = { candidates: [], gates: { gate1: { status: "PASS", details: "x" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "x" } },
        threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
      const hctx = { mode: "full", headSha: "abc1234def", routing: { tier: "deep" }, workspace: { depthCapability: "checkout" },
        budget: { topology: "hybrid", effectiveThoroughness: 0.8 }, dispatchUnavailable: true, anomalies: [] };
      const lost = String(finalizeReview({ context: hctx, judgments: j0 }).payload.RUN_ANOMALY || "");
      const kept = String(finalizeReview({ context: { ...hctx, intentIsolated: true }, judgments: j0 }).payload.RUN_ANOMALY || "");
      check("a delivered hybrid intent worker suppresses the no-dispatch line; a missing one keeps it",
        lost.includes("the intent finder ran in-context") && !kept.includes("the intent finder ran in-context"), `${lost} | ${kept}`);
    }
    // The `Progress` row: history comes from context.priorRun.rounds, and finalize reports this
    // run's own point as `round`, the value Step 4c stores in runs[].
    {
      const j0 = { candidates: [], gates: { gate1: { status: "PASS", details: "x" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "x" } },
        threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
      const base = { mode: "incremental", headSha: "abc1234def", priorRun: { priorSha: "70cf147aaaa" }, routing: { tier: "standard" }, anomalies: [] };
      const rounds = [{ sha: "70cf147", open: 4, blocking: 1 }];
      const withHistory = finalizeReview({ context: { ...base, priorRun: { ...base.priorRun, rounds } }, judgments: j0 });
      const without = finalizeReview({ context: base, judgments: j0 });
      check("ROUNDS reaches the payload from context.priorRun.rounds, and is absent with no history",
        JSON.stringify(withHistory.payload.ROUNDS) === JSON.stringify(rounds) && without.payload.ROUNDS === undefined);
      const handSupplied = finalizeReview({ context: { ...base, render: { ROUNDS: [{ sha: "1234567", open: 9, blocking: 9 }] } }, judgments: j0 });
      check("a hand-supplied context.render.ROUNDS is ignored — the history comes from the PR-state record only",
        handSupplied.payload.ROUNDS === undefined);
      check("finalize reports this run's worklist as `round` for the PR-state record",
        JSON.stringify(withHistory.round) === JSON.stringify({ open: 0, blocking: 0 }));
    }
    // The Checked and Reach rows build themselves from the run's own records
    // (finalize/reach.mjs); a caller-supplied context.render value still wins.
    {
      const j0 = { candidates: [], gates: { gate1: { status: "PASS", details: "x" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "x" } },
        threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
        scanned_files: ["src/r.ts", "src/a.ts"],
        impact_trace: [{ symbol: "retry", path: "src/r.ts", verified: ["src/a.ts"] }] };
      const impact = { symbols: [{ name: "retry", path: "src/r.ts", change: "signature", exported: true, consumer_files: 3,
        consumers: [{ path: "src/a.ts", line: 4 }, { path: "src/b.ts", line: 9 }] }], dependencies: [], overlaps: [] };
      const ctx = { mode: "full", headSha: "abc1234def", routing: { tier: "deep" }, anomalies: [],
        scopePaths: ["src/r.ts", "src/a.ts", "src/c.ts"], impact, target: { repo: "o/r" } };
      const auto = finalizeReview({ context: ctx, judgments: j0 }).payload;
      check("COVERAGE is derived from scanned_files against scopePaths",
        JSON.stringify(auto.COVERAGE) === JSON.stringify({ files_read: 2, files_total: 3 }));
      check("IMPACT is built from impact.json and impact_trace, one entry per consumer file",
        auto.IMPACT?.symbols?.[0]?.verified_unaffected === 1
          && JSON.stringify(auto.IMPACT?.symbols?.[0]?.consumers) === JSON.stringify([{ path: "src/a.ts", status: "verified" }, { path: "src/b.ts", status: "untraced" }]));
      const supplied = finalizeReview({ context: { ...ctx, render: { COVERAGE: { files_read: 1, files_total: 1 }, IMPACT: { symbols: [] } } }, judgments: j0 }).payload;
      // The auto-built slots must render with zero edits — a rejected IMPACT would cost the whole
      // report, so this goes through the real renderer with every IMPACT branch populated.
      {
        mkdirSync(scratchRoot(), { recursive: true });
        const wide = { ...impact,
          dependencies: [{ name: "stripe", from: "14.2.0", to: "16.0.1", semver_delta: "major", usage_sites: [{}, {}] },
            { name: "qs", from: "6.11.0", to: "6.12.1", semver_delta: "minor", direct: false, usage_sites: [] }],
          overlaps: [{ pr: 212, author: "alice", files: ["src/r.ts"], symbols: ["retry"] }, { pr: 9, author: "bob", files: ["docs/x.md"], symbols: [] }] };
        const e2e = finalizeReview({ context: { ...ctx, impact: wide, budget: { finders: { dependency: true } }, render: { at: "2026-10-02T06:00:00Z" } },
          judgments: { ...j0, summary: "Makes retry throw on exhaustion." } }).payload;
        const rendered = renderVia(scratchRoot(), RENDER_REPORT_SCRIPT, e2e, "self-test-auto-reach");
        check("an auto-built COVERAGE + IMPACT renders through render-report.mjs as Run rows",
          rendered.ok && /^\| Reach \| 1 changed export · /m.test(rendered.stdout)
            && rendered.stdout.includes("| Checked | 2 of 3 changed files read")
            && /^\| Overlapping PRs \| `retry` is also changed on \[#212\]/m.test(rendered.stdout)
            && !rendered.stdout.includes("docs/x.md"),
          rendered.stderr.trim() || rendered.stdout.split("\n").filter((l) => /^\| (Reach|Checked|Overlapping PRs) \|/.test(l)).join(" / "));
        check("an unused transitive bump renders as the omitted count in the Dependencies row, never as its own entry",
          rendered.ok && rendered.stdout.includes("<br>1 more dependency bump — transitive, no usage sites in this repo, not listed")
            && !rendered.stdout.includes("`qs`"), rendered.stderr.trim());
      }
      {
        const quietGraph = finalizeReview({ context: { ...ctx, impact: { symbols: [], modules: [], dependencies: [], overlaps: [] } }, judgments: j0 }).payload;
        const noGraph = finalizeReview({ context: { ...ctx, impact: undefined }, judgments: j0 }).payload;
        const diffOnly = finalizeReview({ context: { ...ctx, impact: undefined, workspace: { depthCapability: "diff-only" } }, judgments: j0 }).payload;
        check("an impact graph that reached nothing sends IMPACT {}; so does a diff-only run with no graph; no impact graph otherwise sends no IMPACT",
          JSON.stringify(quietGraph.IMPACT) === "{}" && JSON.stringify(diffOnly.IMPACT) === "{}" && !("IMPACT" in noGraph));
        const withModules = finalizeReview({ context: { ...ctx, impact: { modules: [{ path: "src/h.ts", importers: 2, importer_paths: ["src/a.ts", "src/b.ts"] }] },
          render: { at: "2026-10-02T06:00:00Z" } }, judgments: { ...j0, summary: "Reworks a private helper." } }).payload;
        const modRendered = renderVia(scratchRoot(), RENDER_REPORT_SCRIPT, withModules, "self-test-auto-modules");
        check("an auto-built module counts a changed file and its importers in the Reach row",
          modRendered.ok && modRendered.stdout.includes("| Reach | 1 changed file imported by 2 files, not traced<br>`src/h.ts` — imported by 2 files |"),
          modRendered.stderr.trim());
      }
      check("a caller-supplied COVERAGE / IMPACT wins over the auto-built one",
        JSON.stringify(supplied.COVERAGE) === JSON.stringify({ files_read: 1, files_total: 1 })
          && JSON.stringify(supplied.IMPACT) === JSON.stringify({ symbols: [] }));
    }
    // A/B iteration 2: a supplied RUN_ANOMALY used to REPLACE the computed one.
    const merged = mergeRunAnomaly("reviewer identity unknown", "1 prepare-time anomaly (x)");
    check("mergeRunAnomaly keeps a supplied anomaly AND the computed one",
      merged === "reviewer identity unknown — 1 prepare-time anomaly (x)");
    check("mergeRunAnomaly drops an exact repeat, so copying the computed text does not double it",
      mergeRunAnomaly("1 prepare-time anomaly (x)", "1 prepare-time anomaly (x)") === "1 prepare-time anomaly (x)");
    check("mergeRunAnomaly returns undefined when neither side has anything",
      mergeRunAnomaly(undefined, undefined) === undefined);
  }
  {
    // End to end through finalizeReview: a hybrid budget + dispatchUnavailable + a caller-supplied
    // RUN_ANOMALY all reach the payload, none replacing another.
    const ctx = {
      mode: "full", headSha: "abc1234def", routing: { tier: "deep" }, workspace: { depthCapability: "checkout" },
      budget: { topology: "hybrid", effectiveThoroughness: 0.5 }, dispatchUnavailable: true,
      anomalies: ["reviewer identity unknown (/user 401) — relation defaulted to cross"],
      render: { RUN_ANOMALY: "caller note" },
    };
    const j = { candidates: [], gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
    let anomaly = "";
    try { anomaly = String(finalizeReview({ context: ctx, judgments: j }).payload.RUN_ANOMALY || ""); } catch (e) { anomaly = `threw: ${/** @type {Error} */ (e).message}`; }
    check("finalizeReview merges caller note, the no-dispatch line, and prepare-time anomalies",
      anomaly.startsWith("caller note") && anomaly.includes("at effective thoroughness 0.5")
        && anomaly.includes("1 prepare-time anomaly"), anomaly.slice(0, 200));
  }

  // checkPostedInlineMatchesClaims — ab/B/20230/2's explicit ask for a cross-check proving this
  // class can never recur silently. Proven here to actually BITE: a synthetic mismatch (the shape
  // a future regression would produce) is asserted red, not just the happy path green.
  {
    const claimComment = { body: "issue (high): **T**\n\n<!-- fp:v2:correctness:logic:foo@a.ts -->" };
    const oneLinerComment = { body: "nitpick: minor note, no fingerprint" };

    const matched = checkPostedInlineMatchesClaims({
      renderedInlineComments: [claimComment, oneLinerComment], findingsCount: 1,
    });
    check("ok when the fingerprinted comment count matches FINDINGS.length exactly (1 claim + 1 one-liner posted, FINDINGS carries 1 row)",
      matched.ok === true);

    const oneLinerOnly = checkPostedInlineMatchesClaims({
      renderedInlineComments: [oneLinerComment], findingsCount: 0,
    });
    check("ok on a nitpick-only run (ab/B/20230/2's own shape) — zero claims posted, FINDINGS empty, never a false positive",
      oneLinerOnly.ok === true);

    // The regression this guard exists to catch: FINDINGS claims 1 row, but the ACTUAL rendered
    // write-plan comment carries no fingerprint (e.g. a future refactor that builds FINDINGS from
    // a different candidate set than toInlineCommentPayload's FP gating reads).
    const mismatch = checkPostedInlineMatchesClaims({
      renderedInlineComments: [oneLinerComment], findingsCount: 1,
    });
    check("FAILS CLOSED (ok: false) when FINDINGS claims a row the rendered write-plan comments don't back",
      mismatch.ok === false && mismatch.detail.includes("posted-inline mismatch"));

    // The inverse regression: a fingerprinted comment rendered that FINDINGS never counted.
    const overCounted = checkPostedInlineMatchesClaims({
      renderedInlineComments: [claimComment], findingsCount: 0,
    });
    check("also FAILS CLOSED when a claim comment rendered with no matching FINDINGS row",
      overCounted.ok === false);
  }

  // buildMemoriesUsed / memoriesSummaryFor — ab/B/20230/1/meta.json: MEMORIES_SUMMARY must be
  // the literal `<N> indexed` shape (never a hand-typed "used" string), computed from the SAME
  // array MEMORIES_USED renders so the two can never disagree.
  {
    const memory = {
      relevance_rules: [{ key: "rule::foo@a.ts", evidence: [1, 2] }],
      lessons_used: [
        { key: "hotspot::b.tsx", used_as: "finder pointer (re-verified)" },
        { key: "knowledge::useThing", used_as: "contradiction record respected" },
        { key: "aw-lessons::some-slug", used_as: "advisory context" },
      ],
    };
    const used = buildMemoriesUsed(memory);
    check("buildMemoriesUsed emits one row per relevance_rules + lessons_used entry", used.length === 4);
    check("a relevance_rules entry is always kind: rule", used[0].kind === "rule" && used[0].key === "rule::foo@a.ts");
    check("a lessons_used entry derives kind from its hotspot:: key prefix", used[1].kind === "hotspot");
    check("a lessons_used entry derives kind from its knowledge:: key prefix", used[2].kind === "knowledge");
    check("a lessons_used entry with neither prefix defaults to kind: lesson", used[3].kind === "lesson");
    check("note is populated from used_as", used[1].note === "finder pointer (re-verified)");
    check("evidence is carried through as an array of PR numbers", Array.isArray(used[0].evidence) && used[0].evidence[0] === 1);

    check("memoriesSummaryFor is the literal `<N> indexed` shape, matching MEMORIES_USED.length exactly",
      memoriesSummaryFor(used) === "4 indexed");
    check("memoriesSummaryFor never contains the word 'used' — render-report.mjs derives that half from MEMORIES_USED.length",
      !/\bused\b/.test(memoriesSummaryFor(used)));
    check("memoriesSummaryFor defaults sensibly with no records", memoriesSummaryFor([]) === "no relevance rules or lessons consulted");
    check("memoriesSummaryFor counts memory.indexed when it exceeds the used count, never fewer than used",
      memoriesSummaryFor(used, 150) === "150 indexed" && memoriesSummaryFor(used, 2) === "4 indexed" && memoriesSummaryFor([], 7) === "7 indexed");

    // End-to-end: a live-shaped context whose judgments carry real memory reads — proving the
    // exact run-1 shape (relevance_rules empty, lessons_used populated) renders with zero manual
    // authoring of MEMORIES_SUMMARY/MEMORIES_USED.
    const liveShapedMemory = withRenderAt({
      mode: "full", headSha: "906a74781990f75607f0234de963fdbbc3953f2c",
      deltaLines: 3, routing: { tier: "deep" }, workspace: { depthCapability: "checkout" },
      files: [], threads: [],
    }, "2026-09-25T12:00:00Z");
    const memJudgments = {
      candidates: [],
      gates: { gate1: { status: "PASS", details: "d" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "d" } },
      threads: [],
      memory: { relevance_rules: [], lessons_used: [{ key: "hotspot::x.tsx", used_as: "finder pointer (re-verified)" }] },
      summary: "s",
    };
    const rMem = finalizeReview({ context: liveShapedMemory, judgments: memJudgments });
    check("RUN.memoriesSummary is computed as `1 indexed`, matching the single lessons_used entry", rMem.payload.MEMORIES_SUMMARY === "1 indexed");
    check("payload.MEMORIES_USED carries the one lesson, tagged kind: hotspot from its key prefix",
      rMem.payload.MEMORIES_USED.length === 1 && rMem.payload.MEMORIES_USED[0].kind === "hotspot");
    const memRenderCheck = renderVia(scratchRoot(), RENDER_REPORT_SCRIPT, rMem.payload, "self-test-memories");
    check("the memories payload renders through render-report.mjs with zero manual edits", memRenderCheck.ok, memRenderCheck.stderr.trim());
  }

  // memoryTelemetryItems — the run trace's memory events: every memory the review used or read,
  // one item each, carrying the LoreKit id the user opens it by.
  {
    const ID_RULE = "9b2c1d34-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    const ID_KNOW = "cb10f4e2-eaf1-48e1-933c-e633a23e2716";
    const FP = "correctness:nil-deref:-@src/a.ts";
    const memory = {
      relevance_rules: [
        { id: ID_RULE, scope: "repo::o/r", key: `reviewer-comment-relevance::rule::${FP}`, fp: FP, kind: "suppress", seen_count: 4, evidence: [{ pr: 1 }] },
        { id: "22222222-3333-4444-8555-666666666666", scope: "repo::o/r", key: "reviewer-comment-relevance::rule::idle", fp: "x:y:-@idle.ts", kind: "suppress" },
      ],
      lessons_used: [
        { key: "hotspot::src/a.ts", used_as: "finder pointer (re-verified)" },
        { id: ID_KNOW, scope: "repo::o/r", key: "knowledge::retry@src/b.ts", used_as: "contract checked against callers" },
      ],
      read: [
        { id: ID_KNOW, scope: "repo::o/r", key: "knowledge::retry@src/b.ts" },
        { scope: "repo::o/r", key: "hotspot::src/a.ts" },
        { id: "11111111-2222-4333-8444-555555555555", scope: "global", key: "reviewer-lessons::prefer-guard-clauses" },
        { scope: "repo::o/r", key: "reviewer-comment-relevance::rule::x" },
        { note: "nothing identifies me" },
      ],
    };
    const suppressedFindings = [{ _suppressed_by_fp: FP }, { _suppressed_by_fp: FP }, { _suppressed_by_fp: "other" }];
    const items = memoryTelemetryItems(memory, suppressedFindings);
    const by = (/** @type {string} */ key) => items.find((it) => it.key === key);
    check("memoryTelemetryItems: one item per memory across the three arrays, an entry with no id and no key dropped",
      items.length === 6, JSON.stringify(items.map((it) => it.key)));
    check("memoryTelemetryItems: a rule carries its id, fingerprint, direction, seen count, and the findings it suppressed this run",
      by(`reviewer-comment-relevance::rule::${FP}`)?.id === ID_RULE && by(`reviewer-comment-relevance::rule::${FP}`)?.kind === "rule"
        && by(`reviewer-comment-relevance::rule::${FP}`)?.action === "suppress" && by(`reviewer-comment-relevance::rule::${FP}`)?.suppressed === 2
        && by(`reviewer-comment-relevance::rule::${FP}`)?.seen_count === 4 && by(`reviewer-comment-relevance::rule::${FP}`)?.fingerprint === FP);
    check("memoryTelemetryItems: a used memory that was also read is one item, used and read, gaining the scope the read entry knew",
      by("knowledge::retry@src/b.ts")?.used === true && by("knowledge::retry@src/b.ts")?.read === true
        && by("hotspot::src/a.ts")?.used === true && by("hotspot::src/a.ts")?.read === true && by("hotspot::src/a.ts")?.scope === "repo::o/r"
        && by("hotspot::src/a.ts")?.note === "finder pointer (re-verified)");
    check("memoryTelemetryItems: a read-only memory is read, not used, with its kind from its key",
      by("reviewer-lessons::prefer-guard-clauses")?.used === false && by("reviewer-lessons::prefer-guard-clauses")?.read === true
        && by("reviewer-lessons::prefer-guard-clauses")?.kind === "lesson" && by("reviewer-comment-relevance::rule::x")?.kind === "rule");
    check("memoryTelemetryItems: used memories come first",
      items.slice(0, 3).every((it) => it.used) && items.slice(3).every((it) => !it.used));
    check("memoryTelemetryItems: a relevance rule that changed nothing is read, not used",
      by("reviewer-comment-relevance::rule::idle")?.used === false && by("reviewer-comment-relevance::rule::idle")?.read === true
        && by("reviewer-comment-relevance::rule::idle")?.kind === "rule");
    {
      const usedRules = items.filter((it) => it.kind === "rule" && it.used).map((it) => `${it.scope}::${it.key}`).sort();
      const ruleRefs = new Set(memory.relevance_rules.map((r) => `${r.scope}::${r.key}`));
      const citedRules = citedRefs(memory, suppressedFindings).filter((ref) => ruleRefs.has(ref)).sort();
      check("memoryTelemetryItems and citedRefs agree on which rules shaped the review",
        usedRules.length > 0 && JSON.stringify(usedRules) === JSON.stringify(citedRules),
        `used=${JSON.stringify(usedRules)} cited=${JSON.stringify(citedRules)}`);
    }
    check("memoryTelemetryItems: the same key in another scope is another memory",
      memoryTelemetryItems({ relevance_rules: [], lessons_used: [{ scope: "global", key: "k" }], read: [{ scope: "repo::o/r", key: "k" }] }).length === 2);
    check("memoryTelemetryItems: an empty memory is no items", memoryTelemetryItems({ relevance_rules: [], lessons_used: [] }).length === 0);
  }

  // citedRefs — the Step 4c state write's LoreKit `cited`: only memories that shaped the review,
  // as `scope::key`, never a ref built from a key alone.
  {
    const FP = "correctness:nil-deref:-@src/a.ts";
    const memory = {
      relevance_rules: [
        { scope: "repo::o/r", key: `reviewer-comment-relevance::rule::${FP}`, fp: FP, kind: "suppress" },
        { scope: "repo::o/r", key: "reviewer-comment-relevance::rule::idle", fp: "x:y:-@b.ts", kind: "suppress" },
        { scope: "global", key: "reviewer-comment-relevance::nitpick:map-vs-record", fingerprint: "nitpick:map-vs-record", action: "downgrade" },
      ],
      lessons_used: [
        { scope: "repo::o/r", key: "hotspot::src/a.ts", used_as: "finder pointer" },
        { key: "orphan-lesson", used_as: "no scope" },
        { scope: "repo::o/r", key: "hotspot::src/a.ts", used_as: "named twice" },
      ],
      read: [{ scope: "repo::o/r", key: "knowledge::retry@src/b.ts" }],
    };
    const refs = citedRefs(memory, [{ _suppressed_by_fp: FP }]);
    check("citedRefs: a rule that suppressed a finding or carries an applied action is cited; a rule that changed nothing is not",
      refs.includes(`repo::o/r::reviewer-comment-relevance::rule::${FP}`) && refs.includes("global::reviewer-comment-relevance::nitpick:map-vs-record")
        && !refs.some((r) => r.endsWith("::idle")), JSON.stringify(refs));
    // The shape a live run wrote (dash0hq/dash0#24070): no fingerprint, and an action that says none.
    const idleNote = { scope: "repo::o/r", key: "reviewer-comment-relevance::correctness:x", action: "none (seen_count < 2, no promotion)" };
    check("citedRefs: an action that is not drop/downgrade/promote is not an applied action, a bare amplify direction included",
      citedRefs({ relevance_rules: [idleNote] }).length === 0 && citedRefs({ relevance_rules: [{ ...idleNote, action: "amplify" }] }).length === 0
        && citedRefs({ relevance_rules: [{ ...idleNote, action: "Promote" }] }).length === 1);
    check("buildMemoriesUsed with a run outcome lists only the rules that acted; without one, every rule",
      buildMemoriesUsed({ ...memory, relevance_rules: [...memory.relevance_rules, idleNote] }, { suppressed: [{ _suppressed_by_fp: FP }] }).filter((m) => m.kind === "rule").length === 2
        && buildMemoriesUsed(memory, { suppressed: [] }).filter((m) => m.kind === "rule").length === 1
        && buildMemoriesUsed(memory).filter((m) => m.kind === "rule").length === memory.relevance_rules.length);
    check("citedRefs: every used lesson is cited once, as scope::key; one with no scope and a read-only memory are not",
      refs.filter((r) => r === "repo::o/r::hotspot::src/a.ts").length === 1 && !refs.some((r) => r.includes("orphan-lesson"))
        && !refs.some((r) => r.includes("knowledge::retry")) && refs.length === 3, JSON.stringify(refs));
    check("citedRefs: at most CITED_MAX refs, and an empty memory cites nothing",
      citedRefs({ relevance_rules: [], lessons_used: Array.from({ length: 40 }, (_, i) => ({ scope: "global", key: `k${i}` })) }).length === CITED_MAX
        && CITED_MAX === 32 && citedRefs({ relevance_rules: [], lessons_used: [] }).length === 0 && citedRefs(undefined).length === 0);
    const rCited = finalizeReview({
      context: withRenderAt({ mode: "full", headSha: "906a74781990f75607f0234de963fdbbc3953f2c", deltaLines: 3, routing: { tier: "deep" }, workspace: { depthCapability: "checkout" }, files: [], threads: [] }, "2026-09-25T12:00:00Z"),
      judgments: { candidates: [], gates: { gate1: { status: "PASS", details: "d" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "d" } }, threads: [],
        memory: { relevance_rules: [], lessons_used: [{ scope: "repo::o/r", key: "hotspot::x.tsx", used_as: "finder pointer" }] }, summary: "s" },
    });
    check("finalizeReview returns citedRefs, so finalize-result.json carries what Step 4c cites",
      JSON.stringify(rCited.citedRefs) === JSON.stringify(["repo::o/r::hotspot::x.tsx"]));
  }

  // hydrateFilePatches — the real "context.files has empty patch" gap (ab/B/20230/1/meta.json).
  {
    const scratchDir = join(scratchRoot(), "finalize-hydrate-self-test");
    mkdirSync(scratchDir, { recursive: true });
    const sidecarPath = join(scratchDir, "pr-files.json");
    writeFileSync(sidecarPath, [
      JSON.stringify({ filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n+x\n y" }),
      JSON.stringify({ filename: "b.ts", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n+y\n z" }),
    ].join("\n") + "\n", "utf8");

    const stripped = hydrateFilePatches({
      files: [{ filename: "a.ts", additions: 1, deletions: 0 }, { filename: "b.ts", additions: 1, deletions: 0 }],
      paths: { files: sidecarPath },
    });
    check("hydrateFilePatches re-populates patch from the paths.files sidecar",
      stripped.files[0].patch === "@@ -1,1 +1,2 @@\n+x\n y" && stripped.files[1].patch === "@@ -1,1 +1,2 @@\n+y\n z");

    const viaFilesPath = hydrateFilePatches({
      files: [{ filename: "a.ts" }],
      filesPath: sidecarPath, // the older/alternate field name — same sidecar
    });
    check("hydrateFilePatches also accepts the filesPath field name (not just paths.files)",
      viaFilesPath.files[0].patch === "@@ -1,1 +1,2 @@\n+x\n y");

    const alreadyInline = hydrateFilePatches({
      files: [{ filename: "a.ts", patch: "already here" }],
      paths: { files: sidecarPath },
    });
    check("hydrateFilePatches is a no-op when every file already carries a patch (--inline-payloads)",
      alreadyInline.files[0].patch === "already here");

    {
      mkdirSync(scratchRoot(), { recursive: true });
      const impactSidecar = join(scratchRoot(), `finalize-impact-${process.pid}.json`);
      writeFileSync(impactSidecar, JSON.stringify({ symbols: [{ name: "f" }] }));
      const hydrated = hydrateImpact({ paths: { impact: impactSidecar } });
      const missing = hydrateImpact({ paths: { impact: join(scratchRoot(), "finalize-impact-missing.json") } });
      check("hydrateImpact loads paths.impact, and a missing sidecar degrades to no impact (no throw)",
        hydrated.impact?.symbols?.[0]?.name === "f" && missing.impact === undefined);
      rmSync(impactSidecar, { force: true });
    }
    const noSidecar = hydrateFilePatches({ files: [{ filename: "a.ts" }] });
    check("hydrateFilePatches degrades to the pre-fix behavior (patch-less) when no sidecar path is given, never throws",
      noSidecar.files[0].patch === undefined);

    const missingSidecar = hydrateFilePatches({
      files: [{ filename: "a.ts" }],
      paths: { files: join(scratchDir, "does-not-exist.json") },
    });
    check("hydrateFilePatches degrades gracefully when the sidecar file is unreadable, never throws",
      missingSidecar.files[0].patch === undefined);

    const notInSidecar = hydrateFilePatches({
      files: [{ filename: "c-not-in-sidecar.ts" }],
      paths: { files: sidecarPath },
    });
    check("hydrateFilePatches leaves a file absent from the sidecar untouched rather than inventing a patch",
      notInSidecar.files[0].patch === undefined);

    // End-to-end: the same field-bridging proof as the "live-shaped" block above, but now with
    // patch-less files (as prepare-review.mjs actually emits by default) plus the sidecar main()
    // reads — proving the SAME candidate that was anchorless in arm B's run now line-validates.
    const liveShapedNoPatch = withRenderAt({
      mode: "full", headSha: "906a74781990f75607f0234de963fdbbc3953f2c",
      deltaLines: 3, routing: { tier: "deep" }, workspace: { depthCapability: "checkout" },
      files: [{ filename: "a.ts" }], threads: [],
      paths: { files: sidecarPath },
    }, "2026-09-25T12:00:00Z");
    const hydrated = hydrateFilePatches(liveShapedNoPatch);
    const j = {
      candidates: [mkCandidate({ final: 95, path: "a.ts", line: 1 })],
      gates: { gate1: { status: "PASS", details: "d" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "d" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "s",
    };
    const rNoHydrate = finalizeReview({ context: liveShapedNoPatch, judgments: j });
    const rHydrated = finalizeReview({ context: hydrated, judgments: j });
    check("without hydration, a candidate on a patch-less context.files entry lands anchorless",
      rNoHydrate.anchorless.length === 1 && rNoHydrate.inline.length === 0);
    check("with hydration, the SAME candidate line-validates and clears to inline",
      rHydrated.anchorless.length === 0 && rHydrated.inline.length === 1);
  }

  // AC-10 case: defer band edges (t-15, the 50 floor, t).
  {
    const judgments = { candidates: [mkCandidate({ final: 65, prefix: "issue", verdict: "plausible" })], gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
    const r = finalizeReview({ context: baseContext, judgments });
    check("defer band lower edge (final == threshold-15) is deferred, not dropped or cleared", r.advisoryDeferred.length === 1 && r.inline.length === 0);
    const confirmed = finalizeReview({ context: baseContext, judgments: { ...judgments, candidates: [mkCandidate({ final: 65, prefix: "issue", verdict: "confirmed" })] } });
    check("the same near-miss candidate, CONFIRMED by the verifier, posts inline instead of deferring", confirmed.inline.length === 1 && confirmed.advisoryDeferred.length === 0, `inline=${confirmed.inline.length} advisory=${confirmed.advisoryDeferred.length}`);
  }

  // AC-10 case: praise, question, and nitpick drops.
  {
    const judgments = {
      candidates: [
        mkCandidate({ finder: "quality", line: 11, final: 60, prefix: "praise" }),
        mkCandidate({ finder: "quality", line: 14, final: 60, prefix: "question" }),
        mkCandidate({ finder: "quality", line: 10, final: 60, prefix: "nitpick" }),
      ],
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("a near-miss praise/question/nitpick is dropped, never deferred or inline", r.confidenceDropped.length === 3 && r.advisoryDeferred.length === 0 && r.inline.length === 0);
  }

  // ab/B/20230/2's real defect: a run where the ONLY cleared candidate is a nitpick (a one-liner,
  // not a CLAIM_PREFIXES member) — it still clears the threshold and posts inline (write-plan
  // carries a real comment for it), but earns no FINDINGS[] table row (title is forbidden on a
  // one-liner by render-comment.mjs's own contract, and FINDINGS[].title is required by render-
  // report.mjs — the two renderers agree a one-liner cannot be a table row). The headline used to
  // read a bare "No findings — N gates need attention", which — sitting right next to a write-plan
  // that DID post a comment — reads as "nothing happened" when something did.
  {
    const judgments = {
      candidates: [
        mkCandidate({ finder: "quality", defect_class: "maintainability", line: 12, final: 97, severity: "low", prefix: "nitpick", blocking: false, title: undefined }),
      ],
      gates: { gate1: { status: "WARN", details: "Omits the new keyboard model from the description." }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "The change is documented well enough to follow." } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "Keyboard model is sound and well tested.",
    };
    const r = finalizeReview({ context: withRenderAt(baseContext, "2026-09-25T12:00:00Z"), judgments });
    check("the sole cleared candidate is a posted one-liner: FINDINGS stays empty (it earns no table row)",
      r.payload.FINDINGS.length === 0);
    check("…but it DOES clear and post inline — write-plan carries a real comment for it",
      r.inline.length === 1 && (r.payload.NOTES || []).length === 1);
    // A/B iteration 4: a POSTED note is never listed under "too minor to comment on".
    check("the posted note lands in NOTES, not in the unposted ADDITIONAL_FINDINGS list",
      r.payload.ADDITIONAL_FINDINGS.length === 0);
    const rendered = renderVia(scratchRoot(), RENDER_REPORT_SCRIPT, r.payload, "self-test-nitpick-only-headline");
    check("the payload renders through render-report.mjs with zero manual edits", rendered.ok, rendered.stderr.trim());
    check("the headline counts the posted note instead of reading as if nothing happened",
      rendered.ok && /^### ✅ No issues found · 1 note$/m.test(rendered.stdout)
        && /^\*\*Before merge:\*\* /m.test(rendered.stdout));
    check("the rendered report lists it under the posted-notes accordion, not the too-minor one",
      rendered.ok && /<summary>Notes \(1\) — posted inline<\/summary>/.test(rendered.stdout)
        && !/too minor to comment on/.test(rendered.stdout));
  }

  // AC-10 case: suppression >=3/>=2 + never-suppressible.
  {
    const cand = mkCandidate({ final: 95 });
    const fpMod = await import(pathToFileURL(join(HERE, "fingerprint.mjs")).href);
    const fp = fpMod.buildFingerprint({ finder: cand.finder, defectClass: cand.defect_class, symbol: cand.symbol, path: cand.path });
    const rule = { fp, kind: "suppress", evidence: [{ pr: 1 }, { pr: 1 }, { pr: 2 }] };
    const judgments = {
      candidates: [cand],
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [rule], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("an active suppress rule (>=3 signals, >=2 PRs) suppresses a cleared non-blocking finding", r.suppressed.length === 1 && r.inline.length === 0);

    const blockingCand = mkCandidate({ final: 95, blocking: true });
    const judgments2 = { ...judgments, candidates: [blockingCand] };
    const r2 = finalizeReview({ context: baseContext, judgments: judgments2 });
    check("a (blocking) finding is never suppressed even under an active rule", r2.suppressed.length === 0 && r2.inline.length === 1);
  }

  // AC-10 case: the per-file and 20-total caps with blocking exempt.
  {
    // 10 distinct findings (distinct symbol + line, so dedupe never merges them),
    // all in the SAME file, all within the patch's valid RIGHT-side range 1..20.
    const many = Array.from({ length: 10 }, (_, i) => mkCandidate({ symbol: `sym${i}`, line: 2 + i, final: 95 - i, body: `distinct finding body number ${i} of ten, unrelated to the others` }));
    const patchWide = ["@@ -1,20 +1,20 @@"].concat(Array.from({ length: 20 }, () => " line")).join("\n");
    const wideContext = { ...baseContext, files: [{ filename: "a.ts", patch: patchWide }] };
    const judgments = {
      candidates: many,
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: wideContext, judgments, profile: "balanced" });
    check("the balanced per-file cap (5) defers overflow within one file", r.inline.length === 5 && r.deferred.length === 5, `inline=${r.inline.length} deferred=${r.deferred.length}`);
  }

  // review-config.md § Run-level knobs: the base commit's review config (context.reviewConfig)
  // selects the bar. One medium finding at 72 sits between assertive's 70 and balanced's 80.
  {
    const judgments = {
      candidates: [mkCandidate({ final: 72, verdict: "plausible" })],
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const assertiveCtx = { ...baseContext, reviewConfig: { profile: "assertive", severityThresholds: null, flatThreshold: null } };
    const tierCtx = { ...baseContext, reviewConfig: { profile: null, severityThresholds: { medium: 72 }, flatThreshold: null } };
    const ra = finalizeReview({ context: assertiveCtx, judgments, ...reviewConfigOptions(assertiveCtx) });
    const rt = finalizeReview({ context: tierCtx, judgments, ...reviewConfigOptions(tierCtx) });
    const rb = finalizeReview({ context: baseContext, judgments, ...reviewConfigOptions(baseContext) });
    check("context.reviewConfig profile: assertive posts a 72 medium finding inline", ra.inline.length === 1, `inline=${ra.inline.length}`);
    check("context.reviewConfig severity_thresholds.medium: 72 posts the same finding inline", rt.inline.length === 1, `inline=${rt.inline.length}`);
    check("a context with no reviewConfig keeps balanced and holds the 72 finding back as advisory", rb.inline.length === 0 && rb.advisoryDeferred.length === 1, `inline=${rb.inline.length} advisory=${rb.advisoryDeferred.length}`);
    const src = readFileSync(fileURLToPath(import.meta.url), "utf8");
    const at = src.lastIndexOf("const result = finalizeReview({");
    const cliCall = src.slice(at, at + 400);
    check("the CLI passes reviewConfigOptions(context) into finalizeReview — the bar the repo configured reaches the live run",
      /\.\.\.reviewConfigOptions\(context\)/.test(cliCall));
  }

  // AC-10 case: retarget at delta 3 and a drop at delta 4.
  {
    const judgments = {
      candidates: [mkCandidate({ line: 18, final: 95 })], // nearest valid line is 15, delta 3
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("a finding whose line is delta-3 from the nearest valid line retargets and posts", r.inline.length === 1 && r.inline[0].line === 15);

    const judgments2 = { ...judgments, candidates: [mkCandidate({ line: 19, final: 95 })] }; // delta 4
    const r2 = finalizeReview({ context: baseContext, judgments: judgments2 });
    check("a finding whose line is delta-4 from the nearest valid line drops as anchorless", r2.anchorless.length === 1 && r2.inline.length === 0);
  }

  // AC-10 case: an anchorless undiffable path.
  {
    const judgments = {
      candidates: [mkCandidate({ path: "nonexistent.ts", final: 95 })],
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("a candidate whose path is not in the PR changeset is anchorless and dropped", r.anchorless.length === 1 && r.anchorless[0]._line_validity_reason === "file not in PR changeset");
  }

  // AC-10 case: Gate 3 ✅/⚠️/❌.
  {
    const openBlockingContext = { ...baseContext, threads: [{ thread_id: "t1", root_body: "issue: this breaks auth (blocking)", author: "bot", replies: [] }] };
    const judgments = {
      candidates: [],
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: openBlockingContext, judgments });
    check("Gate 3 reaches FAIL through the full orchestration on an open unanswered blocking thread", r.gates.g3.status === "FAIL" && r.verdict === "FAIL");
  }

  // AC-10 case: Gate 2 red CI -> PASS (CI has no input to the orchestration at all).
  {
    const judgments = {
      candidates: [],
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("with everything else clean, the verdict is PASS regardless of CI (finalizeReview takes no ci parameter)", r.verdict === "PASS");
  }

  // AC-10 case: --skip-gates ⏭️.
  {
    const judgments = { candidates: [mkCandidate({ final: 95 })], gates: {}, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
    const r = finalizeReview({ context: baseContext, judgments, skipGates: true });
    check("--skip-gates renders every gate SKIPPED and the finding still posts inline (Gate 6 is inline review, never skipped by this flag's own semantics upstream — but the GATE table itself is skipped)", r.gates.verdict === "SKIPPED" && r.inline.length === 1);
  }

  // The identity invariant: cleared - suppressed - anchorless - deferred(over cap) == inline.
  {
    const judgments = { candidates: [mkCandidate({ final: 95 })], gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
    const r = finalizeReview({ context: baseContext, judgments });
    check("finalize never violates cleared - suppressed - anchorless - deferred == posted", r.identityHolds === true);
  }

  // Item 4 (A/B round 2) — the reproduction fixture: a final=67.5, severity=low issue: candidate.
  // balanced profile: threshold("low")=90, deferFloor(90)=max(90-15,50)=75; 67.5 < 75 -> "drop"
  // (confidenceDropped), exactly the real defect's shape. Before this delta it vanished — no
  // report line, no count, nowhere. After: it is named in QUALITY_DROPPED, and the
  // disposition-completeness check accounts for it without throwing.
  {
    const judgments = {
      candidates: [mkCandidate({ final: 67.5, severity: "low", prefix: "issue" })],
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("the 67.5/low reproduction: candidate lands in confidenceDropped, not inline or deferred",
      r.confidenceDropped.length === 1 && r.inline.length === 0 && r.advisoryDeferred.length === 0);
    check("the 67.5/low reproduction: QUALITY_DROPPED now names it (\"1 below-bar\") instead of vanishing",
      r.payload.QUALITY_DROPPED === "1 below-bar");
  }

  // assertEveryCandidateDisposed: pure unit coverage on the six-bucket disposition contract.
  {
    const c = (/** @type {number} */ i) => ({ _orig_index: i });
    check("three candidates, each in exactly one bucket, passes", (() => {
      try {
        assertEveryCandidateDisposed(3, { "posted inline": [c(0)], "deferred": [c(1)], "merged": [c(2)] });
        return true;
      } catch { return false; }
    })());
    check("a candidate present in NO bucket throws (silently dropped)", (() => {
      try {
        assertEveryCandidateDisposed(2, { "posted inline": [c(0)] });
        return false;
      } catch (e) { return /no disposition/.test(/** @type {Error} */(e).message); }
    })());
    check("a candidate present in TWO buckets throws (double-counted)", (() => {
      try {
        assertEveryCandidateDisposed(1, { "posted inline": [c(0)], "suppressed": [c(0)] });
        return false;
      } catch (e) { return /double-counted/.test(/** @type {Error} */(e).message); }
    })());
    check("a candidate object with no _orig_index throws rather than silently mis-accounting", (() => {
      try {
        assertEveryCandidateDisposed(1, { "posted inline": [{ path: "a.ts" }] });
        return false;
      } catch (e) { return /no _orig_index/.test(/** @type {Error} */(e).message); }
    })());
  }

  // buildAutoQualityDropped: the QUALITY_DROPPED formatter, pure.
  {
    check("buildAutoQualityDropped returns null when nothing was dropped (no line rendered)",
      buildAutoQualityDropped({ confidenceDropped: [], anchorless: [] }) === null);
    check("buildAutoQualityDropped names below-bar alone",
      buildAutoQualityDropped({ confidenceDropped: [{}, {}], anchorless: [] }) === "2 below-bar");
    check("buildAutoQualityDropped names anchorless alone",
      buildAutoQualityDropped({ confidenceDropped: [], anchorless: [{}] }) === "1 anchorless");
    check("buildAutoQualityDropped names both when both are non-empty",
      buildAutoQualityDropped({ confidenceDropped: [{}], anchorless: [{}, {}] }) === "1 below-bar, 2 anchorless");
  }

  // buildAutoCiNote: Gate 2's `CI — …` line was only ever rendered when a caller hand-supplied
  // context.render.CI_NOTE, although prepare-review.mjs already reads the checks table into
  // context.checks.raw. The table below is `gh pr checks`'s real non-TTY shape (trailing
  // description column included).
  {
    const row = (/** @type {string} */ name, /** @type {string} */ bucket) => `${name}\t${bucket}\t1m2s\thttps://github.com/o/r/actions/runs/1/job/2\t`;
    const table = [
      row("l1", "pass"), row("typecheck", "fail"), row("e2e", "pending"), row("lint", "cancel"),
      row("suite", "skipping"), row("build", "pass"), row("typecheck", "fail"),
    ].join("\n");
    const parsed = parseChecksTable(table);
    check("parseChecksTable reads red, cancelled, pending, and passed from the non-TTY table, one name per bucket",
      JSON.stringify(parsed) === JSON.stringify({ red: ["typecheck"], cancelled: ["lint"], pending: ["e2e"], passed: 2 }), JSON.stringify(parsed));
    check("parseChecksTable skips a line with no tab or an unknown bucket",
      JSON.stringify(parseChecksTable("no checks reported\nx\tneutral\t0\t\t")) === JSON.stringify({ red: [], cancelled: [], pending: [], passed: 0 }));
    check("buildAutoCiNote names red, cancelled, and still-pending checks apart, then the passed count",
      buildAutoCiNote({ checks: { raw: table, readable: true } }) === "red: `typecheck` · cancelled: `lint` · still pending: `e2e` · 2 passed");
    check("buildAutoCiNote names pending-only CI without a red part",
      buildAutoCiNote({ checks: { raw: [row("e2e", "pending"), row("l1", "pass")].join("\n"), readable: true } }) === "still pending: `e2e` · 1 passed");
    check("buildAutoCiNote returns null when every check passed or was skipped (no CI line)",
      buildAutoCiNote({ checks: { raw: [row("l1", "pass"), row("suite", "skipping")].join("\n"), readable: true } }) === null);
    check("buildAutoCiNote returns null on an unreadable table — prepare-review.mjs's anomaly already names it",
      buildAutoCiNote({ checks: { raw: null, readable: false } }) === null && buildAutoCiNote({ checks: undefined }) === null);
    check("buildAutoCiNote returns null on a historical context, where CI is never read",
      buildAutoCiNote({ checks: { raw: table, readable: true }, historical: { review_sha: "abc1234", ci: "not-read" } }) === null);
    const many = Array.from({ length: CI_NOTE_NAMES_MAX + 2 }, (_, i) => row(`job-${i + 1}`, "fail")).join("\n");
    check(`buildAutoCiNote spells out ${CI_NOTE_NAMES_MAX} names and folds the rest into +N more`,
      buildAutoCiNote({ checks: { raw: many, readable: true } }) === `red: ${Array.from({ length: CI_NOTE_NAMES_MAX }, (_, i) => `\`job-${i + 1}\``).join(", ")}, +2 more`);
    check("buildAutoCiNote never lets a backtick in a check name close its code span",
      buildAutoCiNote({ checks: { raw: row("run `make`", "fail"), readable: true } }) === "red: `run 'make'`");

    const judgments = { candidates: [], gates: { gate1: { status: "PASS", details: "matches the diff" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "docs unaffected" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "clean pass, no findings" };
    const ciContext = withRenderAt({
      mode: "full", headSha: "906a74781990f75607f0234de963fdbbc3953f2c", deltaLines: 3,
      routing: { tier: "deep" }, workspace: { depthCapability: "checkout" },
      files: [{ filename: "a.ts", patch }], threads: [], checks: { raw: table, readable: true },
    }, "2026-09-25T12:00:00Z");
    const r = finalizeReview({ context: ciContext, judgments });
    check("finalizeReview fills CI_NOTE from context.checks with no caller-supplied value",
      r.payload.CI_NOTE === "red: `typecheck` · cancelled: `lint` · still pending: `e2e` · 2 passed", String(r.payload.CI_NOTE));
    check("a red CI_NOTE never moves the verdict — CI is informational-in-Run", r.verdict === "PASS");
    const rendered = renderVia(scratchRoot(), RENDER_REPORT_SCRIPT, r.payload, "self-test-auto-ci-note");
    check("the computed CI_NOTE renders as the Run table's CI row",
      rendered.ok && rendered.stdout.includes("| CI | red: `typecheck` · cancelled: `lint` · still pending: `e2e` · 2 passed |"),
      rendered.ok ? "no CI row in the rendered body" : rendered.stderr.trim());
    const supplied = finalizeReview({ context: { ...ciContext, render: { ...ciContext.render, CI_NOTE: "hand-written" } }, judgments });
    check("a caller-supplied context.render.CI_NOTE wins over the computed one", supplied.payload.CI_NOTE === "hand-written");
    const green = finalizeReview({ context: { ...ciContext, checks: { raw: row("l1", "pass"), readable: true } }, judgments });
    check("an all-green checks table leaves CI_NOTE unset", green.payload.CI_NOTE === undefined);
  }

  // A zero-delta re-review: prepare-review.mjs used to emit mode=zero-delta with deltaLines still at
  // the full-PR count (delta triage never runs on zero-delta), and render-report.mjs rejected
  // RUN.delta_lines for the mode. contextDeltaLines() is the value prepare-review.mjs now writes;
  // the control case keeps the old value and must still fail, so this check bites on the defect.
  {
    const { contextDeltaLines } = await import(pathToFileURL(join(HERE, "prepare-review.mjs")).href);
    const judgments = { candidates: [], gates: { gate1: { status: "PASS", details: "matches the diff" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "docs unaffected" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "no code changes since the last review" };
    const zeroDeltaContext = (/** @type {number} */ deltaLines) => withRenderAt({
      mode: "zero-delta", headSha: "906a74781990f75607f0234de963fdbbc3953f2c", deltaLines,
      priorRun: { priorSha: "906a74781990f75607f0234de963fdbbc3953f2c" },
      routing: { tier: "standard" }, workspace: { depthCapability: "checkout" }, files: [{ filename: "a.ts", patch }], threads: [],
    }, "2026-09-25T12:00:00Z");
    const fixed = finalizeReview({ context: zeroDeltaContext(contextDeltaLines({ mode: "zero-delta", deltaLines: 412 })), judgments });
    const fixedRender = renderVia(scratchRoot(), RENDER_REPORT_SCRIPT, fixed.payload, "self-test-zero-delta");
    check("a zero-delta context as prepare-review.mjs now writes it renders, with 0 lines in delta",
      fixedRender.ok && fixed.payload.RUN.delta_lines === 0 && fixedRender.stdout.includes("incremental · 0 lines in delta"),
      fixedRender.ok ? `delta_lines ${fixed.payload.RUN.delta_lines}` : fixedRender.stderr.trim());
    const old = finalizeReview({ context: zeroDeltaContext(412), judgments });
    const oldRender = renderVia(scratchRoot(), RENDER_REPORT_SCRIPT, old.payload, "self-test-zero-delta-control");
    check("control: the full-PR count on a zero-delta context is still rejected by render-report.mjs",
      !oldRender.ok && /delta_lines must be 0 or omitted when RUN\.mode is zero-delta/.test(oldRender.stderr), oldRender.stderr.trim());
  }

  // Item 4: a verifier-contradicted candidate never scores, clears, or posts — it is disposed as
  // "contradicted" and excluded from the pipeline entirely (a real latent gap this delta closes:
  // finalizeReview() never read `.verdict` before, so a contradicted candidate with a high
  // self-reported score could still have cleared and posted inline).
  {
    const judgments = {
      candidates: [mkCandidate({ final: 95, verdict: "contradicted" })],
      gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("a contradicted-verdict candidate never posts inline despite a high score",
      r.inline.length === 0 && r.contradicted.length === 1);
  }

  // AC-19: findings-bus writer record shape.
  {
    const judgments = { candidates: [mkCandidate({ final: 95 })], gates: { gate1: { status: "PASS", details: "" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
    const r = finalizeReview({ context: baseContext, judgments, sha: "deadbee" });
    const { FINDINGS_BUS_FIELDS } = await import(pathToFileURL(join(HERE, "finalize/findings-bus.mjs")).href);
    check("findings-bus records carry exactly the documented field set", r.findingsBusRecords.length === 1
      && JSON.stringify(Object.keys(r.findingsBusRecords[0]).sort()) === JSON.stringify([...FINDINGS_BUS_FIELDS].sort()));
  }

  // D17: dedupeCandidates() — the pre-verification candidate merge, operating on
  // finders.md's PRE-verification record shape (no prefix, no body — claim/defect_class instead).
  {
    const finderCandidates = [
      // correctness and consumer-impact both flag src/api/client.ts:88, same defect class,
      // different wording — the exact cross-finder-agreement case dedupe() exists to catch.
      { finder: "correctness", defect_class: "logic", path: "src/api/client.ts", line: 88, symbol: "earlyReturn", claim: "an early return may skip the audit log write and this is a real problem worth flagging", bad_outcome: "audit log silently drops entries", evidence: ["src/api/client.ts:88"], verify_by: "trace the branch" },
      { finder: "consumer-impact", defect_class: "logic", path: "src/api/client.ts", line: 88, symbol: "earlyReturn", claim: "an early return may skip the audit log write and this is a real problem worth flagging", bad_outcome: "downstream consumer never sees the log entry", evidence: ["src/api/client.ts:88"], verify_by: "check callers" },
      // dependency flags an unrelated file — never merges.
      { finder: "dependency", defect_class: "breaking-api", path: "package.json", line: null, symbol: null, claim: "left-pad 1.x -> 2.x removes the default export", bad_outcome: "import crashes at load time", evidence: ["package.json"], verify_by: "read the changelog" },
    ];
    const { kept, dropped } = dedupeCandidates(finderCandidates);
    check("cross-finder duplicates at adjacent lines with the same defect_class merge into one kept candidate",
      kept.length === 2 && dropped.length === 1);
    check("the kept, merged candidate records the dropped finder in _also_flagged_by",
      kept.find((c) => c.finder === "correctness")?._also_flagged_by?.includes("consumer-impact"));
    check("dedupeCandidates never leaks the prefix/body adapter fields back onto kept records",
      kept.every((c) => !("prefix" in c) && !("body" in c)));
    check("dedupeCandidates never leaks the prefix/body adapter fields back onto dropped records",
      dropped.every((c) => !("prefix" in c) && !("body" in c)));
    check("the unrelated dependency candidate on a different path never merges",
      kept.some((c) => c.finder === "dependency" && c.path === "package.json"));
    check("the merged-away duplicate still carries its own original claim/finder for audit",
      dropped[0].finder === "consumer-impact" && dropped[0].claim.startsWith("an early return"));
  }

  // D17 CLI: `--dedupe-candidates <file> [--out <file>]` — the same merge, through the real
  // process boundary an orchestrator actually invokes.
  {
    const dedupeDir = join(scratchRoot(), "finalize-dedupe-cli");
    rmSync(dedupeDir, { recursive: true, force: true });
    mkdirSync(dedupeDir, { recursive: true });
    const candidatesPath = join(dedupeDir, "candidates.json");
    writeFileSync(candidatesPath, JSON.stringify([
      { finder: "correctness", defect_class: "nil-deref", path: "a.ts", line: 10, claim: "x may be null here", bad_outcome: "crash", evidence: ["a.ts:10"], verify_by: "read" },
      { finder: "quality", defect_class: "nil-deref", path: "a.ts", line: 10, claim: "x may be null here", bad_outcome: "crash", evidence: ["a.ts:10"], verify_by: "read" },
    ]));
    const outPath = join(dedupeDir, "deduped.json");
    const r = spawnSync(process.execPath, [
      join(HERE, "finalize.mjs"), "--dedupe-candidates", candidatesPath, "--out", outPath,
    ], { encoding: "utf8" });
    check("finalize.mjs --dedupe-candidates exits 0", r.status === 0, (r.stderr || "").trim().slice(0, 300));
    if (existsSync(outPath)) {
      const parsed = JSON.parse(readFileSync(outPath, "utf8"));
      check("--dedupe-candidates --out writes {kept, dropped} matching the same (path,line,defect_class) merge",
        parsed.kept.length === 1 && parsed.dropped.length === 1);
    }
    // No --out: prints the same shape to stdout instead of writing a file.
    const r2 = spawnSync(process.execPath, [
      join(HERE, "finalize.mjs"), "--dedupe-candidates", candidatesPath,
    ], { encoding: "utf8" });
    check("finalize.mjs --dedupe-candidates with no --out exits 0 and prints JSON to stdout",
      r2.status === 0 && (() => { try { const p = JSON.parse(r2.stdout); return p.kept.length === 1 && p.dropped.length === 1; } catch { return false; } })());
  }

  // finder_passes: 2 — unionFinderPasses(), the union of two independent finder passes before
  // verification (dispatch-topology.md § Two finder passes).
  {
    const fc = (/** @type {any} */ over) => ({ finder: "correctness", defect_class: "logic", path: "s.swift", line: 10, symbol: "run",
      claim: "x", bad_outcome: "y", evidence: ["s.swift:10"], verify_by: "read", ...over });
    // The same defect in both passes from the same finder: an exact duplicate.
    const exact1 = fc({ finder: "intent", defect_class: "intent-mismatch", line: 40, symbol: "profileErrors",
      claim: "the abort line replaces the stored EPERM", bad_outcome: "the banner never fires" });
    const exact2 = { ...exact1, claim: "the abort line replaces the stored EPERM", bad_outcome: "the banner never fires" };
    // The same defect framed by two different finders, one per pass: only the semantic pass catches it.
    const sem1 = fc({ finder: "correctness", defect_class: "logic", line: 2935, symbol: "storeError",
      claim: "the bisync abort line overwrites the stored EPERM error so the macOS banner never fires",
      bad_outcome: "the macOS block banner and telemetry never fire on Two-Way profiles" });
    const sem2 = fc({ finder: "quality", defect_class: "edge-case", line: 2937, symbol: "storeError",
      claim: "bisync abort line replaces the stored EPERM error and the macOS banner never fires",
      bad_outcome: "the macOS block banner never fires on Two-Way profiles" });
    const only1 = fc({ line: 100, symbol: "a", claim: "pass one only finding about retries", bad_outcome: "retries forever" });
    const only2 = fc({ line: 200, symbol: "b", claim: "pass two only finding about the privacy button", bad_outcome: "settings never open" });
    const u = unionFinderPasses([[exact1, sem1, only1], [exact2, sem2, only2]]);
    const at = (/** @type {number} */ line) => u.kept.find((k) => Math.abs(k.line - line) <= 3);
    check("unionFinderPasses merges an exact cross-pass duplicate into pass 1's record, found in [1, 2]",
      at(40)?._pass === 1 && JSON.stringify(at(40)?._found_in_passes) === "[1,2]");
    check("unionFinderPasses merges the same defect framed by different finders in each pass (semantic), found in [1, 2]",
      JSON.stringify(at(2935)?._found_in_passes) === "[1,2]");
    check("unionFinderPasses keeps each pass's own findings, each found in that pass alone",
      JSON.stringify(at(100)?._found_in_passes) === "[1]" && JSON.stringify(at(200)?._found_in_passes) === "[2]");
    check("unionFinderPasses stats: raised per pass, kept, in both, only-in per pass, to verify",
      JSON.stringify(u.stats) === JSON.stringify({ passes: 2, raised: [3, 3], kept: 4, inEveryPass: 2, onlyIn: [1, 1], toVerify: 4 }),
      JSON.stringify(u.stats));
    check("the same finder raising a defect in both passes is never agreement-promoted — a union is not a vote",
      at(40) !== undefined && !("agreement_promoted" in at(40)) && !("_also_flagged_by" in at(40)));
    check("unionFinderPasses never leaks its internal _uid / _dedupe_dropped_for_uid fields",
      [...u.kept, ...u.dropped].every((c) => !("_uid" in c) && !("_dedupe_dropped_for_uid" in c)) && u.dropped.every((d) => d._pass === 2));

    // Two DIFFERENT finders raise one defect at one anchor, one per pass: dedupeCandidates() records
    // cross-finder agreement on the survivor, which a union must not emit. After step 6's strip, every
    // kept record must pass the judgments candidate validation (validate-judgments.mjs --shape-only).
    const agreeA = fc({ finder: "correctness", line: 50, symbol: "uploadNow",
      claim: "uploadNow cancels the Task but OverlaySyncService.run never checks cancellation",
      bad_outcome: "two keep-mode upload runs execute concurrently on one overlay" });
    const agreeB = fc({ finder: "quality", line: 50, symbol: "uploadNow",
      claim: "Upload Now cancellation never stops OverlaySyncService.run, which has no cancellation checks",
      bad_outcome: "concurrent upload runs race on the overlay manifest" });
    const agree = unionFinderPasses([[agreeA, sem1, only1], [agreeB, sem2, only2]]);
    const agreed = agree.kept.find((k) => k.line === 50);
    check("two different finders raising one defect across passes merge into pass 1's record, found in [1, 2]",
      agree.kept.length === 4 && agreed?.finder === "correctness" && JSON.stringify(agreed?._found_in_passes) === "[1,2]"
        && agree.dropped.some((d) => d.finder === "quality" && d._dedupe_reason === "exact" && d._pass === 2));
    check("unionFinderPasses emits no agreement_promoted / _also_flagged_by on any record, even across two finders",
      [...agree.kept, ...agree.dropped].every((c) => !("agreement_promoted" in c) && !("_also_flagged_by" in c)));
    check("a semantic survivor keeps its _semantic_merged audit record (rubric-composition.md § Dedupe)",
      agree.kept.find((k) => Math.abs(k.line - 2935) <= 3)?._semantic_merged?.length === 1);
    const { loadSchema, validateShapeOnly } = await import("./validate-judgments.mjs");
    const judged = agree.kept.map((k) => {
      const c = { ...k, verdict: "confirmed", R: 90, A: 90, Ac: 90, final: 90, severity: "medium", prefix: "issue",
        blocking: false, title: "T", body: "B", materiality: true, category: "c" };
      for (const f of ["_pass", "_found_in_passes", "_needs_verification", "_semantic_merged"]) delete c[f];
      return c;
    });
    const shapeErrors = validateShapeOnly(loadSchema(), judged);
    check("union output, verified and stripped per dispatch-topology.md step 6, passes the judgments candidate validation",
      shapeErrors.length === 0, shapeErrors.slice(0, 3).join("; "));

    // A chain: an exact duplicate inside pass 2, whose survivor then merges semantically into pass 1.
    const chainA = { ...sem2 };
    const chainB = { ...sem2, finder: "consumer-impact" };
    const chain = unionFinderPasses([[sem1], [chainA, chainB]]);
    check("a pass-2 record merged by an exact match and then semantically still credits pass 2 on the survivor",
      chain.kept.length === 1 && JSON.stringify(chain.kept[0]._found_in_passes) === "[1,2]" && chain.dropped.length === 2);

    // The reviewer verified its own pass-1 candidate before the union: the group is not verified again.
    const verified = unionFinderPasses([[{ ...sem1, verdict: "confirmed" }, only1], [sem2, only2]]);
    const vg = verified.kept.find((k) => Math.abs(k.line - 2935) <= 3);
    check("a group holding an already-verified member is marked _needs_verification: false; new ones true",
      vg?._needs_verification === false && verified.kept.find((k) => k.line === 200)?._needs_verification === true
        && verified.kept.find((k) => k.line === 100)?._needs_verification === true && verified.stats.toVerify === 2);

    // A verified record keeps its group: a pass-2 framing the semantic order ranks first (higher
    // severity_hint, earlier line) is dropped, and the kept record is the verified input, every field intact.
    const judgedFields = { verdict: "confirmed", R: 90, A: 90, Ac: 90, final: 90, severity: "medium", prefix: "issue",
      blocking: false, title: "T", body: "B", materiality: true, category: "c" };
    const ownVerified = { ...sem2, ...judgedFields };
    const outranking = { ...sem1, severity_hint: "high" };
    const outranked = unionFinderPasses([[ownVerified, only1], [outranking, only2]]);
    const og = outranked.kept.find((k) => Math.abs(k.line - 2935) <= 3);
    check("a pass-2 duplicate that outranks a verified pass-1 record never replaces it: the verified record is kept, the duplicate dropped",
      og?.verdict === "confirmed" && og?._pass === 1 && og?.line === 2937 && og?._needs_verification === false
        && JSON.stringify(og?._found_in_passes) === "[1,2]"
        && og?._semantic_merged?.length === 1 && og._semantic_merged[0].line === 2935
        && outranked.dropped.length === 1 && outranked.dropped[0]._pass === 2 && outranked.dropped[0].line === 2935
        && outranked.dropped[0]._dedupe_reason === "semantic" && outranked.dropped[0].verdict === undefined
        && outranked.kept.length === 3 && outranked.stats.toVerify === 2,
      JSON.stringify({ og, dropped: outranked.dropped }).slice(0, 300));
    check("the verified record kept for its group keeps every field it had — verdict, scores, prefix, and body",
      Object.entries(judgedFields).every(([f, v]) => og?.[f] === v), JSON.stringify(og).slice(0, 300));
    const ownWins = unionFinderPasses([[{ ...sem1, ...judgedFields }], [sem2]]);
    check("a verified record that wins its group outright still keeps prefix and body (dedupeCandidates strips both)",
      ownWins.kept.length === 1 && ownWins.kept[0].prefix === "issue" && ownWins.kept[0].body === "B" && ownWins.kept[0]._pass === 1);
    // The exact pass keeps the first record in load order: a verified record listed after its unverified twin.
    const twin = unionFinderPasses([[exact1, { ...exact1, ...judgedFields }], [exact2]]);
    check("a verified record listed after its unverified exact twin is still the one kept",
      twin.kept.length === 1 && twin.kept[0].verdict === "confirmed" && twin.kept[0].prefix === "issue"
        && JSON.stringify(twin.kept[0]._found_in_passes) === "[1,2]" && twin.dropped.length === 2
        && twin.dropped.every((d) => d.verdict === undefined && d._dedupe_reason === "exact" && !("_semantic_merged" in d)));
    // Two verified members of one group: the strongest verdict is kept, whichever the dedupe order ranked first.
    const twoVerdicts = unionFinderPasses([[{ ...sem1, ...judgedFields, verdict: "contradicted" }, { ...sem2, ...judgedFields }], []]);
    check("a group with two verified members keeps the confirmed one over a contradicted one ranked first",
      twoVerdicts.kept.length === 1 && twoVerdicts.kept[0].verdict === "confirmed" && twoVerdicts.kept[0].line === 2937
        && twoVerdicts.dropped.length === 1 && twoVerdicts.dropped[0].verdict === "contradicted");
    // Steps 5–6 end to end: verify only _needs_verification: true, carry every other kept record as it
    // is, strip the union's fields — and every candidate passes the judgments candidate validation.
    const carried = unionFinderPasses([[ownVerified, { ...only1, ...judgedFields }], [outranking, only2]]);
    const stepSix = carried.kept.map((k) => {
      const c = k._needs_verification ? { ...k, ...judgedFields } : { ...k };
      for (const f of ["_pass", "_found_in_passes", "_needs_verification", "_semantic_merged"]) delete c[f];
      return c;
    });
    const carriedErrors = validateShapeOnly(loadSchema(), stepSix);
    check("verified records carried through the union without re-verification pass the judgments candidate validation after step 6",
      carried.stats.toVerify === 1 && carriedErrors.length === 0, carriedErrors.slice(0, 3).join("; "));

    // Order: listing the passes the other way round finds the same groups.
    const swapped = unionFinderPasses([[exact2, sem2, only2], [exact1, sem1, only1]]);
    const shape = (/** @type {any} */ r) => r.kept.map((/** @type {any} */ k) => `${k.line - (k.line % 10)}:${k._found_in_passes.length}`).sort().join(",");
    check("unionFinderPasses finds the same groups whichever pass is listed first",
      shape(swapped) === shape(u) && swapped.stats.kept === u.stats.kept && swapped.stats.inEveryPass === u.stats.inEveryPass);

    const empty2 = unionFinderPasses([[only1, exact1], []]);
    check("an empty pass 2 leaves every finding in pass 1 alone",
      empty2.stats.kept === 2 && JSON.stringify(empty2.stats.onlyIn) === "[2,0]" && empty2.stats.inEveryPass === 0);

    // The CLI, through the real process boundary the reviewer invokes.
    const uDir = join(scratchRoot(), "finalize-union-cli");
    rmSync(uDir, { recursive: true, force: true });
    mkdirSync(uDir, { recursive: true });
    const w = (/** @type {string} */ name, /** @type {any} */ body) => { const p = join(uDir, name); writeFileSync(p, JSON.stringify(body)); return p; };
    const p1a = w("own.json", [exact1, sem1]);
    const p1b = w("intent.json", { candidates: [only1] });
    const p2a = w("intent-2.json", [exact2]);
    const p2b = w("others-2.json", [sem2, only2]);
    const outPath = join(uDir, "union.json");
    const runDir = join(uDir, "run");
    const cli = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--first-pass", `${p1a},${p1b}`, "--second-pass", `${p2a},${p2b}`,
      "--out", outPath, "--run-dir", runDir], { encoding: "utf8" });
    const written = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : null;
    check("finalize.mjs --first-pass/--second-pass exits 0 and writes the same union as the pure function",
      cli.status === 0 && written?.stats?.kept === 4 && written?.stats?.inEveryPass === 2 && /2 in both/.test(cli.stdout),
      (cli.stderr || cli.stdout || "").trim().slice(0, 300));
    const attrs = readLedger(runDir).find((r) => r.t === "attr" && r.target === "run")?.attrs;
    check("--run-dir records the union on the run's trace as scalar attributes",
      attrs?.finder_passes === 2 && attrs?.finder_pass1_candidates === 3 && attrs?.finder_pass2_candidates === 3
        && attrs?.finder_union_kept === 4 && attrs?.finder_union_in_every_pass === 2 && attrs?.finder_union_pass2_only === 1);
    const missing = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--first-pass", p1a, "--second-pass", join(uDir, "nope.json")], { encoding: "utf8" });
    check("a pass file that is missing exits 2 and names it — never a silent empty pass",
      missing.status === 2 && missing.stderr.includes("nope.json"), missing.stderr.trim().slice(0, 200));
  }

  // finder_passes: 2 whose second pass never delivered is named in RUN_ANOMALY, never passed off as two passes.
  {
    const j0 = { candidates: [], gates: { gate1: { status: "PASS", details: "x" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "x" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
    const pctx = { mode: "full", headSha: "abc1234def", routing: { tier: "deep" }, workspace: { depthCapability: "checkout" }, anomalies: [],
      budget: { topology: "hybrid", effectiveThoroughness: 0.95, finderPasses: 2, secondPassUnits: ["intent-2", "other-finders-2"] } };
    const ra = (/** @type {any} */ ctx) => String(finalizeReview({ context: ctx, judgments: j0 }).payload.RUN_ANOMALY || "");
    const none = ra(pctx);
    // A delivered pass 2 counts once its files went through the union (finderUnionRan), as step 4 prescribes.
    const half = ra({ ...pctx, workersDelivered: ["intent", "intent-2"], finderUnionRan: true });
    const all = ra({ ...pctx, workersDelivered: ["intent", "intent-2", "other-finders-2"], finderUnionRan: true });
    const single = ra({ ...pctx, budget: { ...pctx.budget, finderPasses: 1, secondPassUnits: [] } });
    check("a two-pass budget with no pass-2 worker delivered names both units in RUN_ANOMALY",
      none.includes("finder pass 2 delivered nothing from intent-2, other-finders-2"), none);
    check("a half-delivered pass 2 names only the missing unit; a full one and a single-pass budget add nothing",
      half.includes("from other-finders-2") && !half.includes("intent-2,") && !all.includes("finder pass 2") && !single.includes("finder pass 2"),
      `${half} | ${all} | ${single}`);
    // Delivered but never unioned: pass 2's candidates never met pass 1, so it is not a two-pass review either.
    const notUnioned = ra({ ...pctx, workersDelivered: ["intent", "intent-2", "other-finders-2"] });
    const halfNotUnioned = ra({ ...pctx, workersDelivered: ["intent", "intent-2"] });
    check("a delivered pass 2 with no union record names its delivered units as never unioned; an undelivered one adds no union line",
      notUnioned.includes("finder pass 2 was never unioned with pass 1 — intent-2, other-finders-2 delivered")
        && !notUnioned.includes("delivered nothing")
        && halfNotUnioned.includes("delivered nothing from other-finders-2")
        && halfNotUnioned.includes("never unioned with pass 1 — intent-2 delivered")
        && !none.includes("never unioned"),
      `${notUnioned} | ${halfNotUnioned} | ${none}`);
    check("finderUnionRan reads only the union's run attr, finder_union_kept: 0 included",
      finderUnionRan([{ t: "attr", target: "run", attrs: { finder_union_kept: 0 } }])
        && !finderUnionRan([{ t: "worker", unit: "intent-2", phase: "end", attrs: { delivered: true } }])
        && !finderUnionRan([{ t: "attr", target: "run", attrs: { finder_passes: 2 } }]) && !finderUnionRan([]));
    // A bare `end` marker (on Agent0 it rides the command that reads the file, whatever the file
    // holds) is not delivery; only the stamp review-telemetry.mjs writes from a parsed --done file is.
    const proven = deliveredWorkers([
      { t: "worker", unit: "intent", phase: "end" },
      { t: "worker", unit: "intent-2", phase: "start" },
      { t: "worker", unit: "intent-2", phase: "end" },
      { t: "worker", unit: "other-finders-2", phase: "start", attrs: { delivered: true } },
      { t: "worker", unit: "other-finders-2", phase: "end", attrs: { delivered: true, candidates: 3 } },
    ]);
    const fromLedger = ra({ ...pctx, workersDelivered: proven, finderUnionRan: true });
    check("only an end record stamped delivered counts: a bare pass-2 end marker is still named in RUN_ANOMALY",
      JSON.stringify(proven) === '["other-finders-2"]'
        && fromLedger.includes("finder pass 2 delivered nothing from intent-2 —") && !fromLedger.includes("other-finders-2"),
      `${JSON.stringify(proven)} | ${fromLedger}`);
    // End to end: the ledger review-telemetry.mjs writes for the Agent0 markers, read back here.
    const lDir = join(scratchRoot(), "finalize-delivered-cli");
    rmSync(lDir, { recursive: true, force: true });
    mkdirSync(join(lDir, "pass2"), { recursive: true });
    writeFileSync(join(lDir, "pass2", "intent.json"), "[]");
    const tel = (/** @type {string[]} */ a) => spawnSync(process.execPath, [join(HERE, "review-telemetry.mjs"), ...a, "--run-dir", lDir],
      { encoding: "utf8", env: { ...process.env, PR_REVIEWER_TELEMETRY: "off" } });
    tel(["begin"]);
    tel(["worker", "intent-2", "end", "--done", join(lDir, "pass2", "intent.json")]);
    tel(["worker", "other-finders-2", "end", "--done", join(lDir, "pass2", "others.json")]);
    tel(["worker", "other-finders-2", "end"]);
    const telEnds = readLedger(lDir).filter((r) => r.t === "worker");
    check("through the real telemetry CLI, only the pass-2 unit whose --done file parsed is delivered",
      JSON.stringify(deliveredWorkers(telEnds)) === '["intent-2"]', JSON.stringify(telEnds));
    // Through finalize.mjs's own CLI on that ledger: the delivered intent-2 is named as never unioned
    // until the real union runs with --run-dir; a union that exits 2 records nothing.
    writeFileSync(join(lDir, "context.json"), JSON.stringify(pctx));
    writeFileSync(join(lDir, "judgments.json"), JSON.stringify(j0));
    writeFileSync(join(lDir, "own.json"), "[]");
    const finAnomaly = () => {
      const out = join(lDir, "out");
      rmSync(out, { recursive: true, force: true });
      spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", join(lDir, "context.json"), "--judgments", join(lDir, "judgments.json"),
        "--out-dir", out, "--dry-run"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, PR_REVIEWER_TELEMETRY: "off" } });
      const res = join(out, "finalize-result.json");
      return existsSync(res) ? String(JSON.parse(readFileSync(res, "utf8")).payload?.RUN_ANOMALY || "") : "no finalize-result.json";
    };
    const runUnion = (/** @type {string} */ second) => spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--first-pass", join(lDir, "own.json"),
      "--second-pass", second, "--out", join(lDir, "union.json"), "--run-dir", lDir], { encoding: "utf8" });
    const beforeUnion = finAnomaly();
    const failedUnion = runUnion(join(lDir, "pass2", "others.json"));
    const afterFailed = finAnomaly();
    const okUnion = runUnion(join(lDir, "pass2", "intent.json"));
    const afterUnion = finAnomaly();
    check("through finalize.mjs's CLI, a delivered pass 2 reads as never unioned until the union runs with --run-dir; a failed union records nothing",
      beforeUnion.includes("never unioned with pass 1 — intent-2 delivered") && failedUnion.status === 2
        && afterFailed.includes("never unioned with pass 1 — intent-2 delivered") && okUnion.status === 0
        && !afterUnion.includes("never unioned") && afterUnion.includes("delivered nothing from other-finders-2"),
      `${beforeUnion} | ${afterFailed} | ${afterUnion}`);
    rmSync(lDir, { recursive: true, force: true });
    const src = readFileSync(fileURLToPath(import.meta.url), "utf8");
    check("the CLI reads context.workersDelivered through deliveredWorkers(), and intent isolation still reads any intent end record",
      /context\.workersDelivered = deliveredWorkers\(ledger\);/.test(src)
        && src.includes(`r.unit === "intent" && r.phase === "end")) context.intentIsolated = true;`));
  }

  // A planned review step with no ledger record is an incomplete review: Gate 6 cannot read PASS,
  // RUN_ANOMALY leads with it, and the CLI prints it (dispatch-topology.md § An incomplete review…).
  {
    const deepPlan = modelSteps({ tier: "deep", topology: "hybrid" });
    const quickPlan = modelSteps({ tier: "quick", topology: "in-context" });
    const stepRec = (/** @type {string} */ name) => ({ t: "step", phase: "start", name });
    const thin = ["prepare", "memory", "gates", "finders", "verify", "judgments"].map(stepRec);
    check("review incomplete: a deep plan missing lenses and consolidate names both, in pipeline order; no plan requires nothing",
      JSON.stringify(incompleteSteps(thin, deepPlan)) === '["lenses","consolidate"]'
        && incompleteSteps(thin, undefined).length === 0 && incompleteSteps([], []).length === 0,
      JSON.stringify(incompleteSteps(thin, deepPlan)));
    check("review incomplete: a quick plan never requires lenses, so a quick run with finders, consolidate, and verify is complete",
      incompleteSteps(["finders", "consolidate", "verify"].map(stepRec), quickPlan).length === 0
        && !quickPlan.includes("lenses"));
    const j0 = { candidates: [], gates: { gate1: { status: "PASS", details: "x" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "x" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
    const ictx = { mode: "full", headSha: "abc1234def", routing: { tier: "deep" }, workspace: { depthCapability: "checkout" }, anomalies: [],
      budget: { topology: "hybrid", effectiveThoroughness: 0.85 }, intentIsolated: true };
    const clean = finalizeReview({ context: ictx, judgments: j0 });
    const cut = finalizeReview({ context: { ...ictx, incompleteSteps: ["lenses", "consolidate"] }, judgments: j0 });
    check("review incomplete: a would-be PASS becomes WARN, its Warnings reason and RUN_ANOMALY both lead with the phrase",
      clean.verdict === "PASS" && cut.verdict === "WARN"
        && cut.payload.WARN_REASONS.includes("review incomplete: no lenses, consolidate step recorded")
        && String(cut.payload.RUN_ANOMALY).startsWith("review incomplete: no lenses, consolidate step recorded"),
      `${clean.verdict} → ${cut.verdict} | ${JSON.stringify(cut.payload.WARN_REASONS)} | ${cut.payload.RUN_ANOMALY}`);
    const blocker = { inline: [{ blocking: true }], deferred: [] };
    const failed = gate6(blocker, false, ["lenses"]);
    const warned = gate6({ inline: [{ blocking: false }], deferred: [] }, false, ["lenses"]);
    const partial = gate6(blocker, true, ["lenses"]);
    check("review incomplete: a verified blocker stays FAIL with the phrase in its details; a WARN leads with it; a partial review stays not evaluated",
      failed.status === "FAIL" && failed.details.endsWith("Review incomplete.")
        && warned.status === "WARN" && String("reason" in warned ? warned.reason : "").startsWith("review incomplete: no lenses step recorded;")
        && partial.status === "SKIPPED"
        && gate6({ inline: [], deferred: [] }, false, ["finders", "lenses", "consolidate", "verify"]).details.length <= 120,
      `${JSON.stringify(failed)} | ${JSON.stringify(warned)} | ${JSON.stringify(partial)}`);
    // Through the real telemetry and finalize CLIs: a ledger with the planned steps is clean, one
    // missing lenses and consolidate prints the line and caps the verdict, and no ledger changes nothing.
    const iDir = join(scratchRoot(), "finalize-incomplete-cli");
    const fin = (/** @type {boolean} */ withLedger, /** @type {string[]} */ steps, /** @type {Record<string, any>} */ ctxOver = {}, /** @type {string[]} */ extra = []) => {
      rmSync(iDir, { recursive: true, force: true });
      mkdirSync(iDir, { recursive: true });
      const tel = (/** @type {string[]} */ a) => spawnSync(process.execPath, [join(HERE, "review-telemetry.mjs"), ...a, "--run-dir", iDir],
        { encoding: "utf8", env: { ...process.env, PR_REVIEWER_TELEMETRY: "off" } });
      if (withLedger) { tel(["begin"]); for (const s of steps) tel(["step", s, "--attr", "candidates=0"]); }
      writeFileSync(join(iDir, "context.json"), JSON.stringify({ ...ictx, ...ctxOver, telemetry: { markers: { steps: deepPlan } } }));
      writeFileSync(join(iDir, "judgments.json"), JSON.stringify({ ...j0, summary: "Adds a retry around the export call." }));
      const run = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", join(iDir, "context.json"), "--judgments", join(iDir, "judgments.json"),
        "--out-dir", join(iDir, "out"), "--dry-run", "--no-telemetry", ...extra], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, PR_REVIEWER_TELEMETRY: "off" } });
      const res = join(iDir, "out", "finalize-result.json");
      const verdict = existsSync(res) ? JSON.parse(readFileSync(res, "utf8")).verdict : "none";
      return { verdict, stdout: run.stdout, stderr: run.stderr, rendered: existsSync(join(iDir, "out", "report-body.md")) };
    };
    const full = fin(true, ["memory", "gates", "finders", "lenses", "consolidate", "verify"]);
    const short = fin(true, ["memory", "gates", "finders", "verify"]);
    const noLedger = fin(false, []);
    // A zero-delta re-review (a rebase, or review-loop's post-refresh re-review) skips Step 2 by
    // design: no finders, consolidate, or verify marker, and still a complete review.
    const zeroDelta = fin(true, ["memory", "gates"], { mode: "zero-delta" });
    // Step 2.4 (the lenses step) is skipped by rule on an incremental re-review and under --no-holistic.
    const noLenses = ["memory", "gates", "finders", "consolidate", "verify"];
    const incremental = fin(true, noLenses, { mode: "incremental", routing: { tier: "standard" } });
    const noHolistic = fin(true, noLenses, {}, ["--no-holistic"]);
    const deepNoLenses = fin(true, noLenses);
    rmSync(iDir, { recursive: true, force: true });
    check("review incomplete: through the CLI a missing step prints the line and caps PASS at WARN with a rendered report; a full ledger and no ledger stay PASS",
      full.verdict === "PASS" && full.rendered && noLedger.rendered && !full.stdout.includes("review incomplete")
        && short.verdict === "WARN" && short.rendered
        && short.stdout.includes("finalize: review incomplete: no lenses, consolidate step recorded — the verdict cannot be PASS")
        && noLedger.verdict === "PASS" && !noLedger.stdout.includes("review incomplete"),
      `${full.verdict} | ${short.verdict} ${short.rendered} | ${noLedger.verdict} | ${short.stderr.slice(-600)}`);
    check("review incomplete: an incremental re-review and a --no-holistic run need no lenses marker; a deep full run without one is incomplete",
      incremental.verdict === "PASS" && noHolistic.verdict === "PASS" && deepNoLenses.verdict === "WARN"
        && deepNoLenses.stdout.includes("review incomplete: no lenses step recorded")
        && lensesSkippable({ mode: "full", trivialSkip: { value: true } }, false) && !lensesSkippable({ mode: "full" }, false),
      `${incremental.verdict} | ${noHolistic.verdict} | ${deepNoLenses.verdict} | ${incremental.stderr.slice(-300)}`);
    check("review incomplete: a zero-delta re-review with only memory and gates markers is complete and stays PASS",
      zeroDelta.verdict === "PASS" && !zeroDelta.stdout.includes("review incomplete"),
      `${zeroDelta.verdict} | ${zeroDelta.stdout.slice(-300)} | ${zeroDelta.stderr.slice(-300)}`);
  }

  // D4 / AC-10: checkShape() — the pure function, called directly.
  {
    const conforming = { candidates: [mkCandidate({ title: "Handle the null case", final: 90 })] };
    const okResult = checkShape(conforming);
    check("checkShape passes a conforming candidate", okResult.ok === true && okResult.violations.length === 0);

    const overLong = { candidates: [mkCandidate({ title: "x".repeat(61), final: 90 })] };
    const badResult = checkShape(overLong);
    check("checkShape catches a 61-char title, naming the index and field TITLE",
      badResult.ok === false && badResult.violations.length === 1
        && badResult.violations[0].index === 0 && badResult.violations[0].field === "TITLE");

    // finalizeReview prefixes `[lens:<name>]`, but the inline payload drops it for the footer's `lens`, so the tag costs no prose budget.
    const lensBody = (/** @type {number} */ n) => ({ candidates: [{ ...mkCandidate({ final: 90 }), finder: "lens", lens: "billing-audit", body: "b".repeat(n) }] });
    const fits = checkShape(lensBody(190)), overflows = checkShape(lensBody(210));
    check("checkShape measures a lens body without its [lens:<name>] tag, which the footer's lens replaces inline",
      fits.ok === true && overflows.ok === false && overflows.violations[0]?.field === "BODY", JSON.stringify(overflows.violations));
  }

  // A verified candidate that STILL fails --check-shape after its one repair
  // round is never dropped. finalizeReview() coerces it: a blocking finding posts inline with a
  // renderer-legal truncated title/body (and still FAILs Gate 6); a non-blocking one that cannot
  // render inline lands in the report body's deferred section.
  {
    const shapeJ = (/** @type {any[]} */ cands) => ({
      candidates: cands,
      gates: { gate1: { status: "PASS", details: "d" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] }, gate5: { status: "PASS", details: "d" } },
      threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "s",
    });
    const longTitle = "Unguarded null dereference of the session token in the refresh path of the handler";
    const longBody = `${"The refresh handler reads session.token before the guard runs ".repeat(5)}and crashes.`;
    const blocker = mkCandidate({ final: 95, severity: "high", blocking: true, title: longTitle, body: longBody });
    const rb = finalizeReview({ context: baseContext, judgments: shapeJ([blocker]) });
    const posted = rb.inline.find((/** @type {any} */ f) => f.blocking === true);
    let renders = false;
    try { if (posted) { renderComment(toInlineCommentPayload(posted, { sha: "a1b2c3d" })); renders = true; } } catch { renders = false; }
    check("a shape-violating BLOCKING finding stays inline with a renderer-legal truncated title/body",
      Boolean(posted) && renders && posted.title.length <= 60 && posted.body.length <= 200,
      JSON.stringify(posted && { t: posted.title, b: posted.body?.length }));
    check("the coerced blocking finding still FAILs the verdict (Gate 6)", rb.verdict === "FAIL", rb.verdict);
    check("the coercion is recorded (shape_coerced) rather than silent", Array.isArray(rb.shapeCoerced) && rb.shapeCoerced.length === 1);

    const nonBlocker = mkCandidate({ final: 95, blocking: false, title: longTitle, body: longBody });
    const rn = finalizeReview({ context: baseContext, judgments: shapeJ([nonBlocker]) });
    check("a shape-violating NON-blocking finding is routed to the report body's deferred section, never dropped",
      rn.inline.length === 0 && rn.deferred.length === 1 && rn.payload?.ADDITIONAL_FINDINGS?.length === 1,
      JSON.stringify({ inline: rn.inline.length, deferred: rn.deferred.length }));
    check("the identity invariant still holds after the shape routing", rn.identityHolds === true && rb.identityHolds === true);
  }

  // D4 / AC-10 CLI: `--check-shape <judgments.json>` through the real process boundary.
  {
    const shapeDir = join(scratchRoot(), "finalize-check-shape-cli");
    rmSync(shapeDir, { recursive: true, force: true });
    mkdirSync(shapeDir, { recursive: true });

    const goodPath = join(shapeDir, "good.json");
    writeFileSync(goodPath, JSON.stringify({ head_sha: "abc1234def", candidates: [mkCandidate({ title: "Handle the null case", final: 90 })] }));
    const rGood = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--check-shape", goodPath], { encoding: "utf8" });
    check("finalize.mjs --check-shape exits 0 on a conforming judgments.json",
      rGood.status === 0, (rGood.stderr || "").trim().slice(0, 300));
    check("finalize.mjs --check-shape prints {ok:true, violations:[]} on stdout",
      (() => { try { const p = JSON.parse(rGood.stdout); return p.ok === true && p.violations.length === 0; } catch { return false; } })());

    const badPath = join(shapeDir, "bad.json");
    writeFileSync(badPath, JSON.stringify({ head_sha: "abc1234def", candidates: [mkCandidate({ title: "x".repeat(61), final: 90 })] }));
    const rBad = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--check-shape", badPath], { encoding: "utf8" });
    check("finalize.mjs --check-shape exits 1 on a shape-violating judgments.json",
      rBad.status === 1);
    check("finalize.mjs --check-shape's violation names index 0 and field TITLE",
      (() => { try { const p = JSON.parse(rBad.stdout); return p.ok === false && p.violations[0]?.index === 0 && p.violations[0]?.field === "TITLE"; } catch { return false; } })());
  }

  // End-to-end CLI replay, shaped like ab/B/20230/1's real inputs (multi-line/markdown-link
  // thread asks, a thread this run resolves, a claim needing a built FP, an optimality card) —
  // spawns `finalize.mjs --context … --judgments … --out-dir …` as a REAL subprocess (the only
  // way to exercise main()'s I/O boundary itself: hydrateFilePatches, the report/pointer/inline
  // renders, and write-plan.json), and asserts it renders and writes write-plan.json with zero
  // manual patching — the exact gap the live A/B run's `manual_workarounds` list documents.
  {
    const e2eDir = join(scratchRoot(), "finalize-e2e-replay");
    mkdirSync(e2eDir, { recursive: true });

    const e2eContext = withRenderAt({
      mode: "full",
      headSha: "906a74781990f75607f0234de963fdbbc3953f2c",
      deltaLines: 42,
      routing: { tier: "deep" },
      workspace: { depthCapability: "checkout" },
      target: { repo: "o/r", owner: "o", name: "r", number: 205, url: "https://github.com/o/r/pull/205" },
      priorRun: { stickyCommentId: 555, stickyUrl: "https://github.com/o/r/pull/205#issuecomment-555", stickyKind: "sticky" },
      files: [{
        filename: "src/api/client.ts",
        patch: "@@ -85,3 +85,6 @@\n unchanged\n unchanged\n unchanged\n+added one\n+added two\n+added three",
      }],
      threads: [
        // t1: resolved THIS run (judgments.threads classifies it "fixed") — must NOT appear in
        // the rendered OPEN_THREADS_LIST, and must produce a thread_reply + thread_resolve op.
        {
          thread_id: "t1", path: "supabase/functions/memories/handlers/list.ts", line: 235,
          url: "https://github.com/o/r/pull/205#discussion_r1",
          root_body: "issue: applyScalarFilter still puts the whole dimension into a PostgREST URL "
            + "operand, which means a caller passing an array value for a scalar column produces a "
            + "malformed query string instead of a 400.\n\nSee [the linked doc](https://example.com/doc) "
            + "for the full write-up.\n\n(blocking)",
          author: "cursor", is_bot: true, replies: [],
        },
        // t2: left OPEN (no judgment classifies it) — exercises normalizeAsk's multi-line
        // collapse + markdown-link unwrap + ~12-word truncation on a real report render.
        {
          thread_id: "t2", path: "src/api/client.ts", line: 88,
          url: "https://github.com/o/r/pull/205#discussion_r2",
          root_body: "This early-return path never flushes pending writes before returning, "
            + "silently dropping buffered log entries whenever the fast-exit branch fires\n\n"
            + "See [the retry doc](https://example.com/retry) for more context.",
          author: "human-reviewer", is_bot: false, replies: [],
        },
      ],
    }, "2026-09-25T12:00:00Z");

    const e2eJudgments = {
      v: 1,
      head_sha: "906a747",
      candidates: [{
        finder: "correctness", defect_class: "logic", path: "src/api/client.ts", line: 88, symbol: "earlyReturn",
        claim: "an early return may skip the audit log write",
        bad_outcome: "the audit log silently drops entries",
        evidence: ["src/api/client.ts:88"],
        verify_by: "trace the early-return branch",
        verdict: "confirmed", R: 92, A: 90, Ac: 91, final: 91,
        severity: "high", prefix: "issue", blocking: true,
        title: "Early return may skip the audit log write",
        body: "This early-return may skip the audit log write.",
        materiality: true, category: "correctness",
      }],
      gates: {
        gate1: { status: "PASS", details: "The description matches what the diff does." },
        gate4: { precandidate_dispositions: [], ai_stub_findings: [] },
        gate5: { status: "PASS", details: "The change is documented well enough to follow." },
      },
      threads: [
        { thread_id: "t1", classification: "fixed", reply: "Fixed in 906a747 — applyScalarFilter now rejects array values with a 400." },
      ],
      memory: { relevance_rules: [], lessons_used: [] },
      lenses: {
        optimality_cards: [{
          path: "src/api/client.ts", line: 180, verdict: "suboptimal", analysis_confidence: 88,
          card_body: "> **Reuse `withRetry()` instead of hand-rolling a retry loop**\n\n"
            + "**Why it's better** · _codebase-fit_ — one backoff policy instead of four.",
        }],
        optimality_log: "ran · 1 judged · 0 optimal · 1 proposal(s) · 0 inline pointer(s) · 0 withheld",
        standards_log: "ran · 1 docs · 0 finding(s)",
        measurability_log: "ran · 1 paths classified · 0 missing · 0 unlinked",
        holistic_log: "skipped",
      },
      summary: "Fixes the audit-log early return and hardens applyScalarFilter against array inputs.",
    };

    const contextPath = join(e2eDir, "context.json");
    const judgmentsPath = join(e2eDir, "judgments.json");
    writeFileSync(contextPath, JSON.stringify(e2eContext, null, 2));
    writeFileSync(judgmentsPath, JSON.stringify(e2eJudgments, null, 2));
    const outDir = join(e2eDir, "out");

    const r = spawnSync(process.execPath, [
      join(HERE, "finalize.mjs"),
      "--context", contextPath, "--judgments", judgmentsPath, "--out-dir", outDir,
    ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    check("finalize.mjs --context/--judgments/--out-dir exits 0 against a real (non-fixture) shaped input, with zero manual patching",
      r.status === 0, (r.stderr || "").trim().slice(0, 500));

    check("report-body.md is written", existsSync(join(outDir, "report-body.md")));
    check("pointer-body.md is written and is the marker-only pointer form",
      existsSync(join(outDir, "pointer-body.md"))
      && readFileSync(join(outDir, "pointer-body.md"), "utf8").trim() === "<!-- PR_REVIEWER_POINTER -->");
    check("write-plan.json is written (defect 8 — previously emitted by no code path at all)",
      existsSync(join(outDir, "write-plan.json")));

    if (existsSync(join(outDir, "write-plan.json"))) {
      const writePlan = JSON.parse(readFileSync(join(outDir, "write-plan.json"), "utf8"));
      check("write-plan.repo/pr_number come from context.target, never hand-typed",
        writePlan.repo === "o/r" && writePlan.pr_number === 205);
      check("t1 (classified 'fixed' this run) produces a thread_reply carrying the judgment's own reply text",
        writePlan.thread_reply.some((/** @type {any} */ t) => t.thread_id === "t1"
          && t.body === "Fixed in 906a747 — applyScalarFilter now rejects array values with a 400."));
      check("t1 also produces a thread_resolve op; t2 (left unclassified/open) produces neither",
        writePlan.thread_resolve.some((/** @type {any} */ t) => t.thread_id === "t1")
        && !writePlan.thread_resolve.some((/** @type {any} */ t) => t.thread_id === "t2")
        && !writePlan.thread_reply.some((/** @type {any} */ t) => t.thread_id === "t2"));
      check("sticky_upsert.comment_id is the real prior sticky id from context.priorRun, targeting an UPDATE not a create",
        writePlan.sticky_upsert.comment_id === 555);
      check("sticky_upsert paths point at the report/pointer bodies this SAME run just wrote to disk",
        writePlan.sticky_upsert.body_path === join(outDir, "report-body.md")
        && writePlan.sticky_upsert.pointer_body_path === join(outDir, "pointer-body.md"));
      check("review_create.commit_id is the FULL 40-char sha, never truncated to RUN.sha's 7 chars",
        writePlan.review_create.commit_id === "906a74781990f75607f0234de963fdbbc3953f2c");
      check("review_create carries exactly one comment, forced to side: RIGHT",
        writePlan.review_create.comments.length === 1 && writePlan.review_create.comments[0].side === "RIGHT");
      check("the inline comment body carries a BUILT (never hand-typed) v2 fingerprint for the claim",
        writePlan.review_create.comments[0].body.includes(
          "<!-- fp:v2:correctness:logic:earlyReturn@src/api/client.ts -->"));
    }

    if (existsSync(join(outDir, "report-body.md"))) {
      const reportBody = readFileSync(join(outDir, "report-body.md"), "utf8");
      check("the optimality card renders with its structural heading, never a raw markdown passthrough",
        reportBody.includes("### Optimality proposal — src/api/client.ts:180"));
      check("t1 (resolved this run) is absent from the rendered open-threads list",
        !reportBody.includes("applyScalarFilter still puts the whole dimension"));
      check("t2's multi-line, markdown-linked ask renders as ONE normalized line (collapsed + link unwrapped + truncated), never raw",
        reportBody.includes("This early-return path never flushes pending writes before returning, "
          + "silently dropping buffered…")
        && !reportBody.includes("[the retry doc](https://example.com/retry)"));
    }

    // Fix-with-Agent0 buttons are built by main() itself, on by default (finalize/fix-links.mjs).
    // Before this, only a caller that hand-built every link got buttons, and nothing noticed when
    // one did not (mthines/agent-skills#213).
    if (existsSync(join(outDir, "report-body.md"))) {
      check("default run, no login: Fix all is still built, calling /implement-suggestion",
        readFileSync(join(outDir, "report-body.md"), "utf8").includes(
          "d0_source=github:pr-reviewer-fix-all")
        && readFileSync(join(outDir, "report-body.md"), "utf8").includes(encodeURIComponent("/implement-suggestion https://github.com/o/r/pull/205")));
    }
    {
      const fxDir = join(e2eDir, "fix-links");
      rmSync(fxDir, { recursive: true, force: true });
      mkdirSync(fxDir, { recursive: true });
      const fxContextPath = join(fxDir, "context.json");
      writeFileSync(fxContextPath, JSON.stringify({ ...e2eContext, reviewerLogin: "rev-bot" }, null, 2));
      const spawnFx = (/** @type {string} */ name, /** @type {string[]} */ extra) => {
        const d = join(fxDir, name);
        const rr = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", fxContextPath,
          "--judgments", judgmentsPath, "--out-dir", d, "--dry-run", ...extra], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
        const plan = existsSync(join(d, "write-plan.json")) ? JSON.parse(readFileSync(join(d, "write-plan.json"), "utf8")) : null;
        const report = existsSync(join(d, "report-body.md")) ? readFileSync(join(d, "report-body.md"), "utf8") : "";
        return { status: rr.status, plan, report };
      };
      const on = spawnFx("on", []);
      check("default run with a login: the inline claim carries a Fix this button scoped to its path:line",
        on.status === 0 && Boolean(on.plan?.review_create?.comments?.[0]?.body.includes("d0_source=github:pr-reviewer-fix-this"))
        && Boolean(on.plan?.review_create?.comments?.[0]?.body.includes(encodeURIComponent("src/api/client.ts:88"))));
      check("default run with a login: Fix all calls /implement-suggestion and Loop /review-loop --merge",
        on.report.includes(encodeURIComponent("/implement-suggestion https://github.com/o/r/pull/205"))
        && on.report.includes(encodeURIComponent("/review-loop https://github.com/o/r/pull/205 --merge")));
      const off = spawnFx("off", ["--no-fix-links"]);
      check("--no-fix-links builds neither placement",
        off.status === 0 && !off.report.includes("goto/agent0")
        && !off.plan?.review_create?.comments?.some((/** @type {any} */ c) => c.body.includes("goto/agent0")));
      writeFileSync(fxContextPath, JSON.stringify({ ...e2eContext, reviewerLogin: "rev-bot", agent0: { fixLinks: false, environment: null, org: null } }, null, 2));
      const cfgOff = spawnFx("cfg-off", []);
      check("agent0_fix_links: false in the review config builds neither placement",
        cfgOff.status === 0 && !cfgOff.report.includes("goto/agent0"));
    }

    {
      // Lens bookkeeping reaches the report: the Run table lists every lens select-lenses.mjs loaded.
      const lnDir = join(e2eDir, "lenses");
      rmSync(lnDir, { recursive: true, force: true });
      mkdirSync(lnDir, { recursive: true });
      const lnContextPath = join(lnDir, "context.json");
      writeFileSync(lnContextPath, JSON.stringify({ ...e2eContext, lenses: { loaded: [
        { name: "tdd", source: "builtin", reason: "auto; applies-to **/*.test.*", files: ["a.test.ts"] },
        { name: "billing-audit", source: "repo", reason: "repo lens; applies-to services/billing/**", files: [] },
      ], skipped: [], notes: [] } }, null, 2));
      const ln = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", lnContextPath,
        "--judgments", judgmentsPath, "--out-dir", join(lnDir, "out"), "--dry-run"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      const lnReport = existsSync(join(lnDir, "out", "report-body.md")) ? readFileSync(join(lnDir, "out", "report-body.md"), "utf8") : "";
      check("context.lenses.loaded renders a Lenses row naming each lens and its trigger",
        ln.status === 0 && /Lenses[^\n]*tdd \(auto\)[^\n]*billing-audit \(repo lens\)/.test(lnReport), (ln.stderr || "").slice(0, 300));
      check("no loaded lenses → no Lenses row", !readFileSync(join(outDir, "report-body.md"), "utf8").includes("| Lenses"));
    }
    check("lensTagged prefixes a lens candidate's body once",
      lensTagged({ finder: "lens", lens: "tdd", body: "x" }).body === "[lens:tdd] x"
      && lensTagged({ finder: "lens", lens: "tdd", body: "[lens:tdd] x" }).body === "[lens:tdd] x");
    check("lensTagged leaves a core finder's candidate untouched",
      lensTagged({ finder: "correctness", lens: "tdd", body: "x" }).body === "x");
    check("lensesLine is undefined with nothing loaded", lensesLine({ loaded: [] }) === undefined && lensesLine(undefined) === undefined);

    // lensTelemetryItems — the run trace's lens events: every lens selected, how, and what it raised.
    {
      const selection = {
        loaded: [
          { name: "tdd", source: "tdd/lens.md", reason: "auto; applies-to **/*.test.*", files: ["a.test.ts", "b.test.ts"] },
          { name: "billing-audit", source: `${LENS_DIR}/billing-audit.md`, reason: "repo lens; applies-to services/billing/**; .review.yaml lenses:", files: ["services/billing/a.ts"] },
          { name: "ledger", source: ".agents/skills/ledger/lens.md", reason: ".review.yaml lenses:; applies-to always", files: [] },
          { name: "ux", source: "ux/lens.md", reason: "--with; applies-to always", files: [] },
          { name: "tdd", source: "elsewhere/lens.md", reason: "auto" },
        ],
        skipped: [{ name: "soc2", reason: "--with names a lens that was not found" }, { name: "ux", reason: "a duplicate" }],
      };
      const lensCands = [
        { finder: "lens", lens: "tdd", verdict: "confirmed" },
        { finder: "lens", lens: "tdd", verdict: "contradicted" },
        { finder: "lens", lens: "animations", verdict: "confirmed" },
        { finder: "lens", lens: "confidence", verdict: "confirmed" },
        { finder: "lens", lens: "mystery", verdict: "contradicted" },
        { finder: "correctness", lens: "tdd", verdict: "confirmed" },
      ];
      const items = /** @type {Array<Record<string, any>>} */ (lensTelemetryItems(selection, lensCands));
      const item = (/** @type {string} */ n) => items.find((i) => i.name === n);
      check("lensTelemetryItems: null when the context has no lens selection, [] when nothing was selected",
        lensTelemetryItems(undefined) === null && lensTelemetryItems({}) === null && JSON.stringify(lensTelemetryItems({ loaded: [], skipped: [] })) === "[]");
      check("lensTelemetryItems: one item per lens, loaded then unlisted then skipped, a repeated name once",
        JSON.stringify(items.map((i) => `${i.status}:${i.name}`)) === '["loaded:tdd","loaded:billing-audit","loaded:ledger","loaded:ux","loaded:animations","loaded:confidence","loaded:mystery","skipped:soc2"]',
        JSON.stringify(items.map((i) => `${i.status}:${i.name}`)));
      check("lensTelemetryItems: origin from the source path, trigger from the first reason clause, files as a count",
        item("tdd")?.origin === "bundled" && item("billing-audit")?.origin === "repo" && item("ledger")?.origin === "repo-skill"
          && item("tdd")?.trigger === "auto" && item("billing-audit")?.trigger === "repo" && item("ledger")?.trigger === "review-yaml" && item("ux")?.trigger === "with"
          && item("tdd")?.files === 2 && item("ledger")?.files === 0);
      check("lensTelemetryItems: a lens's findings are the lens candidates naming it, confirmed counted apart; a core finder's candidate is not a lens finding",
        item("tdd")?.findings === 2 && item("tdd")?.confirmed === 1 && item("ux")?.findings === 0 && item("ux")?.confirmed === 0);
      check("lensTelemetryItems: a lens only a candidate names is loaded and `unlisted`: the gated animations lens `bundled`, a composed lens `composed`, any other name no origin",
        item("animations")?.trigger === "unlisted" && item("animations")?.findings === 1 && item("animations")?.origin === "bundled"
          && item("confidence")?.trigger === "unlisted" && item("confidence")?.origin === "composed"
          && item("mystery")?.trigger === "unlisted" && item("mystery")?.origin === undefined && item("mystery")?.findings === 1,
        JSON.stringify(items.filter((i) => i.trigger === "unlisted")));
      const protoNames = /** @type {Array<Record<string, any>>} */ (lensTelemetryItems({ loaded: [] },
        ["constructor", "toString", "hasOwnProperty"].map((lens) => ({ finder: "lens", lens }))));
      check("lensTelemetryItems: a lens named like an Object.prototype key is never `composed`",
        protoNames.length === 3 && protoNames.every((i) => i.trigger === "unlisted" && i.origin === undefined), JSON.stringify(protoNames));
      check("lensTelemetryItems: every lens in select-lenses.mjs's GATED_LENSES is `bundled` when only a candidate names it",
        GATED_LENSES.length > 0 && GATED_LENSES.every((g) => lensTelemetryItems({ loaded: [] }, [{ finder: "lens", lens: g }])?.[0]?.origin === "bundled"));
      const ranLog = "ran · 2 paths classified · 0 missing · 0 unlinked";
      const quiet = /** @type {Array<Record<string, any>>} */ (lensTelemetryItems({ loaded: [], skipped: [] }, [], { measurability_log: ranLog }));
      check("lensTelemetryItems: measurable is loaded when its step log says it ran, though it raised nothing — origin `composed`, trigger `step`, the log as reason",
        quiet.length === 1 && quiet[0].name === "measurable" && quiet[0].origin === "composed" && quiet[0].trigger === "step"
          && quiet[0].reason === ranLog && quiet[0].findings === 0 && quiet[0].confirmed === 0, JSON.stringify(quiet));
      const allRan = /** @type {Array<Record<string, any>>} */ (lensTelemetryItems({ loaded: [], skipped: [] }, [],
        { measurability_log: ranLog, confidence_log: "ran · 3 scored", verify_behavior_log: "ran · 2 claim(s)" }));
      check("lensTelemetryItems: confidence and verify-behavior load from their own step logs (2.7, 2.6b), in the composed order",
        JSON.stringify(allRan.map((i) => `${i.name}:${i.origin}:${i.trigger}:${i.findings}`)) === '["measurable:composed:step:0","confidence:composed:step:0","verify-behavior:composed:step:0"]'
          && allRan[1].reason === "ran · 3 scored" && allRan[2].reason === "ran · 2 claim(s)", JSON.stringify(allRan));
      const someRan = lensTelemetryItems({ loaded: [], skipped: [] }, [],
        { measurability_log: "skipped (t=0.2)", confidence_log: "skipped (every candidate came from a finder)", verify_behavior_log: "ran · 1 claim(s)" });
      check("lensTelemetryItems: each composed lens follows its own log — a skipped confidence_log loads nothing beside a verify-behavior that ran",
        JSON.stringify(someRan?.map((i) => i.name)) === '["verify-behavior"]', JSON.stringify(someRan));
      const loud = /** @type {Array<Record<string, any>>} */ (lensTelemetryItems({ loaded: [], skipped: [] },
        [{ finder: "lens", lens: "measurable", verdict: "confirmed" }, { finder: "lens", lens: "measurable", verdict: "contradicted" }], { measurability_log: ranLog }));
      check("lensTelemetryItems: a composed lens that ran and raised candidates is one item that counts them",
        loud.length === 1 && loud[0].trigger === "step" && loud[0].findings === 2 && loud[0].confirmed === 1, JSON.stringify(loud));
      check("lensTelemetryItems: a skipped or missing step log loads no composed lens; a candidate naming it is still `composed`",
        JSON.stringify(lensTelemetryItems({ loaded: [] }, [], { measurability_log: "skipped (t=0.2)" })) === "[]"
          && JSON.stringify(lensTelemetryItems({ loaded: [] }, [], undefined)) === "[]"
          && JSON.stringify(lensTelemetryItems({ loaded: [] }, [], { measurability_log: "ranked" })) === "[]"
          && lensTelemetryItems({ loaded: [] }, [{ finder: "lens", lens: "measurable" }], { measurability_log: "skipped (t=0.2)" })?.[0]?.origin === "composed");
      const shadow = lensTelemetryItems({ loaded: [{ name: "measurable", source: `${LENS_DIR}/measurable.md`, reason: "repo lens" }] }, [], { measurability_log: ranLog });
      check("lensTelemetryItems: a selected lens of a composed lens's name keeps its own origin and is listed once",
        shadow?.length === 1 && shadow[0].origin === "repo" && shadow[0].trigger === "repo", JSON.stringify(shadow));
      const tagged = /** @type {Array<Record<string, any>>} */ (lensTelemetryItems({ loaded: [
        { name: "house-style", source: "house-style/lens.md", origin: "installed", reason: "auto; applies-to always" },
        { name: "ux", source: "ux/lens.md", origin: "bundled", reason: "auto" },
        { name: "odd", source: "odd/lens.md", origin: "elsewhere", reason: "auto" },
      ] }));
      check("lensTelemetryItems: select-lenses.mjs's origin wins over the path — an installed lens is `installed`; an unknown one falls back to the path",
        tagged[0].origin === "installed" && tagged[1].origin === "bundled" && tagged[2].origin === "bundled", JSON.stringify(tagged));
      const exported = exportedLensItems([...items, ...quiet, ...tagged]);
      check("lensTelemetryItems: every origin it records survives review-telemetry.mjs's lensItems (the two files share LENS_ORIGINS)",
        [...items, ...quiet, ...tagged].filter((i) => i.status === "loaded" && i.origin).every((i) => exported.find((x) => x.name === i.name)?.origin === i.origin)
          && ["bundled", "composed", "repo", "repo-skill", "installed"].every((o) => exported.some((x) => x.origin === o)),
        JSON.stringify(exported.map((x) => [x.name, x.origin])));
      check("lensOrigin: nothing for no source", lensOrigin(undefined) === undefined && lensOrigin("") === undefined);
      const img = { light: "https://github.com/user-attachments/assets/l", dark: "https://github.com/user-attachments/assets/d", alt: "a" };
      check("impactImageOutcome: added, skipped with prepare's reason, failed with the agent's failure, and nothing for a pre-gate context",
        impactImageOutcome({ impactImage: { eligible: true }, render: { IMPACT_IMAGE: img } }).impact_image === "added"
          && JSON.stringify(impactImageOutcome({ impactImage: { eligible: false, reason: "not enabled (x)" } })) === '{"impact_image":"skipped","impact_image.reason":"not enabled (x)"}'
          && JSON.stringify(impactImageOutcome({ impactImage: { eligible: true, failure: "upload: 401" } })) === '{"impact_image":"failed","impact_image.reason":"upload: 401"}'
          && impactImageOutcome({ impactImage: { eligible: true } })["impact_image.reason"] === "no image reached the renderer"
          && JSON.stringify(impactImageOutcome({})) === "{}");
      check("dispositionCounts: one count per non-inline bucket, absent buckets omitted",
        JSON.stringify(dispositionCounts({ dedupeDropped: [1], confidenceDropped: [1, 2], advisoryDeferred: [], anchorless: [1, 2, 3] }))
          === '{"dedupe_dropped":1,"confidence_dropped":2,"advisory_deferred":0,"anchorless":3}'
          && JSON.stringify(dispositionCounts({ confidenceDropped: [1] })) === '{"confidence_dropped":1}'
          && JSON.stringify(dispositionCounts(null)) === "{}");
      check("finalize spreads dispositionCounts(result) into the run's telemetry attributes",
        /\.\.\.dispositionCounts\(result\),/.test(readFileSync(fileURLToPath(import.meta.url), "utf8")));
      const sev = severityCounts({
        inline: [{ severity: "high", blocking: true }, { severity: "medium", blocking: false }, { severity: "medium" }],
        deferred: [{ severity: "critical", blocking: true }],
        confidenceDropped: [{ severity: "low", blocking: true }],
      });
      check("severityCounts: one count per tier over inline and deferred, every tier written (zero included), blocking counted, dropped buckets ignored",
        JSON.stringify(sev) === '{"findings.critical":1,"findings.high":1,"findings.medium":2,"findings.low":0,"findings.blocking":2}', JSON.stringify(sev));
      check("severityCounts: the tiers sum to inline + deferred",
        SEVERITY_TIERS.reduce((n, t) => n + sev[`findings.${t}`], 0) === 4);
      check("severityCounts: zero findings record zeros; a result without both arrays records nothing",
        JSON.stringify(severityCounts({ inline: [], deferred: [] })) === '{"findings.critical":0,"findings.high":0,"findings.medium":0,"findings.low":0,"findings.blocking":0}'
          && JSON.stringify(severityCounts({ inline: [] })) === "{}" && JSON.stringify(severityCounts(null)) === "{}");
      const byFinder = finderCounts({
        inline: [{ finder: "correctness" }, { finder: "consumer-impact" }, { finder: "consumer-impact" }],
        deferred: [{ finder: "lens" }, {}, { finder: "not-in-the-schema" }],
      });
      check("finderCounts: every finder is written, zero included; counts per finder over inline and deferred; hyphens become underscores; a missing or unlisted finder is unknown",
        byFinder["findings.by_finder.correctness"] === 1 && byFinder["findings.by_finder.consumer_impact"] === 2
          && byFinder["findings.by_finder.lens"] === 1 && byFinder["findings.by_finder.unknown"] === 2
          && byFinder["findings.by_finder.dependency"] === 0 && Object.keys(byFinder).length === FINDER_KEYS.length, JSON.stringify(byFinder));
      check("finderCounts: the counts sum to inline + deferred, and every key passes the span-key allowlist",
        Object.values(byFinder).reduce((n, v) => n + v, 0) === 6
          && Object.keys(byFinder).every((k) => ALLOWED_SPAN_KEY(`pr_review.${k}`)));
      check("finderCounts: a re-run with fewer finders overwrites the first run's counts, key for key",
        { ...finderCounts({ inline: [{ finder: "intent" }], deferred: [] }), ...finderCounts({ inline: [], deferred: [] }) }["findings.by_finder.intent"] === 0);
      check("finderCounts: a result without both arrays records nothing",
        JSON.stringify(finderCounts({ inline: [] })) === "{}" && JSON.stringify(finderCounts(null)) === "{}");
      check("finderCounts: FINDER_KEYS is judgments.schema.json's finder enum, normalized, plus unknown",
        JSON.stringify(FINDER_KEYS) === JSON.stringify([...(await import("./validate-judgments.mjs")).loadSchema().$defs.finder.enum.map((/** @type {string} */ n) => n.replace(/[^a-z0-9]+/g, "_")), "unknown"]));
      check("finalize spreads finderCounts(result) into the run's telemetry attributes",
        /\.\.\.finderCounts\(result\),/.test(readFileSync(fileURLToPath(import.meta.url), "utf8")));
      check("recordFinalizeTelemetry never swallows a telemetry failure silently: it says so on stderr",
        /\} catch \(e\) \{\n(?:\s*\/\/.*\n)*\s*process\.stderr\.write\(`finalize: run telemetry not recorded — /.test(readFileSync(fileURLToPath(import.meta.url), "utf8")));
      check("severityCounts: the tiers are judgments.schema.json's severity_tier enum",
        JSON.stringify((await import("./validate-judgments.mjs")).loadSchema().$defs.severity_tier.enum) === JSON.stringify(SEVERITY_TIERS));

      // priorCounts: the re-review counts. Own threads carry a v2 marker; T3 is another automation's
      // under the same login (no marker). Inline finding A repeats open own thread T1; B matches T2,
      // which is resolved, so only A is a repost.
      const fpm = await import("./fingerprint.mjs");
      const F = (/** @type {any} */ o) => ({ finder: "correctness", defect_class: "logic", symbol: "foo", path: "src/a.ts", line: 10, prefix: "issue",
        severity: "high", blocking: false, body: "b", final: 90, verdict: "confirmed", ...o });
      const fpOf = (/** @type {string} */ symbol, /** @type {string} */ path) => fpm.buildFingerprint({ finder: "correctness", defectClass: "logic", symbol, path });
      const prThreads = [
        { thread_id: "T1", root_comment_id: 101, is_resolved: false, root_body: `issue: x\n${fpm.marker(fpOf("foo", "src/a.ts"))}` },
        { thread_id: "T2", root_comment_id: 102, is_resolved: true, root_body: `issue: y\n${fpm.marker(fpOf("bar", "src/b.ts"))}` },
        { thread_id: "T3", root_comment_id: 103, is_resolved: false, root_body: "issue: another automation said this, with no marker" },
        { thread_id: "T4", root_comment_id: 104, is_resolved: false, root_body: `suggestion: z\n${fpm.marker(fpOf("qux", "src/q.ts"))}` },
        { thread_id: "T5", root_comment_id: 105, is_resolved: false, root_body: "issue: w\n<!-- fp:v9:correctness:logic:foo@src/a.ts -->" },
      ];
      const rrResult = { inline: [F({}), F({ symbol: "bar", path: "src/b.ts" })], deferred: [F({ symbol: "baz", path: "src/c.ts", first_seen_sha: "9f8e7d6" })] };
      const rrJudgments = {
        candidates: [...rrResult.inline, ...rrResult.deferred, F({ symbol: "low", path: "src/l.ts", first_seen_sha: "9f8e7d6", final: 40 })],
        prior_dedup: [
          { path: "src/a.ts", line: 12, prefix: "issue", reason: "already-posted", comment_id: 101 },
          { path: "src/d.ts", line: 3, prefix: "issue", reason: "already-posted", comment_id: 103 },
          { path: "src/e.ts", line: 4, prefix: "suggestion", reason: "flip-flop", comment_id: 102 },
          { path: "src/f.ts", line: 5, prefix: "issue", reason: "addressed", first_seen_sha: "9f8e7d6" },
        ],
        threads: [{ thread_id: "T1", classification: "persisting" }, { thread_id: "T2", classification: "fixed", reply: "r" },
          { thread_id: "T3", classification: "fixed", reply: "r" }, { thread_id: "T4", classification: "obsolete", reply: "r" },
          { thread_id: "T5", classification: "declined", reply: "r" }],
      };
      const sorted = (/** @type {Record<string, any>} */ o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
      check("ownThreads keeps only threads whose first comment carries a valid v2 marker — never another automation's, never an unrecognised marker",
        JSON.stringify(ownThreads(prThreads).map((t) => t.thread_id)) === '["T1","T2","T4"]' && ownThreads(undefined).length === 0);
      const rr = priorCounts({ priorRun: { source: "state-record", carriedIn: 4 }, threads: prThreads }, rrJudgments, rrResult);
      check("priorCounts on a re-review: new/carried split, repeats (one foreign), a flip-flop, withdrawn = addressed + own fixed/obsolete threads, a repost, a lost carried finding",
        sorted(rr.attrs) === sorted({
          "findings.reposted": 1, "findings.new": 2, "findings.carried": 1, "findings.repeat_dropped": 2, "findings.repeat_dropped_foreign": 1,
          "findings.flip_flop_dropped": 1, "findings.withdrawn": 3, "prior.carried_in": 4, "findings.carried_unaccounted": 1,
          "prior.check": "reposted,carried_lost",
        }), JSON.stringify(rr.attrs));
      check("priorCounts: each problem is a warning naming its count",
        rr.warnings.length === 2 && /^1 inline finding\(s\) repeat an open pr-reviewer thread/.test(rr.warnings[0]) && /^1 of 4 carried finding\(s\)/.test(rr.warnings[1]),
        rr.warnings.join(" | "));
      check("priorCounts: new + carried equals posted_inline + deferred, the population severityCounts counts",
        Number(rr.attrs["findings.new"]) + Number(rr.attrs["findings.carried"]) === rrResult.inline.length + rrResult.deferred.length
          && SEVERITY_TIERS.reduce((n, t) => n + severityCounts(rrResult)[`findings.${t}`], 0) === rrResult.inline.length + rrResult.deferred.length);
      const clean = priorCounts({ priorRun: { source: "state-record", carriedIn: 3 }, threads: prThreads.slice(1) }, rrJudgments, rrResult);
      check("priorCounts: a re-review with every carried finding accounted for and no repost says prior.check=ok and warns nothing",
        clean.attrs["prior.check"] === "ok" && clean.attrs["findings.carried_unaccounted"] === 0 && clean.attrs["findings.reposted"] === 0 && clean.warnings.length === 0,
        JSON.stringify(clean));
      const first = priorCounts({ priorRun: { source: "none" }, threads: [] }, { candidates: rrResult.inline, threads: [] }, { inline: rrResult.inline, deferred: [] });
      check("priorCounts on a first run: everything reported is new, nothing else, no prior.check, no warning — prior_dedup not needed",
        sorted(first.attrs) === sorted({ "findings.reposted": 0, "findings.new": 2, "findings.carried": 0, "findings.repeat_dropped": 0,
          "findings.repeat_dropped_foreign": 0, "findings.flip_flop_dropped": 0, "findings.withdrawn": 0 }) && first.warnings.length === 0, JSON.stringify(first));
      const { prior_dedup: _pd, ...noDedup } = rrJudgments;
      const unrecorded = priorCounts({ priorRun: { source: "github-fallback-rung" }, threads: prThreads }, noDedup, rrResult);
      check("priorCounts on a re-review without prior_dedup: no model-dependent count (unknown, never zero), prior.check names it, and a warning says so",
        sorted(unrecorded.attrs) === sorted({ "findings.reposted": 1, "prior.check": "reposted,unrecorded" })
          && unrecorded.warnings.some((w) => /re-review wrote no prior_dedup/.test(w)), JSON.stringify(unrecorded));
      check("priorCounts: without context.threads there is no repost or foreign count; without both result arrays, nothing",
        !("findings.reposted" in priorCounts({ priorRun: { source: "none" } }, rrJudgments, rrResult).attrs)
          && !("findings.repeat_dropped_foreign" in priorCounts({ priorRun: { source: "none" } }, rrJudgments, rrResult).attrs)
          && JSON.stringify(priorCounts({}, rrJudgments, { inline: [] })) === '{"attrs":{},"warnings":[]}');
      check("carriedFindingsFor: the record's shape, an arriving first_seen_sha kept, a first deferral stamped with this run's SHA, no line when there is none",
        JSON.stringify(carriedFindingsFor([F({ first_seen_sha: "9f8e7d6" }), F({ line: undefined, path: "package.json" })], "abc1234")) === JSON.stringify([
          { path: "src/a.ts", line: 10, prefix: "issue", body: "b", confidence: 90, first_seen_sha: "9f8e7d6" },
          { path: "package.json", prefix: "issue", body: "b", confidence: 90, first_seen_sha: "abc1234" },
        ]) && JSON.stringify(carriedFindingsFor(undefined, "abc1234")) === "[]");
      const zdJudgments = { candidates: [], gates: { gate1: { status: "PASS", details: "x" }, gate4: { precandidate_dispositions: [], ai_stub_findings: [] },
        gate5: { status: "PASS", details: "x" } }, threads: [], memory: { relevance_rules: [], lessons_used: [] }, summary: "" };
      const baseMerge = { mode: "incremental-quick", headSha: "abc1234def", deltaLines: 0, deltaNewFiles: 0, scopePaths: [] };
      check("step2Skipped: the short-circuit's own test — an unmoved head, or no delta lines and no new file (a base merge, or a binary-only push that still lists its file); never a reviewed delta, a new file, a full run, or a context without deltaNewFiles",
        step2Skipped({ mode: "zero-delta" }) && step2Skipped(baseMerge) && step2Skipped({ ...baseMerge, mode: "incremental" })
          && step2Skipped({ ...baseMerge, scopePaths: ["docs/review-levers.png"] })
          && !step2Skipped({ ...baseMerge, deltaNewFiles: 1 }) && !step2Skipped({ ...baseMerge, deltaLines: 4 })
          && !step2Skipped({ ...baseMerge, mode: "full" }) && !step2Skipped({ mode: "incremental", deltaLines: 0, scopePaths: [] }) && !step2Skipped({}));
      check("finalizeReview returns carriedFindings as a list on a reviewed run, and null when Step 2 was skipped (unmoved head or base merge) so Step 4c keeps the record's list",
        JSON.stringify(finalizeReview({ context: { mode: "full", headSha: "abc1234def" }, judgments: zdJudgments }).carriedFindings) === "[]"
          && finalizeReview({ context: { mode: "zero-delta", headSha: "abc1234def" }, judgments: zdJudgments }).carriedFindings === null
          && finalizeReview({ context: baseMerge, judgments: zdJudgments }).carriedFindings === null);
      const zd = priorCounts({ mode: "zero-delta", priorRun: { source: "state-record", carriedIn: 4 }, threads: prThreads.slice(1) }, noDedup, { inline: [], deferred: [] });
      const bm = priorCounts({ ...baseMerge, priorRun: { source: "state-record", carriedIn: 4 }, threads: prThreads.slice(1) }, noDedup, { inline: [], deferred: [] });
      check("priorCounts when Step 2 was skipped (zero-delta, or a base merge): no carried-loss check and no `unrecorded` without prior_dedup — nothing was dropped or re-admitted",
        [zd, bm].every((x) => x.attrs["prior.check"] === "ok" && !("prior.carried_in" in x.attrs) && !("findings.carried_unaccounted" in x.attrs)
          && x.attrs["findings.new"] === 0 && x.warnings.length === 0), JSON.stringify({ zd, bm }));
      check("main prints every priorCounts warning except in the --no-telemetry preview",
        /if \(!opts\["no-telemetry"\]\) for \(const w of prior\.warnings\) console\.error\(`finalize: warning — \$\{w\}`\);/.test(readFileSync(fileURLToPath(import.meta.url), "utf8")));
      check("finalize passes impactImageOutcome(context) and priorCounts(...).attrs into the run's telemetry attributes",
        /impactImage: impactImageOutcome\(context\), prior: prior\.attrs \}\);/.test(readFileSync(fileURLToPath(import.meta.url), "utf8"))
          && /const prior = priorCounts\(context, judgments, result\);/.test(readFileSync(fileURLToPath(import.meta.url), "utf8")));
    }

    {
      // The lenses reach the run trace: finalize writes one `lenses` ledger record from context.lenses
      // and the candidates, and the dry run's summary lists them. A context with no lenses writes none.
      const ltDir = join(e2eDir, "lens-telemetry");
      rmSync(ltDir, { recursive: true, force: true });
      mkdirSync(ltDir, { recursive: true });
      const off = { ...process.env, PR_REVIEWER_TELEMETRY: "off" };
      spawnSync(process.execPath, [join(HERE, "review-telemetry.mjs"), "begin", "--run-dir", ltDir], { encoding: "utf8", env: off });
      writeFileSync(join(ltDir, "context.json"), JSON.stringify({ ...e2eContext, lenses: { loaded: [
        { name: "tdd", source: "tdd/lens.md", reason: "auto; applies-to **/*.test.*", files: ["a.test.ts"] },
        { name: "billing-audit", source: `${LENS_DIR}/billing-audit.md`, reason: "repo lens; applies-to services/billing/**", files: [] },
      ], skipped: [{ name: "soc2", reason: "--with names a lens that was not found" }], notes: [] } }, null, 2));
      const ltJudgmentsPath = join(ltDir, "judgments.json");
      writeFileSync(ltJudgmentsPath, JSON.stringify({ ...e2eJudgments,
        lenses: { ...e2eJudgments.lenses, verify_behavior_log: "ran · 1 claim(s)", confidence_log: "skipped (every candidate came from a finder)" },
        candidates: [...e2eJudgments.candidates, {
        ...e2eJudgments.candidates[0], finder: "lens", lens: "tdd", line: 120, symbol: "retryLoop", severity: "medium", blocking: false,
        claim: "the retry loop has no test", bad_outcome: "a backoff regression ships unnoticed", evidence: ["src/api/client.ts:120"],
        title: "The retry loop has no test", body: "The retry loop at this line has no test covering its backoff.",
      }] }, null, 2));
      const lt = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", join(ltDir, "context.json"),
        "--judgments", ltJudgmentsPath, "--out-dir", join(ltDir, "out"), "--dry-run"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: off });
      const lensRec = readLedger(ltDir).filter((r) => r.t === "lenses").pop();
      const ltSummary = existsSync(join(ltDir, "telemetry-summary.json")) ? JSON.parse(readFileSync(join(ltDir, "telemetry-summary.json"), "utf8")) : {};
      check("finalize records context.lenses as one `lenses` ledger record, the lens candidate counted against its lens",
        lt.status === 0 && Array.isArray(lensRec?.items)
          && JSON.stringify(lensRec.items.map((/** @type {any} */ i) => `${i.status}:${i.name}:${i.trigger ?? ""}`)) === '["loaded:tdd:auto","loaded:billing-audit:repo","loaded:measurable:step","loaded:verify-behavior:step","skipped:soc2:"]'
          && lensRec.items[0].findings === 1 && lensRec.items[0].confirmed === 1 && lensRec.items[1].findings === 0,
        (lt.stderr || "").slice(0, 300) || JSON.stringify(lensRec));
      check("finalize records each composed lens whose judgments.lenses log ran — measurable and verify-behavior — as `composed`, though neither raised anything; a skipped confidence_log records none",
        [2, 3].every((i) => lensRec?.items?.[i]?.origin === "composed" && lensRec.items[i].findings === 0 && /^ran\b/.test(lensRec.items[i].reason || ""))
          && lensRec?.items?.[3]?.reason === "ran · 1 claim(s)" && !lensRec?.items?.some((/** @type {any} */ i) => i.name === "confidence"),
        JSON.stringify(lensRec?.items?.slice(2)));
      const ltRunAttrs = Object.assign({}, ...readLedger(ltDir).filter((r) => r.t === "attr" && r.target === "run").map((r) => r.attrs || {}));
      check("finalize records the reported findings' severity on the run: the high blocking finding counts, the anchorless medium lens finding (line 120 is outside the diff) does not, and the tiers sum to posted_inline + deferred",
        ltRunAttrs["findings.critical"] === 0 && ltRunAttrs["findings.high"] === 1 && ltRunAttrs["findings.medium"] === 0
          && ltRunAttrs["findings.low"] === 0 && ltRunAttrs["findings.blocking"] === 1 && ltRunAttrs.anchorless === 1
          && SEVERITY_TIERS.reduce((n, t) => n + ltRunAttrs[`findings.${t}`], 0) === ltRunAttrs.posted_inline + ltRunAttrs.deferred,
        JSON.stringify(ltRunAttrs));
      const ltResult = JSON.parse(readFileSync(join(ltDir, "out", "finalize-result.json"), "utf8"));
      check("a first run records everything it reported as new and no prior.check, and finalize-result.json carries carriedFindings",
        ltRunAttrs["findings.new"] === ltRunAttrs.posted_inline + ltRunAttrs.deferred && ltRunAttrs["findings.carried"] === 0
          && ltRunAttrs["prior.check"] === undefined && Array.isArray(ltResult.carriedFindings) && ltResult.carriedFindings.length === ltRunAttrs.deferred,
        JSON.stringify(ltRunAttrs));

      // A re-review (the state record was read) whose judgments carry no prior_dedup: said on stderr, and
      // recorded as prior.check=unrecorded with no new/carried counts. With prior_dedup: [] it is `ok`.
      for (const [label, withDedup] of /** @type {Array<[string, boolean]>} */ ([["without prior_dedup", false], ["with prior_dedup: []", true]])) {
        const rrDir = join(e2eDir, `rereview-${withDedup ? "dedup" : "nodedup"}`);
        rmSync(rrDir, { recursive: true, force: true });
        mkdirSync(rrDir, { recursive: true });
        spawnSync(process.execPath, [join(HERE, "review-telemetry.mjs"), "begin", "--run-dir", rrDir], { encoding: "utf8", env: off });
        writeFileSync(join(rrDir, "context.json"), JSON.stringify({ ...e2eContext, priorRun: { ...e2eContext.priorRun, source: "state-record", carriedIn: 0 } }, null, 2));
        const { prior_dedup: _drop, ...base } = /** @type {any} */ (e2eJudgments);
        writeFileSync(join(rrDir, "judgments.json"), JSON.stringify(withDedup ? { ...base, prior_dedup: [] } : base, null, 2));
        const rrRun = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", join(rrDir, "context.json"),
          "--judgments", join(rrDir, "judgments.json"), "--out-dir", join(rrDir, "out"), "--dry-run"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: off });
        const rrAttrs = Object.assign({}, ...readLedger(rrDir).filter((r) => r.t === "attr" && r.target === "run").map((r) => r.attrs || {}));
        if (withDedup) {
          check(`a re-review ${label} records prior.check=ok and the new/carried split, and warns nothing`,
            rrRun.status === 0 && rrAttrs["prior.check"] === "ok" && rrAttrs["findings.new"] === rrAttrs.posted_inline + rrAttrs.deferred
              && rrAttrs["findings.carried_unaccounted"] === 0 && !/finalize: warning — re-review/.test(rrRun.stderr || ""), JSON.stringify(rrAttrs));
        } else {
          check(`a re-review ${label} prints the finalize warning and records prior.check=unrecorded with no new/carried count`,
            rrRun.status === 0 && /finalize: warning — re-review wrote no prior_dedup/.test(rrRun.stderr || "")
              && rrAttrs["prior.check"] === "unrecorded" && rrAttrs["findings.new"] === undefined, `${JSON.stringify(rrAttrs)} ${(rrRun.stderr || "").slice(0, 200)}`);
        }
      }
      check("the dry run's telemetry summary lists the lenses",
        JSON.stringify(ltSummary.lenses?.loaded?.map((/** @type {any} */ l) => l.name)) === '["tdd","billing-audit","measurable","verify-behavior"]' && ltSummary.lenses?.skipped?.[0]?.name === "soc2",
        JSON.stringify(ltSummary.lenses));

      const noLensDir = join(e2eDir, "lens-telemetry-absent");
      rmSync(noLensDir, { recursive: true, force: true });
      mkdirSync(noLensDir, { recursive: true });
      spawnSync(process.execPath, [join(HERE, "review-telemetry.mjs"), "begin", "--run-dir", noLensDir], { encoding: "utf8", env: off });
      const { lenses: _dropped, ...noLensContext } = e2eContext;
      writeFileSync(join(noLensDir, "context.json"), JSON.stringify(noLensContext, null, 2));
      const nl = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", join(noLensDir, "context.json"),
        "--judgments", judgmentsPath, "--out-dir", join(noLensDir, "out"), "--dry-run"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: off });
      check("a context with no lens selection records no `lenses` ledger record — unknown, not zero",
        nl.status === 0 && readLedger(noLensDir).length > 0 && !readLedger(noLensDir).some((r) => r.t === "lenses"), (nl.stderr || "").slice(0, 300));
    }

    {
      // The impact-image preview (posting.md) runs a dry run before the real finalize; with
      // --no-telemetry it must leave the run ledger untouched, so the real finalize is the one traced.
      const ntDir = join(e2eDir, "no-telemetry");
      rmSync(ntDir, { recursive: true, force: true });
      mkdirSync(ntDir, { recursive: true });
      spawnSync(process.execPath, [join(HERE, "review-telemetry.mjs"), "begin", "--run-dir", ntDir],
        { encoding: "utf8", env: { ...process.env, PR_REVIEWER_TELEMETRY: "off" } });
      writeFileSync(join(ntDir, "context.json"), JSON.stringify(e2eContext, null, 2));
      const before = readLedger(ntDir).length;
      const nt = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", join(ntDir, "context.json"),
        "--judgments", judgmentsPath, "--out-dir", join(ntDir, "out"), "--dry-run", "--no-telemetry"],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, PR_REVIEWER_TELEMETRY: "off" } });
      check("--dry-run --no-telemetry renders the report but leaves the run ledger untouched",
        nt.status === 0 && before > 0 && readLedger(ntDir).length === before
          && existsSync(join(ntDir, "out", "report-body.md")), (nt.stderr || "").slice(0, 300));
    }

    // An incremental re-review with a prepare-review-SHAPED context: the prior SHA lives only at
    // `priorRun.priorSha` (full 40-char), never at a top-level `priorSha`. Before the fix the
    // renderer failed closed on a missing RUN.prior_sha and no report rendered (#213).
    {
      const incDir = join(e2eDir, "incremental-nested-prior");
      rmSync(incDir, { recursive: true, force: true });
      mkdirSync(incDir, { recursive: true });
      const incContextPath = join(incDir, "context.json");
      writeFileSync(incContextPath, JSON.stringify({
        ...e2eContext, mode: "incremental", routing: { tier: "standard" },
        priorRun: { ...e2eContext.priorRun, priorSha: "1A2B3C4D5E6F7a8b9c0d1e2f3a4b5c6d7e8f9a0b" },
      }, null, 2));
      const ri = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", incContextPath,
        "--judgments", judgmentsPath, "--out-dir", join(incDir, "out"), "--dry-run"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      const incReport = existsSync(join(incDir, "out", "report-body.md")) ? readFileSync(join(incDir, "out", "report-body.md"), "utf8") : "";
      check("incremental context with priorRun.priorSha only (prepare-review's shape) exits 0 and renders report-body.md",
        ri.status === 0 && incReport.length > 0, (ri.stderr || "").trim().slice(0, 300));
      check("the nested 40-char prior sha reaches the report as its sha7 form",
        incReport.includes("delta since `1a2b3c4`"));
    }

    // D8/D9 (plan feat/pr-reviewer-shrink-fanout-ab, AC-17): a HISTORICAL context.json (the
    // context.historical block prepare-review.mjs's --review-sha attaches) must refuse a real
    // finalize.mjs run unless --dry-run is also passed, and once it is, the write-plan.json it
    // writes self-identifies as historical/dry-run. Two real subprocess spawns against the SAME
    // historical context — never a unit-level stand-in, since AC-17 is about main()'s own I/O
    // boundary (the exit code and the presence/absence of write-plan.json on disk), the exact
    // thing only spawning the real CLI proves.
    {
      const histDir = join(e2eDir, "historical-test");
      rmSync(histDir, { recursive: true, force: true });
      mkdirSync(histDir, { recursive: true });
      const histContext = withRenderAt({
        ...e2eContext,
        historical: {
          review_sha: "906a74781990f75607f0234de963fdbbc3953f2",
          thread_state_as_of: "now", description_as_of: "now", ci: "not-read",
          live_head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      }, "2026-09-25T12:00:00Z");
      const histContextPath = join(histDir, "context.json");
      writeFileSync(histContextPath, JSON.stringify(histContext, null, 2));

      const noDryOutDir = join(histDir, "out-no-dry-run");
      const rNoDry = spawnSync(process.execPath, [
        join(HERE, "finalize.mjs"),
        "--context", histContextPath, "--judgments", judgmentsPath, "--out-dir", noDryOutDir,
      ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      check("a HISTORICAL context without --dry-run: finalize.mjs exits non-zero",
        rNoDry.status !== 0, `exit ${rNoDry.status}`);
      check("a HISTORICAL context without --dry-run: no write-plan.json is written",
        !existsSync(join(noDryOutDir, "write-plan.json")));

      const dryOutDir = join(histDir, "out-dry-run");
      const rDry = spawnSync(process.execPath, [
        join(HERE, "finalize.mjs"),
        "--context", histContextPath, "--judgments", judgmentsPath, "--out-dir", dryOutDir, "--dry-run",
      ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      check("a HISTORICAL context WITH --dry-run: finalize.mjs exits 0",
        rDry.status === 0, (rDry.stderr || "").trim().slice(0, 300));
      if (existsSync(join(dryOutDir, "write-plan.json"))) {
        const histPlan = JSON.parse(readFileSync(join(dryOutDir, "write-plan.json"), "utf8"));
        check("a HISTORICAL, --dry-run write-plan.json carries dry_run: true", histPlan.dry_run === true);
        check("a HISTORICAL, --dry-run write-plan.json carries historical.review_sha verbatim",
          Boolean(histPlan.historical) && histPlan.historical.review_sha === "906a74781990f75607f0234de963fdbbc3953f2");
        check("a HISTORICAL, --dry-run write-plan.json's lorekit_write stays empty",
          Array.isArray(histPlan.lorekit_write) && histPlan.lorekit_write.length === 0);
      } else {
        check("a HISTORICAL, --dry-run write-plan.json is written", false, "file missing");
      }
    }

    // A/B round 3: an --isolated context carries the live sticky id (the dry-run rehearses the
    // exact write), so finalize must refuse it without --dry-run, and a --dry-run plan must carry
    // the `isolated` marker execute-write-plan.mjs refuses on.
    {
      const isoDir = join(e2eDir, "isolated-test");
      rmSync(isoDir, { recursive: true, force: true });
      mkdirSync(isoDir, { recursive: true });
      const isoContext = withRenderAt({
        ...e2eContext, isolated: true,
        priorRun: { ...(e2eContext.priorRun || {}), stickyCommentId: 5839554292 },
      }, "2026-09-25T12:00:00Z");
      const isoContextPath = join(isoDir, "context.json");
      writeFileSync(isoContextPath, JSON.stringify(isoContext, null, 2));
      const isoNoDry = join(isoDir, "out-no-dry-run");
      const rIso = spawnSync(process.execPath, [
        join(HERE, "finalize.mjs"),
        "--context", isoContextPath, "--judgments", judgmentsPath, "--out-dir", isoNoDry,
      ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      check("an --isolated context without --dry-run: finalize.mjs exits non-zero, naming --isolated",
        rIso.status !== 0 && /--isolated/.test(rIso.stderr || ""), `exit ${rIso.status}`);
      check("an --isolated context without --dry-run: no write-plan.json is written",
        !existsSync(join(isoNoDry, "write-plan.json")));
      const isoDry = join(isoDir, "out-dry-run");
      const rIsoDry = spawnSync(process.execPath, [
        join(HERE, "finalize.mjs"),
        "--context", isoContextPath, "--judgments", judgmentsPath, "--out-dir", isoDry, "--dry-run",
      ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      const isoPlanPath = join(isoDry, "write-plan.json");
      const isoPlan = existsSync(isoPlanPath) ? JSON.parse(readFileSync(isoPlanPath, "utf8")) : null;
      check("an --isolated, --dry-run write-plan.json carries isolated: true and dry_run: true",
        rIsoDry.status === 0 && isoPlan?.isolated === true && isoPlan?.dry_run === true,
        (rIsoDry.stderr || "").trim().slice(0, 300));
    }

    // D16 CLI-level coverage: `--writer findings-bus` is branch-reviewer's entire output path, and
    // until now only finalizeReview()'s pure `findingsBusRecords` array was self-tested — the CLI
    // main() branch that skips the GitHub-shaped artifacts and appends the bus file was exercised
    // only by a live branch-reviewer run. Spawn the SAME e2e fixture pair with --writer findings-bus
    // to prove the real I/O boundary: no write-plan.json, no report/pointer/inline render, and a
    // findings.jsonl record with the documented field set.
    const busTestDir = join(e2eDir, "bus-test");
    rmSync(busTestDir, { recursive: true, force: true });
    mkdirSync(busTestDir, { recursive: true });
    const busOutDir = join(busTestDir, "out");

    const busRun = spawnSync(process.execPath, [
      join(HERE, "finalize.mjs"),
      "--context", contextPath, "--judgments", judgmentsPath, "--out-dir", busOutDir,
      "--writer", "findings-bus",
    ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    check("finalize.mjs --writer findings-bus exits 0 against the same real-shaped input",
      busRun.status === 0, (busRun.stderr || "").trim().slice(0, 500));

    check("--writer findings-bus writes NO GitHub write plan (write-plan.json absent)",
      !existsSync(join(busOutDir, "write-plan.json")));
    check("--writer findings-bus renders no report/pointer/inline artifacts",
      !existsSync(join(busOutDir, "report-body.md"))
      && !existsSync(join(busOutDir, "pointer-body.md"))
      && !existsSync(join(busOutDir, "inline")));
    check("--writer findings-bus still writes finalize-result.json (local diagnostic, not a GitHub write)",
      existsSync(join(busOutDir, "finalize-result.json")));

    const busPath = join(busTestDir, "findings.jsonl");
    check("findings.jsonl is written as a sibling of --out-dir (the branch dir)", existsSync(busPath));
    if (existsSync(busPath)) {
      const lines = readFileSync(busPath, "utf8").trim().split("\n").filter(Boolean);
      check("findings.jsonl carries exactly one record for the one cleared candidate", lines.length === 1);
      if (lines.length === 1) {
        const rec = JSON.parse(lines[0]);
        const { FINDINGS_BUS_FIELDS: fields } = await import(pathToFileURL(join(HERE, "finalize/findings-bus.mjs")).href);
        check("the record's fp is built via fingerprint.mjs from the finding's finder/defect-class/symbol/path",
          rec.fp === "correctness:logic:earlyReturn@src/api/client.ts");
        check("the record carries findings-bus.md's documented field set, exactly",
          JSON.stringify(Object.keys(rec).sort()) === JSON.stringify([...fields].sort()));
      }
    }

    // `--bus-path` override: branch-reviewer's own `--out <path>` grammar names an arbitrary
    // file, which `dirname(--out-dir)/findings.jsonl` cannot express on its own.
    const customBusPath = join(busTestDir, "custom", "my-findings.jsonl");
    const busOutDir2 = join(busTestDir, "out2");
    const busRun2 = spawnSync(process.execPath, [
      join(HERE, "finalize.mjs"),
      "--context", contextPath, "--judgments", judgmentsPath, "--out-dir", busOutDir2,
      "--writer", "findings-bus", "--bus-path", customBusPath,
    ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    check("finalize.mjs --writer findings-bus --bus-path exits 0", busRun2.status === 0, (busRun2.stderr || "").trim().slice(0, 500));
    check("--bus-path writes to the exact named file, not the dirname(--out-dir) default",
      existsSync(customBusPath) && !existsSync(join(busTestDir, "out2", "findings.jsonl")));
  }

  // Run every finalize/*.mjs module's own --self-test too (each is independently
  // self-tested and independently spawned by L1 — this is belt-and-braces so a
  // `finalize.mjs --self-test` alone still proves the whole library is green).
  for (const rel of FINALIZE_SELF_TESTS) {
    const p = join(HERE, rel);
    const r = spawnSync(process.execPath, [p, "--self-test"], { encoding: "utf8" });
    check(`${rel} --self-test passes`, r.status === 0, (r.stdout || "").trim().split("\n").slice(-3).join(" | ") || r.stderr?.slice(0, 200));
  }

  if (failed > 0) {
    console.error(`\nfinalize self-test: ${failed} check(s) failed`);
    process.exit(1);
  }
  console.log("\n✓ finalize self-test: all checks passed");
}

/**
 * The topology this run actually ran, for the trace. prepare-review.mjs records the BUDGET's
 * topology when the run begins, before anyone knows whether an intent worker will arrive: a
 * `hybrid` budget whose intent finder never came back as its own worker (no caller dispatched
 * one, or the reviewer held no dispatch tool) ran that finder in-context, and the trace said
 * `hybrid` anyway.
 * @param {any} context
 * @returns {string|undefined}
 */
export function effectiveTopology(context) {
  const budgeted = context?.budget?.topology;
  if (budgeted === "hybrid" && context?.intentIsolated !== true) return "in-context";
  return budgeted;
}

/** When this process started — the `finalize` step span's start (review-telemetry.mjs). */
const PROCESS_START_NS = BigInt(Date.now()) * 1_000_000n;

/**
 * The routing decision as run-span attributes: the deep triggers that fired (absent when none), whether
 * delta scaling waived the size triggers, and where the routing's history came from. A context with no
 * routing records nothing.
 * @param {any} routing @param {string|undefined} stateStatus @param {string|undefined} [stateSource]
 * @returns {Record<string, string|boolean>}
 */
export function routingAttrs(routing, stateStatus, stateSource) {
  if (!routing || typeof routing !== "object") return {};
  const triggers = Array.isArray(routing.triggers) ? routing.triggers.filter((/** @type {any} */ t) => typeof t === "string") : [];
  return {
    ...(triggers.length ? { triggers: triggers.join(",") } : {}),
    delta_scaled: routing.deltaScaled === true,
    ...(typeof stateStatus === "string" && stateStatus ? { state_status: stateStatus } : {}),
    ...(typeof stateSource === "string" && stateSource ? { state_source: stateSource } : {}),
  };
}

/**
 * Record the `finalize` step and the run's outcome in the run-telemetry ledger next to
 * context.json, and — on a dry run, where nothing is posted after this — finish and export the
 * trace. A context with no ledger (built by an older prepare-review.mjs, or `--no-telemetry`)
 * records nothing. Never throws: telemetry never fails a review.
 * @param {string} contextPath @param {any} result @param {any} judgments
 * @param {{ dryRun: boolean, failed: boolean, topology?: string, lenses?: any, impactImage?: Record<string, string>, routing?: any, stateStatus?: string, stateSource?: string, prior?: Record<string, number|string> }} how `lenses` is context.lenses, `routing`, `stateStatus` and `stateSource` the context's, `prior` priorCounts().attrs
 * @returns {Promise<string|null>} the run dir, when a ledger exists
 */
async function recordFinalizeTelemetry(contextPath, result, judgments, how) {
  try {
    const runDir = dirname(contextPath);
    if (!readLedger(runDir).some((r) => r.t === "run")) return null;
    const candidates = Array.isArray(judgments?.candidates) ? judgments.candidates : [];
    appendRecord(runDir, { t: "step", phase: "start", name: "finalize", ns: PROCESS_START_NS, attrs: stepStartAttrs({}) });
    appendRecord(runDir, { t: "step", phase: "end", ...(how.failed ? { status: "error", message: "finalize.mjs could not render the report" } : {}) });
    appendRecord(runDir, {
      t: "attr", target: "run",
      attrs: {
        verdict: result?.verdict,
        candidates: candidates.length,
        confirmed: candidates.filter((/** @type {any} */ c) => c?.verdict === "confirmed").length,
        contradicted: candidates.filter((/** @type {any} */ c) => c?.verdict === "contradicted").length,
        posted_inline: Array.isArray(result?.inline) ? result.inline.length : undefined,
        deferred: Array.isArray(result?.deferred) ? result.deferred.length : undefined,
        dry_run: how.dryRun,
        topology: how.topology,
        ...routingAttrs(how.routing, how.stateStatus, how.stateSource),
        "memory.suppressed": Array.isArray(result?.suppressed) ? result.suppressed.length : undefined,
        ...dispositionCounts(result),
        ...severityCounts(result),
        ...finderCounts(result),
        ...(how.prior || {}),
        ...(how.impactImage || {}),
      },
    });
    // Which LoreKit memories the review used and read, each with its id — the root span's memory
    // events (review-telemetry.mjs § THE MEMORY). `read_reported` keeps an absent read list absent.
    if (judgments?.memory && typeof judgments.memory === "object") {
      appendRecord(runDir, {
        t: "memory",
        items: memoryTelemetryItems(judgments.memory, result?.suppressed),
        read_reported: Array.isArray(judgments.memory.read),
      });
    }
    // Which review lenses loaded, how, and what each raised — the root span's lens attributes and
    // events (review-telemetry.mjs § THE LENSES). A context with no lens selection records none.
    const lensItems = lensTelemetryItems(how.lenses, candidates, judgments?.lenses);
    if (lensItems) appendRecord(runDir, { t: "lenses", items: lensItems });
    // A failed render is a failed STEP, not a finished run: every A/B arm that hit one fixed its
    // judgments and re-ran finalize, and finishing here exported a trace that ended on the failure
    // and then skipped the successful re-run as "already exported". The run finishes on the
    // finalize that succeeds (dry run), on `post` (real run), or on an explicit `finish`.
    if (how.failed) {
      console.log(`finalize: run telemetry recorded the failed finalize; the run is exported by the finalize that succeeds (or \`review-telemetry.mjs finish --status error\`) → ${runDir}`);
    } else if (how.dryRun) {
      const out = await finishRun(runDir, {});
      const said = "skipped" in out && out.skipped ? "already exported by an earlier finalize — this re-run is not in the trace"
        : out.exported ? "exported" : `written, not exported (${("reason" in out && out.reason) || "?"})`;
      console.log(`finalize: run telemetry ${said} → ${join(runDir, "telemetry-summary.json")}`);
    }
    return runDir;
  } catch (e) {
    // Telemetry never fails a review, but a run that silently stops recording reads as one with no
    // outcome: say it on stderr.
    process.stderr.write(`finalize: run telemetry not recorded — ${String(/** @type {Error} */ (e)?.message || e).slice(0, 200)}\n`);
    return null;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);

  if (opts["self-test"]) { await selfTest(); return; }
  if (opts["replay-fixtures"]) { await runReplayFixtures(); return; }

  // D4: --check-shape <judgments.json> — the post-synthesis shape pre-flight. Exit 0 (ok) or 1, with
  // {ok, violations} on stdout either way, so the caller can parse the violations to decide
  // which candidates to repair in the one repair round.
  if (opts["check-shape"]) {
    const inPath = /** @type {string} */(opts["check-shape"]);
    const judgments = JSON.parse(readFileSync(inPath, "utf8"));
    const result = checkShape(judgments);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }

  // D17: the pre-verification candidate merge. Reads a JSON file — a raw array, or {candidates:[...]} —
  // of finder-stage (pre-verification) candidate records concatenated across the finders (the
  // hybrid intent worker's included), and writes {kept, dropped} deduped by dedupeCandidates()
  // above. Standalone: this branch runs before the --context/--judgments/--out-dir requirement
  // below, because the reviewer calls it BEFORE judgments.json exists at all.
  if (opts["dedupe-candidates"]) {
    const inPath = /** @type {string} */(opts["dedupe-candidates"]);
    const raw = JSON.parse(readFileSync(inPath, "utf8"));
    const candidates = Array.isArray(raw) ? raw : raw?.candidates;
    if (!Array.isArray(candidates)) {
      console.error("finalize.mjs --dedupe-candidates: input must be a JSON array or {candidates:[...]}");
      process.exit(2);
    }
    const result = dedupeCandidates(candidates);
    const text = JSON.stringify(result, null, 2);
    if (typeof opts.out === "string") {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, text);
      console.log(`finalize: deduped ${candidates.length} candidate(s) -> ${result.kept.length} kept, `
        + `${result.dropped.length} dropped -> ${opts.out}`);
    } else {
      console.log(text);
    }
    return;
  }

  // finder_passes: 2 — the union of the passes before verification (dispatch-topology.md § Two finder
  // passes). `--first-pass a.json,b.json --second-pass c.json,d.json [--out <file>] [--run-dir <dir>]`
  // writes {kept, dropped, stats}; with --run-dir it also records the stats on the run's trace, the
  // record finderUnionRan() reads back as proof the union ran.
  if (opts.firstPass !== undefined || opts.secondPass !== undefined) {
    let passes;
    try {
      passes = [readPassFiles(String(opts.firstPass ?? "")), readPassFiles(String(opts.secondPass ?? ""))];
    } catch (e) {
      console.error(`finalize.mjs --first-pass/--second-pass: ${/** @type {Error} */ (e).message} — pass only the files that exist and parse`);
      process.exit(2);
    }
    const result = unionFinderPasses(passes);
    const s = result.stats;
    if (typeof opts.runDir === "string") {
      appendRecord(opts.runDir, { t: "attr", target: "run", attrs: {
        finder_passes: s.passes, finder_pass1_candidates: s.raised[0], finder_pass2_candidates: s.raised[1],
        finder_union_kept: s.kept, finder_union_in_every_pass: s.inEveryPass, finder_union_pass2_only: s.onlyIn[1],
        finder_union_to_verify: s.toVerify,
      } });
    }
    const summary = `finalize: union of ${s.passes} finder passes — raised ${s.raised.join(" + ")} -> ${s.kept} kept`
      + ` (${s.inEveryPass} in both, ${s.onlyIn[0]} pass 1 only, ${s.onlyIn[1]} pass 2 only), ${s.toVerify} to verify`;
    if (typeof opts.out === "string") {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, JSON.stringify(result, null, 2));
      console.log(`${summary} -> ${opts.out}`);
    } else {
      console.log(JSON.stringify(result, null, 2));
      console.error(summary);
    }
    return;
  }

  if (!opts.context || !opts.judgments || !opts["out-dir"]) {
    usage();
    process.exit(2);
  }

  const contextRaw = JSON.parse(readFileSync(/** @type {string} */(opts.context), "utf8"));
  const context = withRenderAt(hydrateImpact(hydrateFilePatches(contextRaw)));
  // `--no-dispatch`: the reviewer held no sub-agent dispatch tool, so a `hybrid` budget ran
  // in-context (rules/dispatch-topology.md § No-dispatch fallback). finalizeReview() renders the
  // prescribed RUN_ANOMALY part from the budget itself.
  if (opts["no-dispatch"]) context.dispatchUnavailable = true;
  // The hybrid intent worker delivered when the run ledger folded it in (review-telemetry.mjs
  // `worker intent import`) — the one record of it a later script can read.
  try {
    const ledger = readLedger(dirname(/** @type {string} */ (opts.context)));
    if (ledger.some((r) => r.t === "worker" && r.unit === "intent" && r.phase === "end")) context.intentIsolated = true;
    // Every worker whose --done file parsed, the finder_passes: 2 units included (finalizeReview names a missing one).
    context.workersDelivered = deliveredWorkers(ledger);
    // The union's own run record (finalizeReview names a delivered pass 2 that was never unioned).
    context.finderUnionRan = finderUnionRan(ledger);
    // Planned review steps with no record: Gate 6 and RUN_ANOMALY name them as an incomplete review.
    // An empty ledger (readLedger's answer for a missing file) proves nothing either way, and a
    // zero-delta re-review skips Step 2 by design (fetch-and-triage.md § Zero-delta short-circuit).
    if (ledger.length > 0 && !step2Skipped(context)) {
      context.incompleteSteps = incompleteSteps(ledger, context?.telemetry?.markers?.steps,
        lensesSkippable(context, Boolean(opts["no-holistic"])) ? ["lenses"] : []);
    }
  } catch { /* no ledger: nothing to read */ }
  const judgments = JSON.parse(readFileSync(/** @type {string} */(opts.judgments), "utf8"));
  const outDir = /** @type {string} */(opts["out-dir"]);

  // D8/D9 (plan feat/pr-reviewer-shrink-fanout-ab, AC-17): a historical context (`--review-sha`
  // set upstream in prepare-review.mjs, carried here as context.historical) must never reach a
  // GitHub write. Refused BEFORE any rendering or write-plan work, and before out-dir is even
  // created, so a caller that got the flags wrong gets nothing on disk to mistake for a result.
  const isDryRun = Boolean(opts["dry-run"]);
  if (context?.historical && !isDryRun) {
    console.error(
      "finalize: refusing — context is historical (review_sha "
      + `${context.historical.review_sha || "unknown"}) but --dry-run was not passed. `
      + "A historical review must never reach a GitHub write. Pass --dry-run.",
    );
    process.exit(1);
  }
  // A/B round 3 (sync-tray#72): every arm's --isolated write-plan targeted the PR's LIVE sticky
  // report (prepare-review.mjs keeps priorRun.stickyCommentId so a dry-run rehearses the exact
  // write). --dry-run made that harmless; an --isolated run without it would have overwritten
  // the real report with a comparability run's output. --isolated is a comparability mode, so
  // it now requires --dry-run here, and the plan carries an `isolated` marker that
  // execute-write-plan.mjs refuses on its own (rules/pipeline.md § --isolated).
  if (context?.isolated && !isDryRun) {
    console.error(
      "finalize: refusing — context is --isolated (a comparability run whose write-plan targets "
      + "the PR's live sticky report) but --dry-run was not passed. Pass --dry-run.",
    );
    process.exit(1);
  }

  mkdirSync(outDir, { recursive: true });

  // The base commit's review config (context.reviewConfig, prepare-review.mjs) picks the profile
  // and bars; without one this is the `balanced` default, as before.
  const result = finalizeReview({
    context, judgments,
    ...reviewConfigOptions(context),
    skipGates: Boolean(opts["skip-gates"]),
  });

  writeFileSync(join(outDir, "finalize-result.json"), JSON.stringify(result, null, 2));

  // D16: --writer findings-bus is branch-reviewer's entire output path. There is no PR, no
  // sticky, no review, no thread, so report-body.md / inline/*.md / pointer-body.md /
  // write-plan.json are GitHub-shaped artifacts nothing downstream reads — the findings-bus
  // records are plain fields (findings-bus.md's worked example), never rendered markdown, so
  // render-report.mjs / render-comment.mjs / render-pointer.mjs / buildWritePlan have nothing to
  // contribute here. Writing findings.jsonl INSTEAD OF the write plan (never in addition to it)
  // is what keeps this a local-only writer: it is the one branch of this file that appends to
  // disk and calls no renderer and builds no GitHub payload.
  if (opts.writer === "findings-bus") {
    // `--bus-path` overrides the default `<dirname(--out-dir)>/findings.jsonl` — branch-reviewer's
    // own `--out <path>` grammar (skills/quality/review-loop/rules/findings-bus.md) lets a caller
    // name an arbitrary file, and finalize.mjs cannot infer that filename from `--out-dir` alone.
    const busPath = typeof opts["bus-path"] === "string"
      ? /** @type {string} */(opts["bus-path"])
      : join(dirname(outDir), "findings.jsonl");
    mkdirSync(dirname(busPath), { recursive: true });
    for (const rec of result.findingsBusRecords) {
      appendFileSync(busPath, `${JSON.stringify(rec)}\n`);
    }
    console.log(`finalize: wrote ${result.findingsBusRecords.length} record(s) to ${busPath} (findings-bus writer, no GitHub write plan built)`);
    console.log(`finalize: verdict=${result.verdict} inline=${result.inline.length} deferred=${result.deferred.length} suppressed=${result.suppressed.length} anchorless=${result.anchorless.length}`);
    if (context.incompleteSteps?.length) console.log(`finalize: ${incompletePhrase(context.incompleteSteps)} — ${INCOMPLETE_VERDICT_NOTE}`);
    return;
  }

  // Fix-with-Agent0 buttons: built here on every GitHub-writer run, on by default
  // (agent0-fix-links.md § Opt-in). A link the caller already supplied is kept.
  const fixSettings = resolveFixLinks({
    noFixLinks: Boolean(opts["no-fix-links"]), fixLinks: Boolean(opts["fix-links"]), config: context?.agent0 ?? null,
  });
  try {
    const fx = applyFixLinks({
      settings: fixSettings, prUrl: context?.target?.url ?? null, login: context?.reviewerLogin ?? null,
      inline: result.inline, threads: context?.threads ?? [],
      existingFixAll: result.payload?.FIX_ALL_URL ?? null,
    });
    if (result.payload) {
      if (fx.fixAllUrl) result.payload.FIX_ALL_URL = fx.fixAllUrl;
      if (fx.reviewUrl && !result.payload.REVIEW_URL) result.payload.REVIEW_URL = fx.reviewUrl;
      if (fx.loopUrl && !result.payload.LOOP_URL) result.payload.LOOP_URL = fx.loopUrl;
    }
    console.log(`finalize: fix links ${fixSettings.on ? `on (${fixSettings.reason}, ${fixSettings.env})` : `off (${fixSettings.reason})`}`
      + ` — fix-all ${fx.fixAllUrl ? "built" : "omitted"}, re-review ${fx.reviewUrl ? "built" : "omitted"}`
      + `, loop ${fx.loopUrl ? "built" : "omitted"}, fix-this ${fx.fixThis}${fx.skipped && fixSettings.on ? ` · ${fx.skipped}` : ""}`);
  } catch (e) {
    // A malformed agent0_org throws in buildLink: report it, never render a link to the wrong org.
    console.error(`finalize: fix links not built — ${/** @type {Error} */ (e).message}`);
  }

  // Render the sticky report body with the SAME renderer --replay-fixtures spawns — this is where
  // "finalize.mjs renders with zero manual edits" becomes literally true for a live run: the seven
  // field-bridging gaps a prior dry-run needed hand patches for (context.mode, headSha, deltaLines,
  // a 7-char sha, render.at, non-empty SKIPPED_FILES, a capped GATE_DESCRIPTION_DETAILS) are now
  // all closed at their source, so this call either renders clean or fails with the renderer's own
  // diagnostic — never with a silently wrong artifact.
  let renderFailed = false;
  const rendered = renderVia(outDir, RENDER_REPORT_SCRIPT, result.payload, "report-body");
  if (rendered.ok) {
    writeFileSync(join(outDir, "report-body.md"), rendered.stdout);
    console.log(`finalize: rendered report-body.md (${rendered.stdout.length} bytes)`);
  } else {
    renderFailed = true;
    console.error(`finalize: render-report.mjs failed — ${rendered.stderr.trim()}`);
  }

  const sha = result.payload?.RUN?.sha || "unknown";
  // Collected alongside the per-finding render below, so the write-plan's review_create.comments
  // carry the SAME rendered bytes inline/*.md holds on disk — never a second, independently
  // re-derived copy (the failure class execute-write-plan.mjs's own payloadIsSafe exists to catch
  // one layer downstream, at the point of posting: mthines/agent-skills#165).
  /** @type {Array<{path: string, line: number|null, body: string}>} */
  const renderedInlineComments = [];
  if (result.inline.length > 0) {
    mkdirSync(join(outDir, "inline"), { recursive: true });
    result.inline.forEach((/** @type {any} */ finding, /** @type {number} */ i) => {
      const commentPayload = toInlineCommentPayload(finding, { sha });
      const r = renderVia(outDir, RENDER_COMMENT_SCRIPT, commentPayload, `inline-${i}`);
      if (r.ok) {
        writeFileSync(join(outDir, "inline", `${i}.md`), r.stdout);
        renderedInlineComments.push({ path: finding.path, line: finding.line ?? null, body: r.stdout });
      } else {
        renderFailed = true;
        console.error(`finalize: render-comment.mjs failed for inline[${i}] — ${r.stderr.trim()}`);
      }
    });
  }

  const postedInlineCheck = checkPostedInlineMatchesClaims({
    renderedInlineComments, findingsCount: result.payload?.FINDINGS?.length ?? 0,
  });
  if (!postedInlineCheck.ok) {
    console.error(`finalize: ${postedInlineCheck.detail} — write-plan.json was NOT written.`);
    process.exit(1);
  }

  // ab/B/20230/1/meta.json (defect 8): finalize.mjs never emitted write-plan.json, so a live run
  // had to hand-assemble it to invoke execute-write-plan.mjs at all — rules/pipeline.md's Artifact
  // flow documents this file as finalize.mjs's own output, not a downstream caller's. The review
  // body itself is the marker-only "pointer" FORM (render-pointer.mjs) — GitHub accepts an
  // empty/marker-only COMMENT review with inline comments attached, and the report's content lives
  // only in the sticky.
  const pointerBodyPath = join(outDir, "pointer-body.md");
  const pointerRendered = renderVia(outDir, RENDER_POINTER_SCRIPT, { FORM: "pointer", HEAD_SHA: sha }, "pointer-body");
  if (pointerRendered.ok) {
    writeFileSync(pointerBodyPath, pointerRendered.stdout);
  } else {
    renderFailed = true;
    console.error(`finalize: render-pointer.mjs failed — ${pointerRendered.stderr.trim()}`);
  }

  const writePlan = buildWritePlan({
    repo: context?.target?.repo,
    prNumber: context?.target?.number,
    // The FULL sha, never truncated — review_create.commit_id is what `gh api pulls/{n}/reviews`
    // posts as the review's commit_id, a real GitHub field with no 7-char convention of its own
    // (RUN.sha's 7-char truncation is a render-report.mjs display rule, not a GitHub API one).
    commitSha: context?.headSha || context?.head_sha || judgments?.head_sha,
    threads: judgments?.threads,
    stickyCommentId: context?.priorRun?.stickyCommentId ?? null,
    reportBodyPath: join(outDir, "report-body.md"),
    pointerBodyPath,
    inlineComments: renderedInlineComments,
    dryRun: isDryRun,
    historical: context?.historical || null,
    isolated: Boolean(context?.isolated),
  });
  // --no-telemetry: a preview render (posting.md § The impact image) must not record the finalize
  // step or finish the run — the real finalize after it does both.
  // The re-review counts (priorCounts). Each problem is said here, where it is known; the
  // --no-telemetry preview stays quiet, because the real finalize that follows says it.
  const prior = priorCounts(context, judgments, result);
  if (!opts["no-telemetry"]) for (const w of prior.warnings) console.error(`finalize: warning — ${w}`);
  const telemetryRunDir = opts["no-telemetry"] ? null : await recordFinalizeTelemetry(/** @type {string} */ (opts.context), result, judgments, { dryRun: isDryRun, failed: renderFailed, topology: effectiveTopology(context), lenses: context?.lenses, routing: context?.routing, stateStatus: context?.stateStatus, stateSource: context?.stateSource, impactImage: impactImageOutcome(context), prior: prior.attrs });
  // execute-write-plan.mjs records the `post` step and exports the trace; this is how it finds
  // the ledger. Absent when no ledger exists.
  if (telemetryRunDir && !isDryRun) writePlan.telemetry_run_dir = telemetryRunDir;
  writeFileSync(join(outDir, "write-plan.json"), JSON.stringify(writePlan, null, 2));
  console.log(`finalize: wrote write-plan.json (${writePlan.thread_reply.length} replies, `
    + `${writePlan.thread_resolve.length} resolves, ${writePlan.review_create.comments.length} inline comments)`);

  console.log(`finalize: verdict=${result.verdict} inline=${result.inline.length} deferred=${result.deferred.length} suppressed=${result.suppressed.length} anchorless=${result.anchorless.length}`);
  if (context.incompleteSteps?.length) console.log(`finalize: ${incompletePhrase(context.incompleteSteps)} — ${INCOMPLETE_VERDICT_NOTE}`);
  // What Step 4c passes as `cited` on the state write (posting.md § 4c) — never rebuilt by hand.
  console.log(isDryRun
    ? `finalize: --dry-run — no state write, so no LoreKit memory is cited (citedRefs: ${result.citedRefs.length})`
    : `finalize: Step 4c cites ${result.citedRefs.length} LoreKit memor${result.citedRefs.length === 1 ? "y" : "ies"} — cited = $(jq -c '.citedRefs' ${JSON.stringify(join(outDir, "finalize-result.json"))})`);

  if (renderFailed) process.exit(1);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  main();
}
