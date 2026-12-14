#!/usr/bin/env node
// @ts-check
/**
 * finalize.mjs — CLI + orchestration for the deterministic half of the
 * pr-reviewer pipeline's post-judgment steps (R6, D5, D18).
 *
 * Pipeline: dedupe -> agreement-promotion -> per-candidate threshold dispose
 * (clear/defer/drop) ->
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
 * `runReplayFixtures()`'s own `KNOWN_FIXTURE_DEFECTS` comment. AC-13 (the dash0hq/dash0#20230 shadow-report comparison) is a
 * separate deliverable — see the plan's Progress Log.
 */

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, rmSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

import { dedupe, markAgreementPromoted, semanticDedupe } from "./finalize/dedupe.mjs";
import { resolveThreshold, reviewConfigOptions, dispose, deferFloor, recomputeFinal, CLAIM_PREFIXES } from "./finalize/thresholds.mjs";
import { validateLine } from "./finalize/line-validity.mjs";
import { place } from "./finalize/placement.mjs";
import { computeGates, gate6 } from "./finalize/gates.mjs";
import {
  buildReportPayload, buildQualitySummary,
  toFindingBullet, toAdvisoryFinding, toOpenThreadBullet, toInlineCommentPayload,
  buildOptimalityCard,
} from "./finalize/payload.mjs";
import { renderComment } from "./render-comment.mjs";
import { TITLE_MAX, PROSE_MAX, UNVERIFIED_MAX, EVIDENCE_REFS_MAX, SHA7, sentenceCount, worklistCounts } from "./comment-spine.mjs";
import { toFindingsBusRecords } from "./finalize/findings-bus.mjs";
import { buildWritePlan } from "./finalize/write-plan.mjs";
import { buildCoverage, buildImpact } from "./finalize/reach.mjs";
import { scratchRoot } from "./prepare-review.mjs";
import { MARKER_RE, buildFingerprint, extractFingerprint } from "./fingerprint.mjs";
import { runAttributes, exportRun } from "./review-telemetry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FINALIZE_SELF_TESTS = [
  "finalize/dedupe.mjs", "finalize/thresholds.mjs",
  "finalize/placement.mjs", "finalize/line-validity.mjs", "finalize/gates.mjs",
  "finalize/payload.mjs", "finalize/findings-bus.mjs", "finalize/write-plan.mjs",
  "finalize/reach.mjs",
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
 * RUN_ANOMALY — one line naming something that changed what this run actually reviewed. Pure: the
 * caller resolves the inputs from the context; this only formats them, and never begins with a glyph
 * (the renderer prepends its own ⚠️).
 * @param {{ capApplied: boolean, depthCapability?: string, contextAnomalies?: any[], noDispatch?: boolean }} args
 * @returns {string|undefined}
 */
