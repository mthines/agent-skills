import assert from "node:assert/strict";
import { test } from "node:test";
import { scanGate4 } from "./gate4-scan.mjs";
import { domainRules } from "./validate-judgments.mjs";
import { gate4 } from "./finalize/gates.mjs";

function secrets(line, filename = "src/fixture.test.ts") {
  return scanGate4([{ filename, patch: `@@ -0,0 +1 @@\n+${line}\n` }])
    .filter((candidate) => candidate.category === "secret");
}

test("explicit synthetic placeholder assignments do not become secret findings", () => {
  for (const value of ["synthetic-private-card-39c27ee6", "synthetic-private-replacement-94a6", "synthetic-do-not-record-39c27ee6"]) {
    assert.deepEqual(secrets(`const secret = "${value}";`), []);
  }
});

test("credential formats and ambiguous values remain blocking in code, tests, and prose", () => {
  const credentials = ["sk-" + "Ab3dE4fG5hI6jK7lM8nO", "AKIA" + "1234567890ABCDEF", "ghp_" + "Ab3dE4fG5hI6jK7lM8nO"];
  for (const filename of ["src/config.ts", "src/fixture.test.ts", "docs/setup.md"]) {
    for (const value of [...credentials, "hunter2hunter2hunter2", "synthetic-" + "a".repeat(32)]) {
      const found = secrets(`const secret = "${value}";`, filename);
      assert.equal(found.length, 1, `${filename}: ${value}`);
      const dispositions = found.map((candidate) => ({ ...candidate, disposition: "confirm", reason: "credential" }));
      assert.equal(gate4({ precandidate_dispositions: dispositions }).status, "FAIL");
      const errors = [];
      domainRules({ gates: { gate4: { precandidate_dispositions: dispositions.map((d) => ({ ...d, disposition: "exempt" })) } } }, errors);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /secret.*never.*exempt/);
    }
    for (const value of credentials) {
      assert.equal(secrets(`const secret = "synthetic-private-card-39c27ee6"; const token = "${value}";`, filename).length, 1);
      assert.equal(secrets(`const token = "${value}"; const secret = "synthetic-private-card-39c27ee6";`, filename).length, 1);
      assert.equal(secrets(`const secret = "synthetic-${value}";`, filename).length, 1);
    }
  }
});
