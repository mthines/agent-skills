import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRecord, beginRun, finishRun, markFriction } from "./telemetry.mjs";

const dir = mkdtempSync(join(tmpdir(), "atelier-resume-"));
const received = [];
let status = 200;
const server = createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	received.push(JSON.parse(body));
	res.statusCode = status;
	res.end("{}");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const env = { ATELIER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}` };
const attr = (s, key) => s.attributes.find((x) => x.key === key)?.value.stringValue;
const limit = 1800_000_000_000n;
let end = 1700000000000000000n;
async function attempt(gap, outcome, conversation = "A", pr = 7, smoke = false) {
	const ns = end + gap;
	const id = await beginRun(dir, { conversation, repo: "acme/app", smoke }, { ns }, env);
	appendRecord(dir, { t: "stage", name: "ready", ns });
	appendRecord(dir, { t: "facts", pr: String(pr), ns });
	end = ns + 1000000000n;
	let summary = await finishRun(dir, { outcome, ns: end }, env);
	if (status === 503) {
		assert.equal(summary.exported, false);
		received.length = 0;
		status = 200;
		const retry = await finishRun(dir, {}, env);
		assert.equal(retry.trace_id, summary.trace_id);
		assert.equal(retry.workflow_id, summary.workflow_id);
		summary = retry;
	}
	assert.equal(summary.exported, true);
	const spans = received.find((p) => p.resourceSpans).resourceSpans[0].scopeSpans[0].spans;
	const metrics = received.find((p) => p.resourceMetrics).resourceMetrics[0];
	received.length = 0;
	const root = spans.find((s) => s.name === "atelier.run");
	assert.equal(summary.trace_id, root.traceId);
	assert.equal(summary.active_s, 1);
	assert.equal(attr(root, "atelier.run.id"), id);
	const workflow = attr(root, "atelier.workflow.id");
	assert.ok(workflow);
	assert.ok(spans.every((s) => s.traceId === root.traceId && attr(s, "atelier.workflow.id") === workflow));
	return { ...root, workflow, instance: attr(metrics.resource, "service.instance.id") };
}

try {
	const first = await attempt(0n, "held");
	for (const other of [await attempt(1n, "held", "B"), await attempt(1n, "held", "A", 8), await attempt(1n, "held", "A", 7, true)]) {
		assert.notEqual(other.workflow, first.workflow);
		assert.ok(!other.parentSpanId && !other.links?.length);
	}
	const second = await attempt(limit - 3000000003n, "awaiting_go");
	assert.equal(second.traceId, first.traceId);
	assert.equal(second.parentSpanId, first.spanId);
	assert.notEqual(second.instance, first.instance);
	status = 503;
	const third = await attempt(limit + 1n, "held");
	assert.notEqual(third.traceId, second.traceId);
	assert.ok(!third.parentSpanId);
	assert.deepEqual(third.links, [{ traceId: second.traceId, spanId: second.spanId }]);
	status = 503;
	const last = await attempt(0n, "merged");
	assert.equal(last.parentSpanId, third.spanId);
	assert.equal(last.traceId, third.traceId);
	assert.equal(last.workflow, first.workflow);
	const next = await attempt(0n, "held");
	assert.notEqual(next.workflow, first.workflow);
	const overlap = await attempt(-1n, "held");
	assert.notEqual(overlap.workflow, next.workflow);
	assert.notEqual(overlap.traceId, next.traceId);
	assert.ok(!overlap.parentSpanId && !overlap.links?.length);
	assert.notEqual((await attempt(0n, "held", "")).workflow, (await attempt(0n, "held", "")).workflow);

	// A rejected Build can be the only command naming the PR before the next preflight.
	await beginRun(dir, { conversation: "A", repo: "acme/app" }, { ns: end }, env);
	await markFriction({ runDir: dir, pr: "7", kind: "mismatch", code: "wrong_category" }, env);
	await beginRun(dir, {}, {}, env);
	const spans = received.flatMap((p) => p.resourceSpans?.[0].scopeSpans[0].spans ?? []);
	const friction = spans.find((s) => s.name === "atelier.build.friction");
	const abandoned = spans.find((s) => s.name === "atelier.run");
	assert.equal(friction.parentSpanId, abandoned.spanId);
	assert.equal(friction.traceId, abandoned.traceId);
	assert.equal(abandoned.traceId, overlap.traceId);
} finally {
	server.close();
	rmSync(dir, { recursive: true, force: true });
}
