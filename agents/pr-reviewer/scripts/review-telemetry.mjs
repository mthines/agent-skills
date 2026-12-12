#!/usr/bin/env node
// @ts-check
// review-telemetry.mjs — one root span per pr-reviewer run: `invoke_agent pr-reviewer`, resource
// `service.name=pr-reviewer`, exported over OTLP through otlp.mjs. The span carries the run's outcome
// and nothing else: no step spans, no worker spans, no metrics, no memory or lens events.
//
// Where it is called:
//   - finalize.mjs on a dry run and on the findings-bus writer (nothing is posted after it);
//   - execute-write-plan.mjs after a real run posts, with the posted counts (finalize.mjs puts the
//     span facts on the write plan as `telemetry`).
// A run dir exports at most once: `telemetry-exported` beside the context marks it.
//
// Rules:
//   1. Export is opt-in: PR_REVIEWER_OTLP_ENDPOINT (+ PR_REVIEWER_OTLP_HEADERS), or
//      PR_REVIEWER_TELEMETRY=on to reuse OTEL_EXPORTER_OTLP_ENDPOINT/_HEADERS. A host's own OTEL_*
//      variables are never picked up silently. PR_REVIEWER_TELEMETRY=off wins over everything.
//      The repo's .agents/aw/.env is read under the process env (export-env.mjs).
//   2. An absent attribute is omitted, never a placeholder.
//   3. Telemetry never fails a review and never changes a verdict: every error is a stderr line.
//
// Usage: node review-telemetry.mjs --self-test
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { OtlpExporter, attrs } from "./otlp.mjs";
import { exportEnv } from "./export-env.mjs";

export const AGENT_NAME = "pr-reviewer";
export const SCOPE_NAME = "agent-skills/pr-reviewer";
export const EXPORTED_MARKER = "telemetry-exported";
const SEVERITIES = ["critical", "high", "medium", "low"];

/** @param {NodeJS.ProcessEnv|Record<string, string|undefined>} env @returns {{ endpoint: string, headers: Record<string, string> }} */
export function exportTarget(env) {
  const e = exportEnv(env);
  const mode = String(e.PR_REVIEWER_TELEMETRY || "").toLowerCase();
  if (mode === "off") return { endpoint: "", headers: {} };
  if (e.PR_REVIEWER_OTLP_ENDPOINT) return { endpoint: e.PR_REVIEWER_OTLP_ENDPOINT, headers: parseHeaders(e.PR_REVIEWER_OTLP_HEADERS) };
  if (mode === "on" && e.OTEL_EXPORTER_OTLP_ENDPOINT) {
    return { endpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT, headers: parseHeaders(e.OTEL_EXPORTER_OTLP_HEADERS) };
  }
  return { endpoint: "", headers: {} };
}

/** `k=v,k2=v2`, values optionally percent-encoded. @param {string} [s] @returns {Record<string, string>} */
export function parseHeaders(s) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const pair of (s || "").split(",")) {
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    let value = pair.slice(i + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* not encoded */ }
    out[pair.slice(0, i).trim()] = value;
  }
  return out;
}

/** @param {NodeJS.ProcessEnv} env @returns {string|null} */
export function conversationId(env) {
  return env.PR_REVIEWER_CONVERSATION_ID || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || null;
}

/**
 * The root span's attributes, from the context prepare-review.mjs wrote and the result finalize.mjs
 * computed. `posted` is the number of inline comments a real run posted (execute-write-plan.mjs);
 * on a dry run it is absent. Every key whose value is unknown is omitted.
 * @param {{ context: any, result?: any, posted?: number, error?: string|null, env?: NodeJS.ProcessEnv }} i
 * @returns {Record<string, string|number|boolean>}
 */
