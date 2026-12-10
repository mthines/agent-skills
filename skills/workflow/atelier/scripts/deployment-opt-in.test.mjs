import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate, diffStats } from "./merge-gate.mjs";
import { verify } from "./verify-deploy.mjs";

assert.ok(process.argv.slice(2).every((arg) => arg === "--self-test"), "Usage: node deployment-opt-in.test.mjs [--self-test]");

const dir = mkdtempSync(join(tmpdir(), "atelier-deployment-opt-in-"));
const configDir = join(dir, ".agents", "aw");
mkdirSync(configDir, { recursive: true });
const config = (value) => writeFileSync(join(configDir, "atelier.yml"), `version: 1\nstages:\n  deliver:\n    verify: ${value}\n`);
const body = "<!-- atelier:no-flag — copy: a plain revert restores the label -->";
const files = ["src/components/Header.tsx"];
const stats = diffStats([{ path: files[0], changeType: "MODIFIED", additions: 1, deletions: 1 }]);
const contract = '<!-- deployment-verify:v1 -->\n```json\n{"service":"api","root_spans":["GET /x"]}\n```\n<!-- /deployment-verify:v1 -->';
const green = { state: "green", head: "a".repeat(40), reason: "tests passed" };
try {
  writeFileSync(join(configDir, "release.yml"), "environments:\n  production:\n    url: https://example.test\n    deploy:\n      detect: { attribute: service.version, equals: merge_sha }\nflags:\n  providers: []\n");
  let result = await gate({ files, stats, body, repoDir: dir });
  assert.equal(result.hosted, true);
  assert.equal(result.decision, "pass", result.reason);
  let calls = 0;
  result = await verify({ pr: 5, repoDir: dir, gh: () => { calls++; throw new Error("must not read PR"); }, tick: () => { calls++; throw new Error("must not run controller"); } });
  assert.equal(result.decision, "skipped");
  assert.match(result.reason, /not enabled/);
  assert.equal(calls, 0);
  config(false);
  assert.equal((await gate({ files, stats, body, repoDir: dir })).decision, "pass");
  assert.equal((await gate({ files, stats, body, repoDir: dir, ci: { ...green, state: "red" } })).refused_by, "ci");
  writeFileSync(join(configDir, "environments.yml"), "environments:\n  local:\n    url: http://localhost:3000\n");
  assert.equal((await gate({ files, stats, body, repoDir: dir, ci: green, comments: [] })).refused_by, "proof");
  const irreversible = await gate({ files: ["migrations/2026_drop.sql"], body, repoDir: dir });
  assert.equal(irreversible.decision, "refuse");
  assert.equal(irreversible.door.activation === "automatic", false);
  const flagged = '<!-- deployment-verify:v1 -->\n```json\n{"service":"api","root_spans":["GET /x"],"flag":{"key":"privateCard","provider":"posthog"},"cohort":{"attribute":"flag","test":"true","control":"false","on":"root"},"reversibility":"flag"}\n```\n<!-- /deployment-verify:v1 -->';
  writeFileSync(join(configDir, "release.yml"), "environments:\n  production:\n    url: https://example.test\n    deploy:\n      detect: { attribute: service.version, equals: merge_sha }\nflags:\n  providers:\n    - name: posthog\n");
  result = await gate({ files, stats, body: flagged, repoDir: dir, ci: green });
  assert.equal(result.refused_by, "ci");
  assert.match(result.reason, /containment/);
  assert.equal(result.door.activation, "human");
  const unapproved = await gate({ files: ["migrations/2026_drop.sql"], body: flagged, repoDir: dir, ci: green });
  assert.equal(unapproved.decision, "refuse");
  assert.equal(unapproved.door.merge, "human-required");
  config(true);
  result = await gate({ files, stats, body, repoDir: dir });
  assert.equal(result.decision, "refuse");
  assert.match(result.reason, /before\/after contract/);
  const gh = () => JSON.stringify({ body: contract, mergedAt: "2026-12-10T10:00:00Z" });
  for (const [status, decision] of [["PASS", "proceed"], ["INCONCLUSIVE", "hold"], ["ESCALATE", "failed"]]) {
    result = await verify({ pr: 5, repoDir: dir, gh, tick: () => ({ status: 0, stdout: `deployment-verify #5: ${status} — fixture\n` }) });
    assert.equal(result.decision, decision);
  }
  config('"false"');
  await assert.rejects(gate({ files, stats, body, repoDir: dir }), /verify/);
  await assert.rejects(verify({ pr: 5, repoDir: dir, gh }), /verify/);
  console.log("deployment opt-in: default skip, explicit opt-in, fail-closed controls and retained gates pass");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
