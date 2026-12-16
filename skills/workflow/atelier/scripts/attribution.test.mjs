import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const mode = process.argv.includes("--self-test") ? "both" : process.argv[2];
const dir = mkdtempSync(join(tmpdir(), "atelier-attribution-"));
const received = [];
const server = createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	received.push(JSON.parse(body));
	res.end("{}");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
	const head = "a".repeat(40);
	writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  *viewer*login*) echo operator ;;
  'pr view '*) echo opener ;;
  *commits/${head}*) echo contributor ;;
  *) exit 1 ;;
esac\n`, { mode: 0o755 });
	const env = { HOME: dir, PATH: `${dir}:${process.env.PATH}`, AW_ENV_FILE: "off", ATELIER_RUN_DIR: dir, ATELIER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}` };
	const run = (file, ...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], { env });
	if (mode !== "isolation") {
		const body = join(dir, "empty.md");
		writeFileSync(body, "");
		for (const sha of [head, "b".repeat(40)]) {
			if (sha !== head) {
				// The first hold ended its run. Resume an open run that still knows the old head.
				const ns = String(BigInt(Date.now()) * 1000000n - 1000000000n);
				const active = { t: "run", run_id: "changed-head", facts: { head_sha: head, contributor: "contributor" }, ns };
				const built = { t: "decision", stage: "build", decision: "proceed", sha: head, ns };
				writeFileSync(join(dir, "telemetry.jsonl"), `${JSON.stringify(active)}\n${JSON.stringify(built)}\n`);
			}
			await run("state.mjs", "--record", "--stage", "build", "--decision", "hold", "--kind", "policy", "--reason", "policy", "--pr", "https://github.com/acme/app/pull/7", "--body-file", body, "--head", sha);
			const spans = received.flatMap((p) => p.resourceSpans?.[0].scopeSpans[0].spans ?? []);
			const root = spans.find((s) => s.name === "atelier.run");
			const attrs = Object.fromEntries(root.attributes.map(({ key, value }) => [key, value.stringValue]));
			assert.equal(attrs["atelier.run.operator"], "operator");
			assert.equal(attrs["atelier.pr.author"], "opener");
			assert.equal(attrs["atelier.commit.author"], sha === head ? "contributor" : undefined);
			const build = spans.find((s) => s.name === "atelier.stage build");
			assert.equal(build.attributes.find((a) => a.key === "atelier.commit.author")?.value.stringValue, "contributor");
			received.length = 0;
		}
	}
	if (mode !== "identities") {
		const ledger = join(dir, "telemetry.jsonl");
		const active = '{"t":"run","run_id":"parent","facts":{},"ns":"1000000"}\n';
		writeFileSync(ledger, active);
		await run("approval-resume.test.mjs", "--self-test");
		assert.equal(received.length, 0);
		assert.equal(readFileSync(ledger, "utf8"), active);
	}
} finally {
	server.close();
	rmSync(dir, { recursive: true, force: true });
}
