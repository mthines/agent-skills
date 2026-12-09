import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observe } from "./friction.mjs";

const dir = mkdtempSync(join(tmpdir(), "atelier-friction-"));
const pr = "https://github.com/acme/ui/pull/42";
const seen = (kind, fields = {}, url = pr) => observe(dir, url, { run: "initial", kind, ...fields });
try {
	const { open } = seen("blocked", { cause: "missing_contract" });
	assert.equal(seen("blocked", { cause: "proof" }).action, null);
	assert.equal(seen("passed", {}, pr + "0").action, null);
	assert.equal(seen("mismatch", { code: "wrong_category" }).open.id, open.id);
	assert.equal(seen("handoff", { impediment: "budget_exhausted" }).open.cause, "missing_contract");
	assert.equal(seen("handoff", { impediment: "budget_exhausted" }).action, null);
	const resolved = seen("passed", { run: "resumed" });
	assert.equal(resolved.closed.id, open.id);
	assert.equal(resolved.outcome, "after_handoff");
	assert.equal(seen("passed").action, null);
	assert.notEqual(seen("blocked", { cause: "proof" }).open.id, open.id);
	assert.equal(seen("passed").outcome, "autonomous");
	seen("blocked", { cause: "proof" });
	assert.equal(seen("passed", { run: "resumed" }).outcome, "resumed_unknown");
	console.log("PASS: retries, separate PRs, budget handoffs, resumed and autonomous recovery");
	const { spec } = JSON.parse(readFileSync(new URL("../dashboards/atelier.json", import.meta.url)));
	const layout = spec.layouts.find((l) => l.spec.display.title === "Build recovery");
	assert.equal(layout.spec.items.length, 6);
	for (const item of layout.spec.items) {
		const key = item.content.$ref.split("/").pop();
		assert.match(spec.panels[key].spec.queries[0].spec.plugin.spec.query, /atelier\.friction\./);
	}
	console.log("PASS: six Build recovery panels query the friction series");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