export function buildAutoRunAnomaly({ capApplied, depthCapability, contextAnomalies, noDispatch }) {
  const parts = [];
  // A `hybrid` budget whose intent worker never arrived and whose reviewer could not dispatch one ran
  // the intent finder in-context with the other finders.
  if (noDispatch === true) {
    parts.push("no sub-agent dispatch available — the intent finder ran in-context with the other finders, instead of as its own sub-agent");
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

  /** @type {any[]} */
  const anchorless = [];
  /** @type {any[]} */
  const lineValidated = [];
  for (const f of cleared) {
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
  // below-bar-dropped, contradicted, or merged. This is the fix for the observed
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
  const identityHolds = cleared.length - anchorless.length - overCapDeferred.length === inline.length;

  // A SIXTH field-bridging gap, found only by running this against a real prepare-review.mjs
  // context (not a hand-crafted fixture): prepare-review.mjs's context carries the head sha as
  // `headSha` (camelCase — see prepare-review.mjs's own context object and its CLI summary line),
  // never `head_sha`. `context.head_sha` stays as a fallback for the AC-11 replay fixtures
  // (scripts/eval/fixtures/finalize/*.context.json), which are hand-crafted in snake_case and
  // AC-12 forbids editing.
  const runSha = sha7(sha || context?.headSha || context?.head_sha || judgments?.head_sha || "unknown");

  // A capability-capped run, a hybrid run that could not dispatch its intent worker, and
  // prepare-review.mjs's own `anomalies[]` each name themselves; a caller-supplied
  // context.render.RUN_ANOMALY is merged with this, never replaced by it.
  const capApplied = context?.routing?.capApplied === true;
  const autoRunAnomaly = buildAutoRunAnomaly({
    capApplied,
    depthCapability: context?.workspace?.depthCapability || context?.depthCapability,
    contextAnomalies: context?.anomalies,
    noDispatch: context?.dispatchUnavailable === true && context?.budget?.topology === "hybrid",
  });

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
    intentReview: judgments?.intent_review ? {
      ...judgments.intent_review,
      has_findings: [...inlineClaims, ...overCapDeferred].some((f) => f.finder === "intent"
        || f._also_flagged_by?.includes("intent") || f._semantic_merged?.some((/** @type {any} */ m) => m.finder === "intent")),
    } : undefined,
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
    anchorless,
    inline,
    deferred: overCapDeferred,
    shapeCoerced,
    identityHolds,
    quality,
    payload,
    round,
    findingsBusRecords,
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
    if (a === "--self-test" || a === "--replay-fixtures" || a === "--dry-run" || a === "--no-telemetry" || a === "--skip-gates" || a === "--no-dispatch") opts[a.slice(2)] = true;
    else if (a.startsWith("--")) { opts[a.slice(2)] = argv[i + 1]; i++; }
  }
  return opts;
}
function usage() {
  console.error("usage: finalize.mjs --context <ctx.json> --judgments <j.json> --out-dir <dir> [--writer github|findings-bus] [--bus-path <file>] [--lessons <file>] [--dry-run] [--no-telemetry] [--no-dispatch] [--skip-gates] [--self-test] [--replay-fixtures]\n"
    + "   or: finalize.mjs --dedupe-candidates <candidates.json> [--out <file>]\n"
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
    // specified. Exiting non-zero here is that honesty, not a bug: this AC is
    // `unsatisfiable` on this same evidence rather than `pass`.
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
      judgments: { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "s" },
    });
    check("headSha (real prepare-review.mjs field name) is read when present", camel.payload.RUN.sha === "deadbee");
    const snake = finalizeReview({
      context: baseContext, // baseContext above carries only head_sha, no headSha
      judgments: { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "s" },
    });
    check("head_sha (AC-11 fixtures' hand-crafted field) still works as the fallback", snake.payload.RUN.sha === "a1b2c3d");
  }
  {
    // Same class of gap, found the same way: context.deltaLines (prepare-review.mjs's real
    // camelCase field) vs context.delta_lines (the AC-11 fixtures' hand-crafted field).
    const camel = finalizeReview({
      context: { ...baseContext, deltaLines: 8810, delta_lines: undefined },
      judgments: { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "s" },
    });
    check("deltaLines (real prepare-review.mjs field name) is read when present", camel.payload.RUN.delta_lines === 8810);
    const snake = finalizeReview({
      context: { ...baseContext, delta_lines: 8 }, // baseContext carries no deltaLines
      judgments: { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "s" },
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
    const judgments = { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "clean pass, no findings" };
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
    // --no-dispatch on a hybrid budget names the intent finder that ran in-context.
    const noDispatch = buildAutoRunAnomaly({ capApplied: false, contextAnomalies: [], noDispatch: true });
    check("the no-dispatch line names the intent finder it could not isolate",
      typeof noDispatch === "string" && noDispatch.startsWith("no sub-agent dispatch available")
        && noDispatch.includes("the intent finder ran in-context"));
    {
      const j0 = { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
        threads: [], summary: "" };
      const hctx = { mode: "full", headSha: "abc1234def", routing: { tier: "deep" }, workspace: { depthCapability: "checkout" },
        budget: { topology: "hybrid" }, dispatchUnavailable: true, anomalies: [] };
      const lost = String(finalizeReview({ context: hctx, judgments: j0 }).payload.RUN_ANOMALY || "");
      const inContext = String(finalizeReview({ context: { ...hctx, budget: { topology: "in-context" } }, judgments: j0 }).payload.RUN_ANOMALY || "");
      check("--no-dispatch names the in-context intent finder only on a hybrid budget",
        lost.includes("the intent finder ran in-context") && !inContext.includes("the intent finder ran in-context"), `${lost} | ${inContext}`);
    }
    // The `Progress` row: history comes from context.priorRun.rounds, and finalize reports this
    // run's own point as `round`, the value Step 4c stores in runs[].
    {
      const j0 = { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
        threads: [], summary: "" };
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
      const j0 = { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
        threads: [], summary: "",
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
      budget: { topology: "hybrid" }, dispatchUnavailable: true,
      anomalies: ["reviewer identity unknown (/user 401) — relation defaulted to cross"],
      render: { RUN_ANOMALY: "caller note" },
    };
    const j = { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "" };
    let anomaly = "";
    try { anomaly = String(finalizeReview({ context: ctx, judgments: j }).payload.RUN_ANOMALY || ""); } catch (e) { anomaly = `threw: ${/** @type {Error} */ (e).message}`; }
    check("finalizeReview merges caller note, the no-dispatch line, and prepare-time anomalies",
      anomaly.startsWith("caller note") && anomaly.includes("the intent finder ran in-context")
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
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "s",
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
    const judgments = { candidates: [mkCandidate({ final: 65, prefix: "issue", verdict: "ambiguous" })], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "" };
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
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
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
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "Keyboard model is sound and well tested.",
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
      rendered.ok && /^### ✅ No issues found · 1 note$/m.test(rendered.stdout));
    check("the rendered report lists it under the posted-notes accordion, not the too-minor one",
      rendered.ok && /<summary>Notes \(1\) — posted inline<\/summary>/.test(rendered.stdout)
        && !/too minor to comment on/.test(rendered.stdout));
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
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
    };
    const r = finalizeReview({ context: wideContext, judgments, profile: "balanced" });
    check("the balanced per-file cap (5) defers overflow within one file", r.inline.length === 5 && r.deferred.length === 5, `inline=${r.inline.length} deferred=${r.deferred.length}`);
  }

  // review-config.md § Run-level knobs: the base commit's review config (context.reviewConfig)
  // selects the bar. One medium finding at 72 sits between assertive's 70 and balanced's 80.
  {
    const judgments = {
      candidates: [mkCandidate({ final: 72, verdict: "ambiguous" })],
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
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
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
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
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("a candidate whose path is not in the PR changeset is anchorless and dropped", r.anchorless.length === 1 && r.anchorless[0]._line_validity_reason === "file not in PR changeset");
  }

  // AC-10 case: Gate 3 ✅/⚠️/❌.
  {
    const openBlockingContext = { ...baseContext, threads: [{ thread_id: "t1", root_body: "issue: this breaks auth (blocking)", author: "bot", replies: [] }] };
    const judgments = {
      candidates: [],
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
    };
    const r = finalizeReview({ context: openBlockingContext, judgments });
    check("Gate 3 reaches FAIL through the full orchestration on an open unanswered blocking thread", r.gates.g3.status === "FAIL" && r.verdict === "FAIL");
  }

  // AC-10 case: Gate 2 red CI -> PASS (CI has no input to the orchestration at all).
  {
    const judgments = {
      candidates: [],
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("with everything else clean, the verdict is PASS regardless of CI (finalizeReview takes no ci parameter)", r.verdict === "PASS");
  }

  // AC-10 case: --skip-gates ⏭️.
  {
    const judgments = { candidates: [mkCandidate({ final: 95 })], gates: {}, threads: [], summary: "" };
    const r = finalizeReview({ context: baseContext, judgments, skipGates: true });
    check("--skip-gates renders every gate SKIPPED and the finding still posts inline (Gate 6 is inline review, never skipped by this flag's own semantics upstream — but the GATE table itself is skipped)", r.gates.verdict === "SKIPPED" && r.inline.length === 1);
  }

  // The identity invariant: cleared - anchorless - deferred(over cap) == inline.
  {
    const judgments = { candidates: [mkCandidate({ final: 95 })], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "" };
    const r = finalizeReview({ context: baseContext, judgments });
    check("finalize never violates cleared - anchorless - deferred == posted", r.identityHolds === true);
  }

  // Item 4 (A/B round 2) — the reproduction fixture: a final=67.5, severity=low issue: candidate.
  // balanced profile: threshold("low")=90, deferFloor(90)=max(90-15,50)=75; 67.5 < 75 -> "drop"
  // (confidenceDropped), exactly the real defect's shape. Before this delta it vanished — no
  // report line, no count, nowhere. After: it is named in QUALITY_DROPPED, and the
  // disposition-completeness check accounts for it without throwing.
  {
    const judgments = {
      candidates: [mkCandidate({ final: 67.5, severity: "low", prefix: "issue" })],
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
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

    const judgments = { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "clean pass, no findings" };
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
    const judgments = { candidates: [], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "no code changes since the last review" };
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
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "",
    };
    const r = finalizeReview({ context: baseContext, judgments });
    check("a contradicted-verdict candidate never posts inline despite a high score",
      r.inline.length === 0 && r.contradicted.length === 1);
  }

  // AC-19: findings-bus writer record shape.
  {
    const judgments = { candidates: [mkCandidate({ final: 95 })], gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } }, threads: [], summary: "" };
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
      gates: { gate4: { precandidate_dispositions: [], ai_stub_findings: [] } },
      threads: [], summary: "s",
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
                gate4: { precandidate_dispositions: [], ai_stub_findings: [] },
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

    // The run's root span: a real run hands its facts to execute-write-plan.mjs on the write plan;
    // a dry run exports here and leaves the plan without them.
    {
      const tDir = join(e2eDir, "telemetry");
      rmSync(tDir, { recursive: true, force: true });
      mkdirSync(tDir, { recursive: true });
      writeFileSync(join(tDir, "context.json"), JSON.stringify({ ...e2eContext, priorRun: { ...e2eContext.priorRun, stickyCommentId: null } }, null, 2));
      const off = { ...process.env, PR_REVIEWER_TELEMETRY: "off" };
      const real = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", join(tDir, "context.json"),
        "--judgments", judgmentsPath, "--out-dir", join(tDir, "real")], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: off });
      const plan = existsSync(join(tDir, "real", "write-plan.json")) ? JSON.parse(readFileSync(join(tDir, "real", "write-plan.json"), "utf8")) : null;
      const attrs = plan?.telemetry?.attributes || {};
      check("a real run's write plan carries the root span's facts: verdict, agent name, and severity counts",
        real.status === 0 && attrs["gen_ai.agent.name"] === "pr-reviewer" && typeof attrs["pr_review.verdict"] === "string"
          && Number.isInteger(attrs["pr_review.findings.high"]) && plan?.telemetry?.runDir === tDir, (real.stderr || "").slice(0, 300));
      const dry = spawnSync(process.execPath, [join(HERE, "finalize.mjs"), "--context", join(tDir, "context.json"),
        "--judgments", judgmentsPath, "--out-dir", join(tDir, "dry"), "--dry-run"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: off });
      const dryPlan = existsSync(join(tDir, "dry", "write-plan.json")) ? JSON.parse(readFileSync(join(tDir, "dry", "write-plan.json"), "utf8")) : null;
      check("a dry run exports from finalize and leaves no telemetry on the write plan",
        dry.status === 0 && dryPlan && !("telemetry" in dryPlan) && /run telemetry not exported \(export off/.test(dry.stdout || ""), (dry.stdout || "").slice(-300));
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

  // --lessons: a suppress lesson must drop only the verified finding its key covers, never a neighbour directory's.
  {
    mkdirSync(scratchRoot(), { recursive: true });
    const lessonsPath = join(scratchRoot(), "self-test-lessons.json");
    writeFileSync(lessonsPath, JSON.stringify({ arm: "file", loaded: 1, bytes: 90, ids: ["reviewer::correctness:error-path@scripts/build/**"],
      records: [{ key: "reviewer::correctness:error-path@scripts/build/**", direction: "suppress", lesson: "x" }] }));
    const cand = (/** @type {string} */ path, /** @type {string} */ cls) => ({ finder: "correctness", defect_class: cls, path, line: 4, verdict: "confirmed" });
    const j = { candidates: [cand("scripts/build/m.mjs", "error-path"), cand("scripts/build/m.mjs", "logic"), cand("services/api/h.mjs", "error-path")] };
    const attrs = await applyLessons(lessonsPath, j);
    check("--lessons drops only the verified finding a suppress lesson's finder:class and directory cover",
      j.candidates.length === 2 && !j.candidates.some((c) => c.path.startsWith("scripts/build/") && c.defect_class === "error-path")
      && attrs["memory.applied_count"] === 1 && attrs["memory.arm"] === "file");
    rmSync(lessonsPath, { force: true });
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

  if (!opts.context || !opts.judgments || !opts["out-dir"]) {
    usage();
    process.exit(2);
  }

  const contextRaw = JSON.parse(readFileSync(/** @type {string} */(opts.context), "utf8"));
  const context = withRenderAt(hydrateImpact(hydrateFilePatches(contextRaw)));
  // `--no-dispatch`: the reviewer held no sub-agent dispatch tool, so a `hybrid` budget ran
  // in-context. finalizeReview() names that in RUN_ANOMALY.
  if (opts["no-dispatch"]) context.dispatchUnavailable = true;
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

  mkdirSync(outDir, { recursive: true });

  // `--lessons <file>` (lessons.mjs search --out): a suppress lesson drops a verified, non-blocking finding whose
  // finder:class and directory match its key, here at dispose and never before verification (memory-buckets.md § Fast lane).
  const memoryAttrs = typeof opts.lessons === "string" ? await applyLessons(opts.lessons, judgments) : {};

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
    console.log(`finalize: verdict=${result.verdict} inline=${result.inline.length} deferred=${result.deferred.length} anchorless=${result.anchorless.length}`);
    if (!opts["no-telemetry"]) await exportAndSay({ runDir: dirname(/** @type {string} */ (opts.context)), startedAt: context?.generatedAt, attributes: { ...runAttributes({ context, result }), ...memoryAttrs } });
    return;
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

  // The review body is marker-only: GitHub accepts a COMMENT review that only carries inline
  // comments, and the report's content lives in the sticky. execute-write-plan.mjs refuses any
  // review body that does not open with this marker.
  const pointerBodyPath = join(outDir, "pointer-body.md");
  writeFileSync(pointerBodyPath, POINTER_BODY);

  const writePlan = buildWritePlan({
    repo: context?.target?.repo,
    prNumber: context?.target?.number,
    // The FULL sha: review_create.commit_id is a GitHub API field with no 7-char convention.
    commitSha: context?.headSha || context?.head_sha || judgments?.head_sha,
    threads: judgments?.threads,
    stickyCommentId: context?.priorRun?.stickyCommentId ?? null,
    reportBodyPath: join(outDir, "report-body.md"),
    pointerBodyPath,
    inlineComments: renderedInlineComments,
    dryRun: isDryRun,
    historical: context?.historical || null,
  });
  // The run's root span (review-telemetry.mjs). A dry run exports here, because nothing posts after
  // it; a real run hands the span facts to execute-write-plan.mjs, which exports them with the
  // posted count. --no-telemetry (the impact-image preview render) records nothing.
  if (!opts["no-telemetry"]) {
    const telemetry = { runDir: dirname(/** @type {string} */ (opts.context)), startedAt: context?.generatedAt, attributes: { ...runAttributes({ context, result }), ...memoryAttrs } };
    if (isDryRun) await exportAndSay(telemetry);
    else writePlan.telemetry = telemetry;
  }
  writeFileSync(join(outDir, "write-plan.json"), JSON.stringify(writePlan, null, 2));
  console.log(`finalize: wrote write-plan.json (${writePlan.thread_reply.length} replies, `
    + `${writePlan.thread_resolve.length} resolves, ${writePlan.review_create.comments.length} inline comments)`);

  console.log(`finalize: verdict=${result.verdict} inline=${result.inline.length} deferred=${result.deferred.length} anchorless=${result.anchorless.length}`);

  if (renderFailed) process.exit(1);
}

/** The marker-only review body every write plan carries. */
export const POINTER_BODY = "<!-- PR_REVIEWER_POINTER -->";

/**
 * Apply the fast lane's suppress lessons to `judgments.candidates` in place and return the run's `memory.*`
 * attributes. Best-effort: an unreadable file or a missing lessons.mjs drops nothing and returns `{}`.
 * @param {string} file @param {any} judgments @returns {Promise<Record<string, any>>} */
export async function applyLessons(file, judgments) {
  try {
    const L = await import("../../shared/scripts/lessons.mjs");
    const lessons = JSON.parse(readFileSync(file, "utf8"));
    /** @type {string[]} */
    const drops = [];
    judgments.candidates = (judgments.candidates ?? []).filter((/** @type {any} */ c) => {
      if (c.verdict === "contradicted" || c.blocking || c.finder === "standards") return true;
      const hit = (lessons.records ?? []).find((/** @type {any} */ l) => l.direction === "suppress"
        && l.key.split("@")[0] === `reviewer::${c.finder}:${c.defect_class}` && L.globMatches(l.key.split("@")[1], c.path));
      if (hit) drops.push(`[lesson] DROP ${hit.key} ${c.path}:${c.line ?? "-"}`);
      return !hit;
    });
    for (const d of drops) console.log(`finalize: ${d}`);
    const applied = L.appliedKeys(lessons.records ?? [], [...drops, ...judgments.candidates.map((/** @type {any} */ c) => JSON.stringify(c))]);
    return { "memory.arm": lessons.arm, "memory.loaded": lessons.loaded ?? 0, "memory.ids": (lessons.ids ?? []).join(",") || null,
      "memory.bytes": lessons.bytes ?? 0, "memory.applied": applied.join(",") || null, "memory.applied_count": applied.length };
  } catch (e) {
    console.error(`finalize: --lessons ignored (${e instanceof Error ? e.message : e})`);
    return {};
  }
}

/** Export the root span and say what happened on stdout. Never throws.
 * @param {{ runDir: string, startedAt?: string, attributes: Record<string, any> }} t */
async function exportAndSay(t) {
  const out = await exportRun(t);
  console.log(`finalize: run telemetry ${out.exported ? "exported" : `not exported (${out.reason})`}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  main();
}
