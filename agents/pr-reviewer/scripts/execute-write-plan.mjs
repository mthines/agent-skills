#!/usr/bin/env node
// @ts-check
/**
 * execute-write-plan.mjs — executes a finalize.mjs write-plan.json over gh,
 * or reports which ops require MCP (R2, R7, D9).
 *
 * Op order mirrors prose (Step 2.9c runs before posting):
 *   1. thread.reply[] and thread.resolve[] run FIRST. On any resolve
 *      failure, `opts.resolveFailedHandler(failedIds)` runs — the caller's
 *      hook for `finalize.mjs --resolve-failed <ids>` — BEFORE sticky.upsert,
 *      so the posted report never claims a thread resolved that is not.
 *   2. sticky.upsert carries `comment_id` or null, the marker, `body_path`,
 *      and a precomputed `pointer_body_path` for the degraded case (an
 *      access path that cannot patch the sticky falls back to the pointer).
 *   3. review.create is emitted ONLY when inline comments are non-empty.
 *   4. lorekit.write[] is NEVER executed by this script — always returned
 *      for the caller to run over MCP (`mcp__lorekit__memory_write`).
 *
 * Capability is probed with `gh api repos/{repo} --jq .full_name` — this
 * script never shells out to locate the `gh` binary and never calls its
 * `auth`+`status` subcommand (F6: the credential proxy lies under a
 * per-call proxy, so that subcommand cannot be trusted as a capability
 * test). Failure exits 3: "no gh access path — execute over MCP per
 * rules/pipeline.md". The three GitHub writes (threads, sticky, review) fail
 * independently, exactly as in prose — one failing does not block the rest.
 */

import { readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { run as defaultRun, scratchRoot } from "./prepare-review.mjs";
import { exportRun } from "./review-telemetry.mjs";
import { assertPostable } from "./comment-spine.mjs";

/**
 * The last pre-flight before a review.create POST — a check that survives the renderers being
 * BYPASSED, which is the one failure surface upstream construction cannot close: on the MCP path
 * (`add_issue_comment` / `add_comment_to_pending_review`), the rendered body has to be reproduced
 * into a tool-call ARGUMENT, a copy this pipeline does not perform and nothing else re-verifies —
 * `mthines/agent-skills#165` shipped all six artifacts of one run (the sticky and five inline
 * comments) with the button markup HTML-escaped and double-backtick-wrapped, every assertion
 * upstream having already passed on the pre-copy bytes. This is a straight port of the agent body's
 * former `payload_is_safe(payload)` (agents/pr-reviewer.md § 4b) — moved here so there is exactly
 * one executable copy, run on the ACTUAL bytes about to be posted rather than re-derived by the
 * model from a description of them. Every numeric literal and stripping order below is load-bearing
 * and asserted by the `payload-safety` L2-adjacent self-test cases (`G46l`'s script-level home).
 * @param {{event?: string, body?: string, comments?: Array<{side?: string, body?: string, path?: string, line?: number}>}} payload
 * @returns {{ok: boolean, reason: string}}
 */
export function payloadIsSafe(payload) {
  if (payload.event !== "COMMENT") return { ok: false, reason: "event must be 'COMMENT'" };
  if (typeof payload.body !== "string" || payload.body.length === 0) {
    return { ok: false, reason: "body must be a non-empty string (pointer line)" };
  }
  if (payload.body.includes("<!-- PR_REVIEWER_REPORT -->")) {
    return { ok: false, reason: "review body carries the report marker — the report belongs in the sticky" };
  }
  // A pointer is prose only. Nothing machine-readable rides on a review body any more — the run
  // state is a LoreKit record (Step 4c) — so there is no ledger block to exempt from this budget.
  if (payload.body.includes("<!-- PR_REVIEWER_LEDGER")) {
    return { ok: false, reason: "review body carries a ledger block — run state lives in the PR-state record" };
  }
  // The body MUST be a `render-pointer.mjs` output, not hand-composed. Every pointer form opens
  // with the pointer marker (render-pointer.mjs's own post-condition), and NO form carries a link —
  // the report and its links live in the sticky. Without these two checks an improvised "Review
  // findings posted — see the [report comment](url)" body sailed through (dash0hq/dash0#18451):
  // no report marker, no ledger, under budget, and the hand-built permalink came out as
  // `https://github.com//pull/<n>#…` with an empty owner/repo slug.
  if (!payload.body.startsWith("<!-- PR_REVIEWER_POINTER -->")) {
    return {
      ok: false,
      reason: "review body is not a render-pointer output — it must open with "
        + "<!-- PR_REVIEWER_POINTER -->; do not hand-compose the body (§ POINTER_BODY)",
    };
  }
  if (/\[[^\]]*\]\([^)]*\)/.test(payload.body)) {
    return {
      ok: false,
      reason: "review body carries a markdown link — a pointer carries no links; the report and "
        + "its links live in the sticky (use the sticky's html_url, never a hand-built permalink)",
    };
  }
  if (payload.body.trim().length > 600) {
    return { ok: false, reason: `review body is a pointer, not a report: ${payload.body.length} chars` };
  }
  for (const c of payload.comments || []) {
    if (c.side !== "RIGHT" && c.side !== "LEFT") {
      return { ok: false, reason: `comment missing side field: ${c.path}:${c.line}` };
    }
    const cBody = c.body || "";
    // Tolerate the optional severity label decoration (e.g. "issue (high):"). A bare
    // startsWith("issue:") would reject the reviewer's own tiered comments and abort the post.
    if (!/^(praise|nitpick|suggestion|issue|question)( \((critical|high|medium|low)\))?:/.test(cBody)) {
      return { ok: false, reason: `comment body missing Conventional-Comments prefix: ${cBody.slice(0, 40)}` };
    }
    // The shared attribution footer. Like the marker, only the renderer writes it, so its
    // absence means this body did not come from `render-comment.mjs`.
    if (!cBody.includes("<sup>`pr-reviewer` · commit `")) {
      return { ok: false, reason: `comment body has no attribution footer (not rendered): ${c.path}` };
    }
    // Measure the PROSE, exactly as comment-shape.md does — not the whole body. Measuring the raw
    // body would reject every finding carrying the fix fence that same rule requires for an
    // `issue:` / `suggestion:`, and because this assertion aborts the WHOLE post rather than
    // dropping one comment, one well-formed finding with a 10-line patch would take the entire
    // review down.
    let prose = cBody.replace(/```[a-zA-Z0-9_+-]*\n[\s\S]*?\n```/g, "");
    prose = prose.replace(/^Evidence:.*$/gm, "");
    prose = prose.replace(/^<sup>`pr-reviewer`.*$/gm, "");
    prose = prose.replace(/^_Pseudo-code — verify before applying\._$/gm, "");
    // The `(unverified: …)` tag, same class as the fence: a rendered decoration,
    // not argument. Stripped rather than re-bounded — render-comment.mjs's own UNVERIFIED_MAX
    // already bounds it, and a second bound here would be the same stale copy again.
    prose = prose.replace(/\s*\(unverified: [^)]*\)/g, "");
    prose = prose.replace(/<!--\s*fp:v\d+:[^\s>]+?\s*-->/g, "").trim();
    // A LOOSE ceiling, deliberately — not a re-implementation of render-comment.mjs's real per-
    // field caps (title ≤ 60, prose ≤ 200). This pre-flight cannot see the field boundaries, only
    // the rendered text, so it bounds the sum generously (60 title + ~25 decoration + 200 prose)
    // and lets the renderer own precision.
    if (prose.length > 320) {
      return { ok: false, reason: `comment prose > 320 chars: ${prose.length}` };
    }
    // An absolute ceiling on the whole body still applies, generously.
    if (cBody.length > 2000) {
      return { ok: false, reason: `comment body > 2000 chars: ${cBody.length}` };
    }
    if ((cBody.match(/<!--\s*fp:v\d+:/g) || []).length > 1) {
      return { ok: false, reason: `comment carries more than one fingerprint marker: ${c.path}` };
    }
  }
  return { ok: true, reason: "" };
}

