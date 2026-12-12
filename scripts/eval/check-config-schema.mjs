#!/usr/bin/env node
// The L1 G140 checks for one schema, for use while writing it:
//   node scripts/eval/check-config-schema.mjs <schema path> [<yml file> …]
// With no yml files, it checks every yml under skills/ whose yaml-language-server header names this schema.
// A witness manifest (verify.schema.json) for a built-in driver also has its `config` checked against that driver's schema, as G140 does.
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { CONFIG_SCHEMAS, RAW_BASE } from "./config-schemas.mjs";
import { missingDescriptions, unsupportedKeywords, validate } from "./json-schema-lite.mjs";
import { REPO_ROOT, walk } from "./lib.mjs";
import { parseYaml } from "../../skills/testing/deployment-verify/scripts/yaml-lite.mjs";

// A built-in witness keeps its settings under `config:`; each has its own schema.
const BUILTIN_CONFIG = { ui: ".agents/aw/ui.yml", telemetry: ".agents/aw/telemetry.yml" };

const [schemaArg, ...ymlArgs] = process.argv.slice(2);
if (!schemaArg) { console.error("usage: check-config-schema.mjs <schema path> [<yml file> …]"); process.exit(2); }
const schemaPath = relative(REPO_ROOT, resolve(schemaArg));
const problems = [];
const schema = JSON.parse(readFileSync(join(REPO_ROOT, schemaPath), "utf8"));
const file = Object.entries(CONFIG_SCHEMAS).find(([, p]) => p === schemaPath)?.[0];
if (!file) problems.push(`${schemaPath} is not in scripts/eval/config-schemas.mjs`);
if (schema.$schema !== "https://json-schema.org/draft/2020-12/schema") problems.push("$schema must be draft 2020-12");
if (schema.$id !== RAW_BASE + schemaPath) problems.push(`$id must be ${RAW_BASE + schemaPath}`);
if (file && !String(schema.title).includes(file.replace(/^~\//, ""))) problems.push(`title must name ${file.replace(/^~\//, "")}`);
for (const p of missingDescriptions(schema)) problems.push(`no description: ${p}`);
for (const k of unsupportedKeywords(schema)) problems.push(`unsupported keyword: ${k}`);

const headerOf = (text) => text.split("\n").slice(0, 5).join("\n").match(/^#\s*yaml-language-server:\s*\$schema=(\S+)/m)?.[1];
const ymls = ymlArgs.length
  ? ymlArgs.map((a) => resolve(a))
  : walk(join(REPO_ROOT, "skills"), "").filter((p) => /\.ya?ml$/.test(p) && headerOf(readFileSync(p, "utf8")) === schema.$id);
if (!ymls.length) problems.push("no template or example carries this schema's yaml-language-server header");
for (const y of ymls) {
  const name = relative(REPO_ROOT, y);
  let doc;
  try { doc = parseYaml(readFileSync(y, "utf8")) ?? {}; } catch (e) { problems.push(`${name}: ${e.message}`); continue; }
  for (const e of validate(schema, doc)) problems.push(`${name}: ${e}`);
  const builtin = BUILTIN_CONFIG[doc.driver];
  if (file?.endsWith("verify/<name>/verify.yml") && builtin && doc.config && typeof doc.config === "object") {
    const builtinPath = CONFIG_SCHEMAS[builtin];
    for (const e of validate(JSON.parse(readFileSync(join(REPO_ROOT, builtinPath), "utf8")), doc.config)) problems.push(`${name}: config: ${e} (${builtinPath})`);
  }
}
console.log(problems.length ? problems.map((p) => `✗ ${p}`).join("\n") : `✓ ${schemaPath}: ${ymls.length} file(s) valid`);
process.exit(problems.length ? 1 : 0);