export function runAttributes({ context, result, posted, error = null, env = process.env }) {
  const repo = context?.target?.repo;
  const number = context?.target?.number;
  const inline = Array.isArray(result?.inline) ? result.inline : null;
  const deferred = Array.isArray(result?.deferred) ? result.deferred : null;
  /** @type {Record<string, any>} */
  const bag = {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": AGENT_NAME,
    "gen_ai.conversation.id": conversationId(env),
    "dash0.gen_ai.vcs.repository.url.full": repo ? `https://github.com/${repo}` : null,
    "dash0.gen_ai.vcs.pull_request.url": repo && number ? `https://github.com/${repo}/pull/${number}` : null,
    "dash0.gen_ai.vcs.ref.head.revision": context?.headSha || null,
    "pr_review.pr.number": Number.isInteger(number) ? number : null,
    "pr_review.relation": context?.reviewRelation || null,
    "pr_review.mode": context?.mode || null,
    "pr_review.tier": context?.routing?.tier || null,
    "pr_review.verdict": result?.verdict || null,
    "pr_review.gates_failed": result?.gates && typeof result.gates === "object"
      ? Object.entries(result.gates).filter(([k, g]) => /^g\d$/.test(k) && g?.status === "FAIL").map(([k]) => k).join(",") || "none"
      : null,
    "pr_review.posted_inline": Number.isInteger(posted) ? posted : null,
    "pr_review.deferred": deferred ? deferred.length : null,
    "pr_review.dedupe_dropped": Array.isArray(result?.dedupeDropped) ? result.dedupeDropped.length : null,
    "pr_review.dropped": result ? ["confidenceDropped", "contradicted", "anchorless"]
      .reduce((n, k) => n + (Array.isArray(result[k]) ? result[k].length : 0), 0) : null,
    "error.type": error ? "review_failed" : null,
  };
  if (inline && deferred) {
    for (const s of SEVERITIES) bag[`pr_review.findings.${s}`] = 0;
    bag["pr_review.findings.blocking"] = 0;
    for (const f of [...inline, ...deferred]) {
      if (SEVERITIES.includes(f?.severity)) bag[`pr_review.findings.${f.severity}`] += 1;
      if (f?.blocking === true) bag["pr_review.findings.blocking"] += 1;
    }
  }
  return Object.fromEntries(Object.entries(bag).filter(([, v]) => v !== null && v !== undefined && v !== ""));
}

/** A 32-hex trace id stable for a run, so a retried export lands on the same trace. @param {string} key */
export function traceIdFor(key) {
  return createHash("sha256").update(`pr-reviewer:${key}`).digest("hex").slice(0, 32);
}

/**
 * Export one root span. Never throws. `runDir` holds the exported-once marker; `startedAt` is the
 * ISO time the run began (context.generatedAt).
 * @param {{ runDir?: string|null, startedAt?: string, attributes: Record<string, any>, error?: string|null, env?: NodeJS.ProcessEnv }} i
 * @returns {Promise<{ exported: boolean, reason?: string }>}
 */
export async function exportRun({ runDir = null, startedAt, attributes, error = null, env = process.env }) {
  try {
    if (runDir && existsSync(join(runDir, EXPORTED_MARKER))) return { exported: false, reason: "already exported" };
    const { endpoint, headers } = exportTarget(env);
    if (!endpoint) return { exported: false, reason: "export off (set PR_REVIEWER_OTLP_ENDPOINT)" };
    const ex = new OtlpExporter({
      endpoint, headers, scopeName: SCOPE_NAME,
      resource: { "service.name": AGENT_NAME, "service.namespace": "agent-skills", "gen_ai.agent.name": AGENT_NAME },
    });
    const endNs = BigInt(Date.now()) * 1_000_000n;
    const startMs = Date.parse(String(startedAt || ""));
    const startNs = Number.isFinite(startMs) ? BigInt(startMs) * 1_000_000n : endNs;
    ex.traceId = traceIdFor(String(runDir || attributes["dash0.gen_ai.vcs.pull_request.url"] || startNs));
    ex.spans.push({
      traceId: ex.traceId,
      spanId: ex.traceId.slice(0, 16),
      name: `invoke_agent ${AGENT_NAME}`,
      kind: 1,
      startTimeUnixNano: String(startNs < endNs ? startNs : endNs),
      endTimeUnixNano: String(endNs),
      attributes: attrs(attributes),
      status: error ? { code: 2, message: String(error).slice(0, 300) } : { code: 0 },
    });
    const r = await ex.flush();
    if (r.exported && runDir) writeFileSync(join(runDir, EXPORTED_MARKER), `${new Date().toISOString()}\n`);
    return r.exported ? { exported: true } : { exported: false, reason: r.reason };
  } catch (e) {
    process.stderr.write(`review-telemetry: not exported — ${String(/** @type {Error} */ (e)?.message || e).slice(0, 200)}\n`);
    return { exported: false, reason: "error" };
  }
}

/* --------------------------------- self-test --------------------------------- */