/**
 * Probes gh access with one `gh api` call — never a binary-location shell-out,
 * never gh's `auth`+`status` subcommand (F6).
 * @param {string} repo - owner/name
 * @param {Function} runner
 * @returns {Promise<boolean>}
 */
export async function probeGhAccess(repo, runner = defaultRun) {
  const r = await runner("gh", ["api", `repos/${repo}`, "--jq", ".full_name"]);
  return r.ok;
}

/**
 * A write-plan self-identifying as historical or dry_run must never be executed (D8/D9,
 * AC-18) — checked purely from the plan's own fields, never a caller-supplied flag. Returns a
 * human-readable reason string when the plan should be refused, or `null` when it is clear to
 * execute. Two independent markers, either one sufficient: `historical` (finalize.mjs attaches
 * this whenever context.historical was set, i.e. `--review-sha` was in play upstream) and
 * `dry_run` (finalize.mjs's own `--dry-run` marker, carried through so a plan built under
 * `--dry-run` stays refused even if handed to this script without repeating the flag).
 * @param {any} writePlan
 * @returns {string|null}
 */
export function refusalReason(writePlan) {
  if (writePlan?.historical) {
    const sha = writePlan.historical.review_sha || "unknown";
    return `plan is historical (review_sha ${sha}) — a historical review must never reach a GitHub write`;
  }
  if (writePlan?.dry_run) {
    return "plan is marked dry_run — refusing to execute a plan that identifies itself as a rehearsal";
  }
  return null;
}

/**
 * The id GitHub returned for a write, read from `gh api`'s JSON stdout — a string, so a comment or
 * review id joins as written and never loses precision. Undefined when the output carries none.
 * @param {string|undefined} stdout @returns {string|undefined}
 */