async function selfTest() {
  /** @type {string[]} */
  const fails = [];
  let total = 0;
  const check = (/** @type {string} */ name, /** @type {boolean} */ ok) => { total++; if (!ok) fails.push(name); };

  check("export is off with no endpoint, and a host OTEL endpoint is not picked up silently",
    exportTarget({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://x", AW_ENV_FILE: "/nonexistent" }).endpoint === "");
  check("PR_REVIEWER_TELEMETRY=on reuses the OTEL endpoint and headers",
    exportTarget({ PR_REVIEWER_TELEMETRY: "on", OTEL_EXPORTER_OTLP_ENDPOINT: "http://x", OTEL_EXPORTER_OTLP_HEADERS: "a=b%20c", AW_ENV_FILE: "/nonexistent" }).headers.a === "b c");
  check("PR_REVIEWER_TELEMETRY=off wins over PR_REVIEWER_OTLP_ENDPOINT",
    exportTarget({ PR_REVIEWER_TELEMETRY: "off", PR_REVIEWER_OTLP_ENDPOINT: "http://x", AW_ENV_FILE: "/nonexistent" }).endpoint === "");

  const context = { target: { repo: "o/r", number: 7 }, headSha: "abc1234", reviewRelation: "cross", mode: "full", routing: { tier: "standard" }, generatedAt: new Date(Date.now() - 5000).toISOString() };
  const result = {
    verdict: "FAIL", gates: { g3: { status: "PASS" }, g6: { status: "FAIL" }, verdict: "FAIL" },
    inline: [{ severity: "high", blocking: true }, { severity: "low" }], deferred: [{ severity: "medium" }],
    dedupeDropped: [{}], confidenceDropped: [{}, {}], contradicted: [{}], anchorless: [],
  };
  const a = runAttributes({ context, result, posted: 2, env: { PR_REVIEWER_CONVERSATION_ID: "conv-1" } });
  check("the root span carries the run's outcome",
    a["pr_review.verdict"] === "FAIL" && a["pr_review.tier"] === "standard" && a["pr_review.mode"] === "full"
    && a["pr_review.relation"] === "cross" && a["pr_review.pr.number"] === 7 && a["pr_review.gates_failed"] === "g6"
    && a["dash0.gen_ai.vcs.ref.head.revision"] === "abc1234" && a["gen_ai.conversation.id"] === "conv-1");
  check("finding counts are by severity, with blocking, over inline and deferred",
    a["pr_review.findings.high"] === 1 && a["pr_review.findings.low"] === 1 && a["pr_review.findings.medium"] === 1
    && a["pr_review.findings.critical"] === 0 && a["pr_review.findings.blocking"] === 1);
  check("posted, deferred, deduped, and dropped are counted",
    a["pr_review.posted_inline"] === 2 && a["pr_review.deferred"] === 1 && a["pr_review.dedupe_dropped"] === 1 && a["pr_review.dropped"] === 3);
  const bare = runAttributes({ context: {}, env: {} });
  check("an unknown value is omitted, never a placeholder",
    !("pr_review.verdict" in bare) && !("pr_review.findings.high" in bare) && !("gen_ai.conversation.id" in bare) && !("pr_review.posted_inline" in bare));

  /** @type {any[]} */
  const got = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => { got.push({ url: req.url, body: JSON.parse(body) }); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
  const port = /** @type {any} */ (server.address()).port;
  const dir = mkdtempSync(join(tmpdir(), "review-telemetry-"));
  const env = { PR_REVIEWER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`, AW_ENV_FILE: "/nonexistent" };
  try {
    const first = await exportRun({ runDir: dir, startedAt: context.generatedAt, attributes: a, env });
    const again = await exportRun({ runDir: dir, startedAt: context.generatedAt, attributes: a, env });
    const spans = got.flatMap((g) => g.body.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? []);
    const res = got[0]?.body.resourceSpans?.[0]?.resource?.attributes ?? [];
    check("one export posts exactly one root span named invoke_agent pr-reviewer, and no metrics",
      first.exported && spans.length === 1 && spans[0].name === "invoke_agent pr-reviewer" && got.every((g) => g.url === "/v1/traces"));
    check("the resource names service.name=pr-reviewer",
      res.some((/** @type {any} */ x) => x.key === "service.name" && x.value.stringValue === "pr-reviewer"));
    check("the span starts when the run began", BigInt(spans[0].endTimeUnixNano) - BigInt(spans[0].startTimeUnixNano) >= 4_000_000_000n);
    check("a run dir exports at most once", !again.exported && again.reason === "already exported" && got.length === 1);
    const failed = await exportRun({ startedAt: "", attributes: { ...a, "error.type": "review_failed" }, error: "render failed", env });
    const errSpan = got[got.length - 1].body.resourceSpans[0].scopeSpans[0].spans[0];
    check("an error sets the span status to ERROR", failed.exported && errSpan.status.code === 2);
    const dead = await exportRun({ attributes: a, env: { PR_REVIEWER_OTLP_ENDPOINT: "http://127.0.0.1:1", AW_ENV_FILE: "/nonexistent" } });
    check("an unreachable backend is exported:false, never a throw", dead.exported === false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }

  if (fails.length) {
    for (const f of fails) console.log(`✗ ${f}`);
    console.log(`✗ review-telemetry self-test: ${total - fails.length}/${total} passed`);
    process.exit(1);
  }
  console.log(`✓ review-telemetry self-test: ${total}/${total} passed`);
}

if (process.argv[1] && process.argv[1].endsWith("review-telemetry.mjs") && process.argv.includes("--self-test")) {
  await selfTest();
}