export function githubId(stdout) {
  try {
    const id = JSON.parse(String(stdout || ""))?.id;
    return (typeof id === "number" && Number.isSafeInteger(id) && id > 0) || (typeof id === "string" && /^[A-Za-z0-9_=-]{1,64}$/.test(id))
      ? String(id) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * GitHub's own words for a failed write: the first non-empty line `gh` printed, at most 160 chars.
 * A call `run()` stopped at its 60 s default reads `timed out after 60s` instead, because a killed
 * `gh` printed nothing and would otherwise read as `exit 1`; every write here uses that default.
 * It becomes part of the post step's ERROR status message, never an attribute, so its free text
 * adds no attribute cardinality.
 * @param {{ stderr?: string, stdout?: string, code?: number|string, timedOut?: boolean }|null|undefined} r @returns {string}
 */
export function failureReason(r) {
  if (r?.timedOut) return "timed out after 60s";
  const line = `${r?.stderr || ""}\n${r?.stdout || ""}`.split("\n").map((l) => l.trim()).find(Boolean);
  return line ? line.slice(0, 160) : `exit ${r?.code ?? "?"}`;
}

/** The reason postFailures() gives when a failed write carries none of its own. */
const WRITE_FAILED = "write failed";

/**
 * The post step's failures, split by severity (measurable § regression signals). `errors`: the
 * sticky report or the inline review never reached GitHub — they mark the `post` step ERROR.
 * `warnings`: degraded but delivered — the pointer posted in place of the report, or a thread reply
 * or resolve failed (the resolve-failed handler already corrected the report). A recreated sticky
 * is a handled case and neither. A dry run, a refused plan, or no gh access path has none: nothing
 * was attempted here.
 * @param {any} result executeWritePlan()'s return @returns {{ errors: string[], warnings: string[] }}
 */
export function postFailures(result) {
  /** @type {string[]} */ const errors = [];
  /** @type {string[]} */ const warnings = [];
  if (!result || result.dryRun || result.refused || result.ghAccess === false) return { errors, warnings };
  for (const e of Array.isArray(result.executed) ? result.executed : []) {
    if (e?.kind === "sticky.upsert") {
      if (e.aborted) errors.push(`sticky report not posted: its body failed the pre-write check (${e.aborted})`);
      else if (!e.ok) errors.push(`sticky report not posted: ${e.error || WRITE_FAILED}`);
      else if (e.degraded) warnings.push("sticky report could not be written; the pointer comment was posted instead");
    } else if (e?.kind === "review.create") {
      if (e.aborted) errors.push(`inline review (${e.count} comments) not posted: ${e.reason || "payload failed its safety check"}`);
      else if (!e.ok) errors.push(`inline review (${e.count} comments) not posted: ${e.error || WRITE_FAILED}`);
    } else if ((e?.kind === "thread.reply" || e?.kind === "thread.resolve") && !e.ok) {
      warnings.push(`${e.kind === "thread.reply" ? "reply to" : "resolve of"} thread ${e.thread_id} failed: ${e.error || WRITE_FAILED}`);
    }
  }
  return { errors, warnings };
}

/**
 * Pure: decides what steps WOULD run, in order, from a write-plan. No I/O.
 * Used by --dry-run and by the self-test to assert ordering without
 * spawning anything.
 * @param {any} writePlan
 * @returns {any[]}
 */
export function planExecutionSteps(writePlan) {
  /** @type {any[]} */
  const steps = [];
  for (const reply of writePlan.thread_reply || []) {
    steps.push({ kind: "thread.reply", thread_id: reply.thread_id });
  }
  for (const resolve of writePlan.thread_resolve || []) {
    steps.push({ kind: "thread.resolve", thread_id: resolve.thread_id });
  }
  if (writePlan.sticky_upsert) {
    steps.push({ kind: "sticky.upsert", comment_id: writePlan.sticky_upsert.comment_id ?? null });
  }
  const inlineCount = writePlan.review_create?.comments?.length || 0;
  if (writePlan.review_create && inlineCount > 0) {
    steps.push({ kind: "review.create", count: inlineCount });
  }
  // lorekit.write is deliberately never a step here.
  return steps;
}

/**
 * The sticky report's pre-write assertions (posting.md § Build the payload), run on the exact file
 * the write posts. The renderer guarantees all seven; checking again here is the one check that
 * survives the renderer being bypassed, and it means the agent never re-runs them by hand.
 * @param {string} body
 * @returns {{ok: boolean, reason: string}}
 */
export function reportBodyIsSafe(body) {
  const text = String(body ?? "");
  const lines = text.split("\n");
  if (!text.includes("<!-- PR_REVIEWER_REPORT -->")) return { ok: false, reason: "report body lost the marker" };
  if (!lines.some((l, i) => l === "<details>" && /^<summary>Review details/.test(lines[i + 1] ?? ""))) {
    return { ok: false, reason: "no Review details accordion" };
  }
  if (text.includes("<details open>")) return { ok: false, reason: "accordion is pre-expanded" };
  if (text.includes("**Verdict**")) return { ok: false, reason: "advisory verdict is terminal-only" };
  if (!lines.some((l) => l.startsWith("### "))) return { ok: false, reason: "no ### headline — the report has no report shape" };
  if (!lines.some((l) => l.startsWith("<sup>`pr-reviewer` · commit `"))) {
    return { ok: false, reason: "no attribution footer — provenance and the freshness cue are both missing" };
  }
  try {
    assertPostable("report body", text);
  } catch (e) {
    return { ok: false, reason: `body is no longer renderer output: ${/** @type {Error} */ (e).message}` };
  }
  return { ok: true, reason: "" };
}

/** @param {string|undefined} bodyPath @returns {{ok: boolean, reason: string}} */
function checkStickyBody(bodyPath) {
  try {
    return reportBodyIsSafe(readFileSync(String(bodyPath), "utf8"));
  } catch (e) {
    return { ok: false, reason: `cannot read the report body: ${/** @type {Error} */ (e).message}` };
  }
}

/**
 * @param {any} writePlan
 * @param {{ runner?: Function, dryRun?: boolean, repo?: string, resolveFailedHandler?: Function }} [opts]
 */
export async function executeWritePlan(writePlan, opts = {}) {
  const runner = opts.runner || defaultRun;
  const dryRun = Boolean(opts.dryRun);
  const repo = opts.repo || writePlan.repo;
  const lorekitOps = writePlan.lorekit_write || [];

  // `--dry-run` is a PREVIEW and spawns nothing, so it always lists the planned steps — including
  // for a plan that self-identifies as dry_run/historical, which is exactly what
  // `finalize.mjs --dry-run` emits and what pipeline.md promises can be previewed. The reason a
  // live run would refuse it is carried as `wouldRefuse`, never silently dropped.
  const refusal = refusalReason(writePlan);
  const reportCheck = writePlan.sticky_upsert ? checkStickyBody(writePlan.sticky_upsert.body_path) : null;
  if (dryRun) {
    return {
      executed: [], dryRun: true, plannedSteps: planExecutionSteps(writePlan), lorekitOps, ghAccess: null,
      ...(reportCheck ? { reportCheck } : {}),
      ...(refusal ? { wouldRefuse: refusal } : {}),
    };
  }

  // D8/D9 (plan feat/pr-reviewer-shrink-fanout-ab, AC-18): outside --dry-run, refuse a plan that
  // self-identifies as historical or dry_run — checked from the PLAN FILE'S OWN fields (the CLI
  // flag only decides preview-vs-execute, it can never clear the refusal), and BEFORE
  // `probeGhAccess` (which itself spawns `gh`) or any runner call. This is defense in depth behind
  // finalize.mjs's own historical-without-dry-run refusal (AC-17): a plan that reached this script
  // some other way — hand-assembled, replayed from an old run, a future caller that skips
  // finalize.mjs — still gets refused on the plan's own markers, not on trusting that whatever
  // wrote it got the CLI flags right.
  if (refusal) {
    return {
      executed: [], dryRun: false, refused: true, reason: refusal,
      plannedSteps: [], lorekitOps, ghAccess: null, code: 5,
    };
  }

  const hasGhAccess = await probeGhAccess(repo, runner);
  if (!hasGhAccess) {
    return {
      executed: [], dryRun: false, ghAccess: false, lorekitOps,
      error: "no gh access path — execute over MCP per rules/posting.md", code: 3,
    };
  }

  /** @type {any[]} */
  const executed = [];
  /** @type {string[]} */
  const resolveFailed = [];

  for (const reply of writePlan.thread_reply || []) {
    const r = await runner("gh", [
      "api", "graphql",
      "-f", "query=mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id}}}",
      "-f", `id=${reply.thread_id}`, "-f", `body=${reply.body}`,
    ]);
    executed.push({ kind: "thread.reply", thread_id: reply.thread_id, ok: r.ok, ...(r.ok ? {} : { error: failureReason(r) }) });
  }
  for (const resolve of writePlan.thread_resolve || []) {
    const r = await runner("gh", [
      "api", "graphql",
      "-f", "query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}",
      "-f", `id=${resolve.thread_id}`,
    ]);
    executed.push({ kind: "thread.resolve", thread_id: resolve.thread_id, ok: r.ok, ...(r.ok ? {} : { error: failureReason(r) }) });
    if (!r.ok) resolveFailed.push(resolve.thread_id);
  }

  if (resolveFailed.length > 0 && typeof opts.resolveFailedHandler === "function") {
    await opts.resolveFailedHandler(resolveFailed);
  }

  if (writePlan.sticky_upsert && reportCheck && !reportCheck.ok) {
    // Post no report object; the review and the state record still go out (writes never cascade).
    executed.push({ kind: "sticky.upsert", ok: false, aborted: reportCheck.reason });
  } else if (writePlan.sticky_upsert) {
    const su = writePlan.sticky_upsert;
    // `-F` (`--field`), never `-f`: only `--field` reads `@<path>` as a file. `-f`/`--raw-field` sends
    // the literal string `@/…/report-body.md`, so every sticky write would replace the report with its
    // own path.
    const args = su.comment_id
      ? ["api", `repos/${repo}/issues/comments/${su.comment_id}`, "-X", "PATCH", "-F", `body=@${su.body_path}`]
      : ["api", `repos/${repo}/issues/${writePlan.pr_number}/comments`, "-F", `body=@${su.body_path}`];
    const r = await runner("gh", args);
    // A `comment_id` from the state record is a cache, never an authority: the comment it names may
    // have been deleted. A 404 on the PATCH therefore recreates the FULL report with a POST — posting
    // the pointer there would leave the PR with no report at all. Any other PATCH failure (403, 5xx),
    // or a failed recreate, keeps the pointer fallback below.
    const deleted = !r.ok && su.comment_id && /\b404\b|Not Found/i.test(`${r.stderr || ""}\n${r.stdout || ""}`);
    const rc = deleted
      ? await runner("gh", ["api", `repos/${repo}/issues/${writePlan.pr_number}/comments`, "-F", `body=@${su.body_path}`])
      : null;
    // `id` is the comment GitHub wrote; `created` tells a
    // first POST from a PATCH of the existing sticky.
    if (rc?.ok) {
      executed.push({ kind: "sticky.upsert", recreated: true, degraded: false, ok: true, id: githubId(rc.stdout) });
    } else if (!r.ok && su.pointer_body_path) {
      const rp = await runner("gh", ["api", `repos/${repo}/issues/${writePlan.pr_number}/comments`, "-F", `body=@${su.pointer_body_path}`]);
      executed.push({ kind: "sticky.upsert", degraded: true, ok: rp.ok, ...(rp.ok ? { id: githubId(rp.stdout) } : { error: failureReason(rp) }) });
    } else {
      executed.push({ kind: "sticky.upsert", degraded: false, ok: r.ok, created: !su.comment_id, ...(r.ok ? { id: githubId(r.stdout) } : { error: failureReason(rc ?? r) }) });
    }
  }

  const inlineCount = writePlan.review_create?.comments?.length || 0;
  if (writePlan.review_create && inlineCount > 0) {
    // `review_create.body` is not yet a write-plan.json field (finalize.mjs does not build one
    // today), so the pointer marker is a stand-in until it is — payloadIsSafe's body checks are
    // real and exercised by the self-test either way; they just cannot fail on a field this
    // caller does not supply yet. `event` is passed literally as the same hardcoded "COMMENT"
    // the POST call below sends, never a plan-supplied value.
    const safety = payloadIsSafe({
      event: "COMMENT",
      body: writePlan.review_create.body ?? "<!-- PR_REVIEWER_POINTER -->",
      comments: writePlan.review_create.comments,
    });
    if (!safety.ok) {
      executed.push({ kind: "review.create", ok: false, count: inlineCount, aborted: true, reason: safety.reason });
    } else {
      // `gh api -f`/`--raw-field` always serialize their value as a JSON STRING — there is no
      // flag that sends one as a JSON array or object, so `-f comments=<json>` 422s with
      // `For 'properties/comments', "[...]" is not an array` (5 independent reviewer-lessons
      // converged on this fix). Write the whole payload to a scratch file and
      // POST it with `--input`, which
      // sends the file verbatim as the request body and keeps `comments` a real array.
      const reviewPayloadPath = join(scratchRoot(), `review-payload-${Date.now()}.json`);
      writeFileSync(reviewPayloadPath, JSON.stringify({
        commit_id: writePlan.review_create.commit_id,
        body: writePlan.review_create.body ?? "<!-- PR_REVIEWER_POINTER -->",
        event: "COMMENT",
        comments: writePlan.review_create.comments,
      }));
      const r = await runner("gh", [
        "api", `repos/${repo}/pulls/${writePlan.pr_number}/reviews`, "-X", "POST",
        "--input", reviewPayloadPath,
      ]);
      executed.push({ kind: "review.create", ok: r.ok, count: inlineCount, ...(r.ok ? { id: githubId(r.stdout) } : { error: failureReason(r) }) });
    }
  }

  return { executed, dryRun: false, ghAccess: true, lorekitOps };
}

/**
 * Export the run's root span after a real run posted: finalize.mjs's span facts (write plan
 * `telemetry`) plus the inline comments that reached GitHub, and `error.type` when the sticky report
 * or the inline review did not. Never throws: telemetry never fails a post.
 * @param {{ runDir?: string, startedAt?: string, attributes?: Record<string, any> }} telemetry
 * @param {any} result executeWritePlan()'s return
 * @param {{ exporter?: typeof exportRun }} [opts] `exporter` replaces exportRun in the self-test
 */
export async function exportPostTelemetry(telemetry, result, opts = {}) {
  const review = (Array.isArray(result?.executed) ? result.executed : []).find((/** @type {any} */ e) => e?.kind === "review.create");
  const failed = postFailures(result).errors.length > 0 || result?.code === 3 || result?.code === 5;
  const attributes = {
    ...(telemetry?.attributes || {}),
    "pr_review.posted_inline": review?.ok ? Number(review.count) || 0 : 0,
    ...(failed ? { "error.type": "post_failed" } : {}),
  };
  return (opts.exporter || exportRun)({ runDir: telemetry?.runDir || null, startedAt: telemetry?.startedAt, attributes, error: failed ? "post_failed" : null });
}

// ── CLI ──

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string|boolean>} */
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-test" || a === "--dry-run") { opts[a.slice(2)] = true; continue; }
    if (a === "--check-report") opts.checkReport = argv[++i];
    else if (a.startsWith("--")) { opts[a.slice(2)] = argv[i + 1]; i++; }
  }
  return opts;
}

async function selfTest() {
  let failed = 0;
  const check = (/** @type {string} */ label, /** @type {boolean} */ cond, /** @type {string} */ detail = "") => {
    if (!cond) { failed++; console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); }
    else console.log(`  ✓ ${label}`);
  };

  // A rendered-shape report body on disk: sticky.upsert now checks the file it posts before the write.
  const BODY = join(scratchRoot(), `ewp-selftest-body-${process.pid}.md`);
  const GOOD_BODY = "<!-- PR_REVIEWER_REPORT -->\n### ✅ No issues found\n\n<details>\n<summary>Review details</summary>\n<br>\n</details>\n\n<sup>`pr-reviewer` · commit `abc1234`</sup>\n";
  writeFileSync(BODY, GOOD_BODY, "utf8");

  // reportBodyIsSafe — posting.md's seven pre-write assertions, run by the script on the posted file.
  {
    check("a renderer-shaped report body is safe", reportBodyIsSafe(GOOD_BODY).ok === true, reportBodyIsSafe(GOOD_BODY).reason);
    const cases = [
      ["marker", GOOD_BODY.replace("<!-- PR_REVIEWER_REPORT -->\n", "")],
      ["accordion", GOOD_BODY.replace("<details>\n<summary>Review details", "<details>\n\n<summary>Review details")],
      ["pre-expanded", GOOD_BODY.replace("<details>\n", "<details open>\n<details>\n")],
      ["terminal-only", GOOD_BODY + "**Verdict**: PASS\n"],
      ["headline", GOOD_BODY.replace("### ", "")],
      ["footer", GOOD_BODY.replace("<sup>`pr-reviewer`", "<sup>reviewer")],
      ["re-encoded", GOOD_BODY + "&lt;a href=\"x\"&gt;&lt;/a&gt;\n"],
    ];
    for (const [why, body] of cases) {
      const r = reportBodyIsSafe(body);
      check(`a report body failing the ${why} assertion is rejected`, r.ok === false, r.reason);
    }
  }
  {
    const badPath = join(scratchRoot(), `ewp-selftest-bad-${process.pid}.md`);
    writeFileSync(badPath, GOOD_BODY.replace("### ", ""), "utf8");
    /** @type {string[][]} */
    const calls = [];
    const runner = async (/** @type {string} */ _cmd, /** @type {string[]} */ args) => { calls.push(args); return { ok: true, stdout: "mthines/x", stderr: "" }; };
    const r = await executeWritePlan({ repo: "mthines/x", pr_number: 1, thread_reply: [], thread_resolve: [],
      sticky_upsert: { comment_id: null, body_path: badPath } }, { runner });
    const sticky = r.executed.find((/** @type {any} */ e) => e.kind === "sticky.upsert");
    check("a sticky body failing an assertion is not posted, and the step names why",
      sticky?.ok === false && /headline/.test(sticky?.aborted || "") && !calls.some((a) => a.join(" ").includes("/comments")),
      JSON.stringify(sticky));
    rmSync(badPath, { force: true });
  }

  // payloadIsSafe — the Step 4b pre-flight ported from agents/pr-reviewer.md (Phase 5).
  {
    const FOOTER = "<sup>`pr-reviewer` · commit `abc1234`</sup>";
    const okComment = { path: "a.ts", line: 1, side: "RIGHT", body: `nitpick: fine. ${FOOTER}` };
    const okPayload = { event: "COMMENT", body: "<!-- PR_REVIEWER_POINTER -->", comments: [okComment] };
    check("a well-formed payload is safe", payloadIsSafe(okPayload).ok === true, payloadIsSafe(okPayload).reason);
    check("a non-COMMENT event is rejected", payloadIsSafe({ ...okPayload, event: "APPROVE" }).ok === false);
    check("an empty body is rejected", payloadIsSafe({ ...okPayload, body: "" }).ok === false);
    check("a body carrying the report marker is rejected",
      payloadIsSafe({ ...okPayload, body: "<!-- PR_REVIEWER_POINTER -->\n<!-- PR_REVIEWER_REPORT -->" }).ok === false);
    check("a body carrying a ledger block is rejected",
      payloadIsSafe({ ...okPayload, body: "<!-- PR_REVIEWER_POINTER -->\n<!-- PR_REVIEWER_LEDGER" }).ok === false);
    check("a body not opening with the pointer marker is rejected",
      payloadIsSafe({ ...okPayload, body: "Review findings posted — see the report." }).ok === false);
    check("a body carrying a markdown link is rejected",
      payloadIsSafe({ ...okPayload, body: "<!-- PR_REVIEWER_POINTER -->\nsee the [report](https://x)" }).ok === false);
    check("a body over 600 chars is rejected",
      payloadIsSafe({ ...okPayload, body: `<!-- PR_REVIEWER_POINTER -->\n${"x".repeat(601)}` }).ok === false);
    check("a comment with no side is rejected",
      payloadIsSafe({ ...okPayload, comments: [{ ...okComment, side: undefined }] }).ok === false);
    check("a comment missing the Conventional-Comments prefix is rejected",
      payloadIsSafe({ ...okPayload, comments: [{ ...okComment, body: `no prefix. ${FOOTER}` }] }).ok === false);
    check("a comment with no attribution footer is rejected",
      payloadIsSafe({ ...okPayload, comments: [{ ...okComment, body: "nitpick: no footer." }] }).ok === false);
    check("a comment over the 320-char prose ceiling is rejected",
      payloadIsSafe({ ...okPayload, comments: [{ ...okComment, body: `nitpick: ${"p".repeat(321)} ${FOOTER}` }] }).ok === false);
    check("a comment over the 2000-char body ceiling (button excluded) is rejected",
      payloadIsSafe({ ...okPayload, comments: [{ ...okComment, body: `nitpick: x ${FOOTER}${"y".repeat(2000)}` }] }).ok === false);
    check("a comment carrying more than one fingerprint marker is rejected",
      payloadIsSafe({ ...okPayload, comments: [{ ...okComment,
        body: `nitpick: x ${FOOTER}<!-- fp:v1:a@b.ts --><!-- fp:v1:c@d.ts -->` }] }).ok === false);
    check("the `(unverified: …)` tag is stripped before the prose measurement, not counted against it",
      payloadIsSafe({ ...okPayload, comments: [{ ...okComment,
        body: `suggestion: x (unverified: ${"u".repeat(300)}) ${FOOTER}` }] }).ok === true,
      payloadIsSafe({ ...okPayload, comments: [{ ...okComment,
        body: `suggestion: x (unverified: ${"u".repeat(300)}) ${FOOTER}` }] }).reason);
  }

  const mkSpy = () => {
    /** @type {any[]} */
    const calls = [];
    const spy = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      calls.push({ cmd, args });
      if (cmd === "gh" && args[0] === "api" && args[1]?.startsWith("repos/") && args.includes("--jq")) {
        return { ok: true, code: 0, stdout: '"owner/repo"', stderr: "" };
      }
      return { ok: true, code: 0, stdout: "{}", stderr: "" };
    };
    return { spy, calls };
  };

  // AC-3 case: --dry-run spawns zero gh processes.
  {
    const { spy, calls } = mkSpy();
    const writePlan = {
      repo: "owner/repo", pr_number: 1,
      thread_reply: [{ thread_id: "t1", body: "fixed" }],
      sticky_upsert: { comment_id: null, body_path: BODY },
      review_create: { commit_id: "abc", comments: [{ path: "a.ts", line: 1, body: "x" }] },
      lorekit_write: [{ op: "state" }],
    };
    const result = await executeWritePlan(writePlan, { runner: spy, dryRun: true });
    check("--dry-run spawns zero gh processes", calls.length === 0, `${calls.length} calls made`);
    check("--dry-run still reports the planned steps (threads, sticky, review, in order)",
      (result.plannedSteps || []).map((/** @type {any} */ s) => s.kind).join(",") === "thread.reply,sticky.upsert,review.create");
  }

  // refusalReason (D8/D9, AC-18) — pure unit coverage of the plan-self-identifies check itself.
  {
    check("refusalReason: a plain live plan is clear to execute", refusalReason({ repo: "o/r" }) === null);
    check("refusalReason: a historical plan is refused, naming its review_sha",
      /historical/i.test(refusalReason({ historical: { review_sha: "abc1234" } }) || "")
      && (refusalReason({ historical: { review_sha: "abc1234" } }) || "").includes("abc1234"));
    check("refusalReason: a dry_run plan is refused even with no historical block",
      /dry_run/i.test(refusalReason({ dry_run: true }) || ""));
  }
  {
    // CLI: --repo defaults to the plan's own repo field (A/B round 3: two arms hit a usage exit).
    const { spawnSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const planPath = join(scratchRoot(), `ewp-repo-default-${process.pid}.json`);
    writeFileSync(planPath, JSON.stringify({ repo: "owner/repo", pr_number: 1, dry_run: true,
      thread_reply: [], thread_resolve: [], sticky_upsert: { comment_id: null, body_path: BODY, pointer_body_path: "y" },
      review_create: { commit_id: "abc1234", comments: [] }, lorekit_write: [] }));
    const self = fileURLToPath(import.meta.url);
    const r = spawnSync(process.execPath, [self, "--plan", planPath, "--dry-run"], { encoding: "utf8" });
    check("CLI: --dry-run without --repo uses the plan's repo and exits 0", r.status === 0,
      `status=${r.status} stderr=${(r.stderr || "").trim().slice(0, 200)}`);
    const noRepoPath = planPath.replace(".json", "-norepo.json");
    writeFileSync(noRepoPath, JSON.stringify({ pr_number: 1, dry_run: true }));
    const r2 = spawnSync(process.execPath, [self, "--plan", noRepoPath, "--dry-run"], { encoding: "utf8" });
    check("CLI: a plan with no repo field and no --repo is a usage error (exit 2)", r2.status === 2);
    const { rmSync } = await import("node:fs");
    rmSync(planPath, { force: true });
    rmSync(noRepoPath, { force: true });
  }

  // AC-18 case: a HISTORICAL or dry_run write-plan is refused BEFORE any runner call — proven
  // against the exact minimal (non-schema-shaped) plan the PATH-shim acceptance test uses, so the
  // shape here is deliberately sparse (thread_ops/lorekit.write, not thread_reply/lorekit_write) —
  // the refusal must fire on `historical`/`dry_run` alone, never by first parsing the rest of the
  // plan's shape.
  {
    const { spy, calls } = mkSpy();
    const historicalPlan = {
      dry_run: true,
      historical: { review_sha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" },
      thread_ops: [], lorekit: { write: [] },
    };
    const result = await executeWritePlan(historicalPlan, { runner: spy, repo: "o/r" });
    check("a historical/dry_run plan is refused with code 5, zero runner calls, even with dryRun NOT passed",
      result.refused === true && result.code === 5 && calls.length === 0, JSON.stringify(result));
    check("the refusal reason names the historical review_sha", /historical/i.test(result.reason || ""));
  }

  // A plan finalize.mjs --dry-run produced (dry_run: true, optionally historical) must still be
  // PREVIEWABLE under --dry-run — pipeline.md promises the planned steps — while staying refused
  // without it. Both halves, zero runner calls in each.
  {
    const rehearsal = {
      repo: "owner/repo", pr_number: 1, dry_run: true,
      historical: { review_sha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" },
      thread_reply: [{ thread_id: "t1", body: "fixed" }],
      sticky_upsert: { comment_id: null, body_path: BODY },
      review_create: { commit_id: "abc", comments: [{ path: "a.ts", line: 1, body: "x" }] },
      lorekit_write: [],
    };
    const { spy: dSpy, calls: dCalls } = mkSpy();
    const previewed = /** @type {any} */ (await executeWritePlan(rehearsal, { runner: dSpy, dryRun: true }));
    check("--dry-run on a dry_run/historical plan lists the planned steps instead of refusing",
      previewed.refused !== true && previewed.code === undefined
      && (previewed.plannedSteps || []).map((/** @type {any} */ s) => s.kind).join(",") === "thread.reply,sticky.upsert,review.create",
      JSON.stringify(previewed));
    check("--dry-run on a dry_run/historical plan still names why a live run would refuse it",
      /historical/i.test(previewed.wouldRefuse || ""), String(previewed.wouldRefuse));
    check("--dry-run on a dry_run/historical plan spawns zero gh processes", dCalls.length === 0, `${dCalls.length} calls`);
    const { spy: lSpy, calls: lCalls } = mkSpy();
    const live = await executeWritePlan(rehearsal, { runner: lSpy });
    check("the same plan WITHOUT --dry-run is refused with code 5 and zero gh processes",
      live.refused === true && live.code === 5 && lCalls.length === 0, JSON.stringify(live));
  }

  // AC-3 case: a plan with empty inline comments emits no review.create.
  {
    const { spy, calls } = mkSpy();
    const writePlan = {
      repo: "owner/repo", pr_number: 1,
      sticky_upsert: { comment_id: null, body_path: BODY },
      review_create: { commit_id: "abc", comments: [] },
      lorekit_write: [],
    };
    const result = await executeWritePlan(writePlan, { runner: spy });
    check("empty inline comments -> no review.create in executed[]", !result.executed.some((/** @type {any} */ e) => e.kind === "review.create"));
    check("empty inline comments -> no review POST call was made", !calls.some((c) => c.args.some((/** @type {string} */ a) => a.includes("/reviews"))));
    // `gh api -f body=@<path>` posts the literal path; only `-F` reads the file.
    const sticky = calls.find((c) => c.args.includes(`body=@${BODY}`));
    check("sticky.upsert reads its body file with -F, never sends the path as text with -f",
      sticky?.args[sticky.args.indexOf(`body=@${BODY}`) - 1] === "-F");
  }

  // The degraded pointer post reads its file the same way.
  {
    /** @type {Array<{ cmd: string, args: string[] }>} */
    const calls = [];
    // Only the sticky PATCH fails (403), so the executor falls back to the pointer post.
    const runner = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      calls.push({ cmd, args });
      return args.includes(`body=@${BODY}`) ? { ok: false, stdout: "", stderr: "HTTP 403" } : { ok: true, stdout: "{}", stderr: "" };
    };
    await executeWritePlan({ repo: "owner/repo", pr_number: 1,
      sticky_upsert: { comment_id: 7, body_path: BODY, pointer_body_path: "/tmp/pointer.md" } }, { runner });
    const pointer = calls.find((c) => c.args.includes("body=@/tmp/pointer.md"));
    check("the degraded pointer post reads its body file with -F",
      pointer?.args[pointer.args.indexOf("body=@/tmp/pointer.md") - 1] === "-F");
  }

  // A deleted sticky (the PATCH 404s on a state-record comment_id) is RECREATED with the full
  // report body, never replaced by the pointer. A non-404 PATCH failure still posts the pointer.
  for (const [label, stderr, expectRecreate] of /** @type {Array<[string, string, boolean]>} */ ([
    ["a 404 on the sticky PATCH", "HTTP 404: Not Found", true],
    ["a 403 on the sticky PATCH", "HTTP 403: Forbidden", false],
  ])) {
    /** @type {Array<{ cmd: string, args: string[] }>} */
    const calls = [];
    const runner = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      calls.push({ cmd, args });
      return args.includes("PATCH") ? { ok: false, stdout: "", stderr } : { ok: true, stdout: "{}", stderr: "" };
    };
    const res = await executeWritePlan({ repo: "owner/repo", pr_number: 1,
      sticky_upsert: { comment_id: 7, body_path: BODY, pointer_body_path: "/tmp/pointer.md" } }, { runner });
    const stickyCalls = calls.filter((c) => c.args.some((a) => a.includes("issues/")));
    const second = stickyCalls[1];
    const pointerPosted = calls.some((c) => c.args.includes("body=@/tmp/pointer.md"));
    const step = (res.executed || []).find((/** @type {any} */ e) => e.kind === "sticky.upsert");
    if (expectRecreate) {
      check(`${label} recreates the report with a POST of the FULL body`,
        Boolean(second) && !second.args.includes("PATCH")
          && second.args[1] === "repos/owner/repo/issues/1/comments" && second.args.includes(`body=@${BODY}`));
      check(`${label} posts no pointer`, !pointerPosted);
      check(`${label} records the step as recreated`, step?.recreated === true && step?.ok === true);
    } else {
      check(`${label} still falls back to the pointer`, pointerPosted && !step?.recreated);
    }
  }

  // review.create posts via --input (a real JSON array on disk), never `-f comments=<json>` —
  // `gh api -f`/`--raw-field` always serialize as a JSON STRING, which 422s the reviews endpoint
  // (the bug this case guards against).
  {
    const { spy, calls } = mkSpy();
    const writePlan = {
      repo: "owner/repo", pr_number: 1,
      review_create: {
        commit_id: "abc1234",
        comments: [{
          path: "a.ts", line: 1, side: "RIGHT",
          body: "nitpick: minor. <sup>`pr-reviewer` · commit `abc1234`</sup>",
        }],
      },
    };
    await executeWritePlan(writePlan, { runner: spy });
    const reviewCall = calls.find((c) => c.args.some((/** @type {string} */ a) => a.includes("/reviews")));
    check("review.create call is made", Boolean(reviewCall));
    check("review.create never uses -f comments=<json-string>",
      !(reviewCall?.args || []).some((/** @type {string} */ a) => a.startsWith("comments=")));
    check("review.create uses --input with a file", (reviewCall?.args || []).includes("--input"));
    const inputPath = reviewCall?.args[reviewCall.args.indexOf("--input") + 1];
    const posted = JSON.parse(readFileSync(inputPath, "utf8"));
    check("the posted payload's comments field is a real array, not a string",
      Array.isArray(posted.comments) && posted.comments.length === 1);
    check("the posted payload carries event=COMMENT and the commit_id verbatim",
      posted.event === "COMMENT" && posted.commit_id === "abc1234");
  }

  // AC-3 case: ops run threads -> sticky -> review, with a resolve failure
  // triggering the handler BEFORE the sticky call.
  {
    /** @type {string[]} */
    const order = [];
    const spy = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      if (args[0] === "api" && args[1]?.startsWith("repos/") && args.includes("--jq")) return { ok: true, code: 0, stdout: '"o/r"', stderr: "" };
      if (args.some((/** @type {string} */ a) => a.includes("resolveReviewThread"))) { order.push("resolve"); return { ok: false, code: 1, stdout: "", stderr: "boom" }; }
      if (args.some((/** @type {string} */ a) => a.includes("issues/") && !a.includes("comments/"))) { order.push("sticky"); return { ok: true, code: 0, stdout: "{}", stderr: "" }; }
      if (args.some((/** @type {string} */ a) => a.includes("/reviews"))) { order.push("review"); return { ok: true, code: 0, stdout: "{}", stderr: "" }; }
      return { ok: true, code: 0, stdout: "{}", stderr: "" };
    };
    const writePlan = {
      repo: "o/r", pr_number: 1,
      thread_resolve: [{ thread_id: "t1" }],
      sticky_upsert: { comment_id: null, body_path: BODY },
      // A payloadIsSafe-legal comment — this case tests op ORDERING, not payload safety, and a
      // synthetic "x" body would now (correctly) abort review.create before it ever posts.
      review_create: {
        commit_id: "abc",
        comments: [{
          path: "a.ts", line: 1, side: "RIGHT",
          body: "nitpick: minor. <sup>`pr-reviewer` · commit `abc1234`</sup>",
        }],
      },
    };
    let handlerCalledBeforeSticky = false;
    await executeWritePlan(writePlan, {
      runner: spy,
      resolveFailedHandler: async (/** @type {string[]} */ ids) => {
        order.push("resolve-failed-handler");
        handlerCalledBeforeSticky = !order.includes("sticky");
      },
    });
    check("order is resolve -> resolve-failed-handler -> sticky -> review",
      order.join(",") === "resolve,resolve-failed-handler,sticky,review", order.join(","));
    check("the resolve-failed handler runs strictly before the sticky call", handlerCalledBeforeSticky);
  }

  // AC-3 case: LoreKit ops are returned, never executed.
  {
    const { spy, calls } = mkSpy();
    const lorekitOps = [{ op: "state", scope: "branch::x" }, { op: "knowledge", scope: "repo::x" }];
    const writePlan = { repo: "owner/repo", pr_number: 1, lorekit_write: lorekitOps };
    const result = await executeWritePlan(writePlan, { runner: spy });
    check("lorekit ops are returned verbatim in the result", JSON.stringify(result.lorekitOps) === JSON.stringify(lorekitOps));
    check("no runner call ever mentions lorekit", !calls.some((c) => c.args.some((/** @type {string} */ a) => /lorekit/i.test(a))));
  }

  // Capability probe: the runtime behavior — a failed probe response must
  // route to the exit-3 MCP-handoff path, never to a binary-location
  // shell-out or gh's auth+status subcommand as a fallback. AC-14's static
  // source scan (no literal instance of either forbidden invocation
  // anywhere in this file) runs from L1 (scripts/eval/l1.mjs), which reads this file from the
  // OUTSIDE — a same-file scan is self-referential, since the scan's own
  // check labels would have to name the forbidden phrases in prose to
  // describe what they assert, and then trip on themselves.
  {
    const spy = async () => ({ ok: false, code: 1, stdout: "", stderr: "" });
    const result = await executeWritePlan({ repo: "o/r", pr_number: 1 }, { runner: spy });
    check("a failed capability probe routes to exit-3 MCP handoff, not a which/auth-status fallback",
      result.code === 3 && result.ghAccess === false);
  }

  // No gh access -> exit-3-shaped result, lorekit ops still returned.
  {
    const spy = async () => ({ ok: false, code: 1, stdout: "", stderr: "401" });
    const writePlan = { repo: "owner/repo", pr_number: 1, lorekit_write: [{ op: "state" }] };
    const result = await executeWritePlan(writePlan, { runner: spy });
    check("no gh access -> code 3 and the documented error message", result.code === 3 && result.error === "no gh access path — execute over MCP per rules/posting.md");
    check("no gh access -> lorekit ops are still returned", JSON.stringify(result.lorekitOps) === JSON.stringify([{ op: "state" }]));
  }

  // githubId: the id a gh api write returned, as a string; nothing when stdout carries none.
  check("githubId reads a numeric or node id as a string and nothing from output without one",
    githubId('{"id":2145678901,"html_url":"x"}') === "2145678901" && githubId('{"id":"PRR_kwDOabc"}') === "PRR_kwDOabc"
      && githubId("{}") === undefined && githubId("not json") === undefined && githubId('{"id":-1}') === undefined
      && githubId('{"id":"a b"}') === undefined && githubId(undefined) === undefined);

  // The post summary: every write's outcome and GitHub id, from executed[] (a real executeWritePlan run).
  {
    /** @type {Array<{ cmd: string, args: string[] }>} */
    const calls = [];
    const runner = async (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      calls.push({ cmd, args });
      const a = args.join(" ");
      if (args.includes("--jq")) return { ok: true, code: 0, stdout: '"owner/repo"', stderr: "" };
      if (a.includes("id=T2")) return { ok: false, code: 1, stdout: "", stderr: "HTTP 502" };
      if (a.includes("/issues/comments/7")) return { ok: true, code: 0, stdout: '{"id":7}', stderr: "" };
      if (a.includes("/reviews")) return { ok: true, code: 0, stdout: '{"id":3456789012,"state":"COMMENTED"}', stderr: "" };
      return { ok: true, code: 0, stdout: "{}", stderr: "" };
    };
    const res = await executeWritePlan({
      repo: "owner/repo", pr_number: 1,
      thread_reply: [{ thread_id: "T1", body: "Fixed in abc1234." }],
      thread_resolve: [{ thread_id: "T1" }, { thread_id: "T2" }],
      sticky_upsert: { comment_id: 7, body_path: BODY },
      review_create: { commit_id: "abc1234", comments: [
        { path: "a.ts", line: 1, side: "RIGHT", body: "nitpick: one. <sup>`pr-reviewer` · commit `abc1234`</sup>" },
        { path: "a.ts", line: 2, side: "RIGHT", body: "nitpick: two. <sup>`pr-reviewer` · commit `abc1234`</sup>" },
      ] },
    }, { runner });
    const sticky = res.executed.find((/** @type {any} */ e) => e.kind === "sticky.upsert");
    const review = res.executed.find((/** @type {any} */ e) => e.kind === "review.create");
    check("executed[] records the updated sticky and the posted review with the ids GitHub returned",
      sticky?.ok === true && sticky?.id === "7" && review?.ok === true && review?.id === "3456789012" && review?.count === 2,
      JSON.stringify({ sticky, review }));
  }

  // exportPostTelemetry: finalize's span facts plus what reached GitHub, exported once.
  {
    /** @type {any[]} */
    const sent = [];
    const exporter = async (/** @type {any} */ a) => { sent.push(a); return { exported: false, reason: "test" }; };
    const tel = { runDir: "/tmp/run", startedAt: "2026-01-01T00:00:00Z", attributes: { "pr_review.verdict": "WARN" } };
    await exportPostTelemetry(tel, { executed: [{ kind: "sticky.upsert", ok: true }, { kind: "review.create", ok: true, count: 3 }], dryRun: false }, { exporter });
    await exportPostTelemetry(tel, { executed: [{ kind: "review.create", ok: false, count: 2, error: "HTTP 422" }], dryRun: false }, { exporter });
    check("exportPostTelemetry adds the posted inline count to finalize's attributes and keeps its run dir and start",
      sent[0]?.attributes["pr_review.verdict"] === "WARN" && sent[0]?.attributes["pr_review.posted_inline"] === 3
        && !("error.type" in sent[0].attributes) && sent[0]?.runDir === "/tmp/run" && sent[0]?.startedAt === tel.startedAt, JSON.stringify(sent[0]));
    check("exportPostTelemetry marks an undelivered inline review as error.type=post_failed with nothing posted",
      sent[1]?.attributes["error.type"] === "post_failed" && sent[1]?.attributes["pr_review.posted_inline"] === 0 && sent[1]?.error === "post_failed",
      JSON.stringify(sent[1]));
    check("main() exports a real run's root span through exportPostTelemetry",
      /await exportPostTelemetry\(writePlan\.telemetry, result\);/.test(readFileSync(new URL(import.meta.url), "utf8")));
  }

  // The failure path: a write GitHub rejected keeps GitHub's reason, marks the post step ERROR, and is
  // said on stderr; a degraded-but-delivered write is a warning only (measurable § regression signals).
  check("failureReason keeps the first line gh printed, at most 160 chars, else the exit code",
    failureReason({ stderr: "\nHTTP 422: Unprocessable Entity (https://api.github.com/x)\nmore" }) === "HTTP 422: Unprocessable Entity (https://api.github.com/x)"
      && failureReason({ stderr: "x".repeat(300) }).length === 160 && failureReason({ code: 1 }) === "exit 1");
  check("failureReason names a gh call run() stopped at its 60 s timeout, ahead of any partial output",
    failureReason({ code: 1, stdout: "", stderr: "", timedOut: true }) === "timed out after 60s"
      && failureReason({ code: 1, stdout: "", stderr: "partial line", timedOut: true }) === "timed out after 60s"
      && failureReason({ code: 1, stdout: "", stderr: "HTTP 502", timedOut: false }) === "HTTP 502");
  {
    const runner = async (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
      if (args.includes("--jq")) return { ok: true, code: 0, stdout: '"owner/repo"', stderr: "" };
      if (args.join(" ").includes("/reviews")) return { ok: false, code: 1, stdout: "", stderr: "HTTP 422: Unprocessable Entity" };
      if (args.join(" ").includes("id=T9")) return { ok: false, code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
      return { ok: true, code: 0, stdout: '{"id":5}', stderr: "" };
    };
    const res = await executeWritePlan({ repo: "owner/repo", pr_number: 1,
      thread_resolve: [{ thread_id: "T9" }],
      sticky_upsert: { comment_id: null, body_path: BODY },
      review_create: { commit_id: "abc1234", comments: [{ path: "a.ts", line: 1, side: "RIGHT", body: "nitpick: one. <sup>`pr-reviewer` · commit `abc1234`</sup>" }] },
    }, { runner });
    const review = res.executed.find((/** @type {any} */ e) => e.kind === "review.create");
    const f = postFailures(res);
    check("a rejected review keeps GitHub's reason on its executed[] entry",
      review?.ok === false && review?.error === "HTTP 422: Unprocessable Entity", JSON.stringify(review));
    check("postFailures: the undelivered inline review is an error; the failed thread resolve is a warning; the delivered sticky is neither",
      JSON.stringify(f) === JSON.stringify({
        errors: ["inline review (1 comments) not posted: HTTP 422: Unprocessable Entity"],
        warnings: ["resolve of thread T9 failed: HTTP 502: Bad Gateway"],
      }), JSON.stringify(f));
    check("postFailures: an aborted or failed sticky is an error, the pointer fallback a warning, a recreated sticky and a dry run nothing",
      postFailures({ executed: [{ kind: "sticky.upsert", ok: false, aborted: "headline" }] }).errors[0]?.includes("pre-write check (headline)")
        && postFailures({ executed: [{ kind: "sticky.upsert", ok: false, degraded: false, error: "HTTP 403" }] }).errors[0] === "sticky report not posted: HTTP 403"
        && postFailures({ executed: [{ kind: "sticky.upsert", ok: true, degraded: true }] }).warnings.length === 1
        && JSON.stringify(postFailures({ executed: [{ kind: "sticky.upsert", ok: true, recreated: true }] })) === '{"errors":[],"warnings":[]}'
        && JSON.stringify(postFailures({ executed: [], dryRun: true })) === '{"errors":[],"warnings":[]}');

  }

  {
    const src = readFileSync(new URL(import.meta.url), "utf8");
    check("main() prints every post failure to stderr — errors and warnings",
      /const failures = postFailures\(result\);\n  for \(const line of failures\.errors\) console\.error\(`execute-write-plan: error — \$\{line\}`\);\n  for \(const line of failures\.warnings\) console\.error\(`execute-write-plan: warning — \$\{line\}`\);/.test(src));
  }

  rmSync(BODY, { force: true });

  if (failed > 0) {
    console.error(`\nexecute-write-plan self-test: ${failed} check(s) failed`);
    process.exit(1);
  }
  console.log("\n✓ execute-write-plan self-test: all checks passed");
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  if (opts["self-test"]) { await selfTest(); return; }
  if (opts.checkReport) {
    // The MCP path posts the sticky itself, so it runs the same pre-write assertions here first.
    const r = checkStickyBody(/** @type {string} */ (opts.checkReport));
    if (!r.ok) { console.error(`report body check failed: ${r.reason} — post no report object`); process.exit(1); }
    console.log("OK");
    return;
  }

  const USAGE = "usage: execute-write-plan.mjs --plan <write-plan.json> [--repo <owner/name>] [--dry-run] [--self-test] | --check-report <report-body.md>"
    + "\n  --repo defaults to the plan's own `repo` field.";
  if (!opts.plan) {
    console.error(USAGE);
    process.exit(2);
  }
  const writePlan = JSON.parse(readFileSync(/** @type {string} */(opts.plan), "utf8"));
  // A/B round 3: two arms tripped on a required --repo while the plan already names its repo.
  // finalize.mjs always writes `repo` into the plan, so it is the default; --repo still overrides.
  const repo = /** @type {string|undefined} */ (opts.repo) || writePlan?.repo;
  if (!repo) {
    console.error(`${USAGE}\n  (the plan carries no repo field, so --repo is required)`);
    process.exit(2);
  }
  const result = await executeWritePlan(writePlan, { repo, dryRun: Boolean(opts["dry-run"]) });
  // Every write that failed is said at the point it failed: an error when the
  // report or the inline review never reached GitHub, a warning when it degraded.
  const failures = postFailures(result);
  for (const line of failures.errors) console.error(`execute-write-plan: error — ${line}`);
  for (const line of failures.warnings) console.error(`execute-write-plan: warning — ${line}`);
  // The run's root span (review-telemetry.mjs): finalize.mjs put its facts on a real run's plan.
  if (writePlan?.telemetry && !opts["dry-run"]) {
    await exportPostTelemetry(writePlan.telemetry, result);
  }
  if (result.code === 5) {
    console.error(`execute-write-plan: refused — ${result.reason}`);
    process.exit(5);
  }
  if (result.code === 3) {
    console.error(result.error);
    process.exit(3);
  }
  console.log(JSON.stringify(result, null, 2));
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  main();
}
