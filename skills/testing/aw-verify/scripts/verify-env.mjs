#!/usr/bin/env node
// verify-env.mjs — which environment proves this diff, and when: the `verify:` block in `config` of `.agents/aw/verify/ui/verify.yml` (legacy fallback: `.agents/aw/ui.yml`).
//
//   verify:
//     rules:                     # ordered; the first rule whose paths cover EVERY changed file wins
//       - { paths: ['apps/web/**'], env: preview, when: after-pr }
//       - { paths: ['docs/**', '**/*.md'], env: checks }
//     default: { env: checks }   # no rule matched, or no rules; `when` optional
//
// env: preview | local | checks.  when: before-pr | after-pr; default after-pr for preview (it needs the PR's
// deployment), before-pr otherwise. Globs: **, *, ? only — no braces; a directory is `dir/**`, never bare `dir`.
// No `verify:` block → `VERIFY_ENV: none`. `env: checks` means the sealed test commands prove the change.
// A `verify:` block whose rules match nothing and that has no `default` → `none` as well.
//
// INPUTS: --changed-file <path> (repeat; intent.mjs's spelling) | --files "a,b" | --pr <n|url> (gh pr diff) | --base <ref> [--head <ref>] | stdin (newline list);
//         an unknown flag is an error, never ignored, so a typo cannot answer for an empty diff;
//         --ui-yml <path> (default: `config` of .agents/aw/verify/ui/verify.yml, else the legacy .agents/aw/ui.yml) or --verify-json '<json of the verify block>'.
//         --runtime <yes|no> [--environments-yml <path>, default .agents/aw/environments.yml]
//         adds the run aw-verify takes (chooseRun below); --runtime is whether intent.mjs --check named any
//         criterion that needs a runtime (proof: ui, api, telemetry, or custom <name>).
// OUTPUT: a JSON object, then `VERIFY_ENV: <env|none> [<when>]`; with --runtime, a last line
//         `VERIFY_RUN: <none|local|preview|blocked> <before-pr|after-pr>`. Exit 0 with an answer, 2 on an error
//         (bad args, an unknown env or when, git failure). Read the last line, never the exit code.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./lib/yaml-lite.mjs";
import { effectiveConfig } from "./custom-verify.mjs";

export const ENVS = ["preview", "local", "checks"];
export const WHENS = ["before-pr", "after-pr"];

// Minimal glob → RegExp: ** crosses segments, * and ? stay inside one.
export function globToRe(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") { re += "(?:.*/)?"; i++; if (glob[i + 1] === "/") i++; else re += ".*"; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (".+^${}()|[]\\".includes(c)) re += "\\" + c;
    else re += c;
  }
  return new RegExp("^" + re + "$");
}
const covered = (file, globs) => globs.some((g) => globToRe(g).test(file));

function validate(where, env, when) {
  if (!ENVS.includes(env)) throw new Error(`${where}: env "${env}" is not one of ${ENVS.join(", ")}`);
  if (when != null && !WHENS.includes(when)) throw new Error(`${where}: when "${when}" is not one of ${WHENS.join(", ")}`);
}

const defaultWhen = (env) => (env === "preview" ? "after-pr" : "before-pr");
const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]).map(String);

export function chooseEnv(files, verify) {
  const changed = files.map((f) => f.trim().replace(/^\.\//, "")).filter(Boolean);
  if (verify == null) return { env: "none", when: null, source: "no verify block", files: changed.length };
  const rules = verify.rules ?? [];
  if (!Array.isArray(rules)) throw new Error("verify.rules must be a list");
  rules.forEach((r, n) => {
    if (!asList(r?.paths).length) throw new Error(`verify.rules[${n}] has no paths; a fallback goes in verify.default`);
    validate(`verify.rules[${n}]`, r.env, r.when);
  });
  const def = typeof verify.default === "string" ? { env: verify.default } : verify.default;
  if (def != null) validate("verify.default", def.env, def.when);

  if (changed.length) {
    for (const [n, r] of rules.entries()) {
      if (changed.every((f) => covered(f, asList(r.paths)))) {
        return { env: r.env, when: r.when ?? defaultWhen(r.env), source: `rule ${n + 1}`, paths: asList(r.paths), files: changed.length };
      }
    }
  }
  if (def) return { env: def.env, when: def.when ?? defaultWhen(def.env), source: changed.length ? "default (no rule covers every file)" : "default (empty diff)", files: changed.length };
  return { env: "none", when: null, source: "no rule matched and no default", files: changed.length };
}

export const line = (r) => `VERIFY_ENV: ${r.env}${r.when ? ` ${r.when}` : ""}`;

// The aw-verify run for a chosen env. With no runtime criterion, the sealed test commands prove the change
// (intent.mjs --run) and aw-verify does not run. A runtime criterion needs a stack: a path rule of `checks` or no
// rule still runs the local stack, and with no environments.yml the run is blocked, never downgraded.
export function chooseRun({ env, when }, { runtime, hasEnvironments }) {
  if (runtime !== true && runtime !== false) throw new Error("--runtime yes|no is required");
  const run = (r, w, why) => ({ run: r, when: w, why });
  if (!runtime) return run("none", "before-pr", "no criterion needs a running app: the sealed test commands prove it");
  if (!hasEnvironments) return run("blocked", "before-pr", "a criterion needs a running app and there is no environments.yml: run /aw-verify setup");
  if (env === "preview") return run("preview", "after-pr", "a preview exists only once the PR does");
  if (env === "local") return run("local", when ?? "before-pr", "the path rule says local");
  return run("local", "before-pr", "a criterion needs a running app");
}

export const runLine = (r) => `VERIFY_RUN: ${r.run} ${r.when}`;

const FLAGS = ["files", "changed-file", "pr", "base", "head", "ui-yml", "verify-json", "runtime", "environments-yml", "self-test"];

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) a[t.slice(2)] = true;
    // --changed-file repeats, as intent.mjs's does, so both scripts take the same changed-file arguments.
    else if (t === "--changed-file") { (a["changed-file"] ??= []).push(next); i++; }
    else { a[t.slice(2)] = next; i++; }
  }
  return a;
}

export function resolveFiles(a) {
  if (Array.isArray(a["changed-file"])) return a["changed-file"];
  if (typeof a.files === "string") return a.files.split(/[,\n]/);
  if (typeof a.pr === "string") return execFileSync("gh", ["pr", "diff", a.pr, "--name-only"], { encoding: "utf8" }).split("\n");
  if (typeof a.base === "string") {
    const head = typeof a.head === "string" ? a.head : "HEAD";
    return execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", `${a.base}...${head}`], { encoding: "utf8" }).split("\0");
  }
  if (!process.stdin.isTTY) { try { return readFileSync(0, "utf8").split("\n"); } catch { return []; } }
  return [];
}

// --ui-yml names the file outright; otherwise the ui witness's settings: verify/ui/verify.yml `config`, else .agents/aw/ui.yml.
export function resolveVerify(a, root = ".") {
  if (typeof a["verify-json"] === "string") return JSON.parse(a["verify-json"]);
  if (typeof a["ui-yml"] === "string") return existsSync(a["ui-yml"]) ? parseYaml(readFileSync(a["ui-yml"], "utf8"))?.verify ?? null : null;
  return effectiveConfig(root, "ui")?.verify ?? null;
}

function selfTest() {
  let pass = 0, fail = 0;
  const t = (name, cond) => { if (cond) pass++; else { fail++; console.error(`FAIL ${name}`); } };
  const throws = (fn) => { try { fn(); return false; } catch { return true; } };
  const V = parseYaml([
    "verify:",
    "  rules:",
    "    - paths: ['apps/web/**']",
    "      env: preview",
    "      when: after-pr",
    "    - paths: ['docs/**', '**/*.md']",
    "      env: checks",
    "  default: { env: local }",
  ].join("\n")).verify;

  t("every file under rule 1 → preview after-pr", line(chooseEnv(["apps/web/a.tsx", "apps/web/lib/b.ts"], V)) === "VERIFY_ENV: preview after-pr");
  t("the matching rule is named", chooseEnv(["apps/web/a.tsx"], V).source === "rule 1");
  t("one file outside rule 1 falls through to rule 2 only if rule 2 covers all", line(chooseEnv(["docs/a.md", "README.md"], V)) === "VERIFY_ENV: checks before-pr");
  t("files spanning two rules → default", line(chooseEnv(["apps/web/a.tsx", "docs/a.md"], V)) === "VERIFY_ENV: local before-pr");
  t("first rule wins when two cover the diff", line(chooseEnv(["apps/web/README.md"], V)) === "VERIFY_ENV: preview after-pr");
  t("empty diff → default", chooseEnv([], V).source === "default (empty diff)");
  t("no verify block → none", line(chooseEnv(["apps/web/a.tsx"], null)) === "VERIFY_ENV: none");
  t("default only, no rules, no paths", line(chooseEnv(["x.go"], { default: { env: "preview", when: "after-pr" } })) === "VERIFY_ENV: preview after-pr");
  t("default as a bare string", line(chooseEnv(["x.go"], { default: "checks" })) === "VERIFY_ENV: checks before-pr");
  t("rules with no match and no default → none", line(chooseEnv(["x.go"], { rules: [{ paths: ["web/**"], env: "preview" }] })) === "VERIFY_ENV: none");
  t("a leading ./ is ignored", chooseEnv(["./apps/web/a.tsx"], V).source === "rule 1");
  t("preview with no when runs after the PR", line(chooseEnv(["x.go"], { default: "preview" })) === "VERIFY_ENV: preview after-pr");
  t("--changed-file repeats and reads like --files", JSON.stringify(resolveFiles(parseArgs(["--changed-file", "a.tsx", "--changed-file", "b.ts"]))) === JSON.stringify(["a.tsx", "b.ts"]));
  t("an unknown env is an error", throws(() => chooseEnv(["a"], { default: { env: "staging" } })));
  t("an unknown when is an error", throws(() => chooseEnv(["a"], { rules: [{ paths: ["a"], env: "local", when: "later" }] })));
  t("a rule without paths is an error", throws(() => chooseEnv(["a"], { rules: [{ env: "local" }] })));
  t("** matches zero segments", globToRe("apps/**/x.ts").test("apps/x.ts") && globToRe("**/*.md").test("README.md"));
  t("* stays in one segment", !globToRe("apps/*.ts").test("apps/a/b.ts"));
  t("a glob does not match a sibling prefix", !globToRe("apps/web/**").test("apps/website/a.ts"));

  const R = (env, when, runtime, hasEnvironments = true) => runLine(chooseRun({ env, when }, { runtime, hasEnvironments }));
  t("no runtime criterion → no aw-verify run, whatever the rule says", R("preview", "after-pr", false) === "VERIFY_RUN: none before-pr" && R("local", null, false, false) === "VERIFY_RUN: none before-pr");
  t("runtime, local rule → local run", R("local", "before-pr", true) === "VERIFY_RUN: local before-pr");
  t("runtime, local after-pr keeps its when", R("local", "after-pr", true) === "VERIFY_RUN: local after-pr");
  t("runtime, preview rule → preview after the PR", R("preview", "before-pr", true) === "VERIFY_RUN: preview after-pr");
  t("✗ runtime, a checks rule still runs the stack", R("checks", "before-pr", true) === "VERIFY_RUN: local before-pr");
  t("runtime, no rule → local", R("none", null, true) === "VERIFY_RUN: local before-pr");
  t("✗ runtime with no environments.yml is blocked, never downgraded", R("local", null, true, false) === "VERIFY_RUN: blocked before-pr");
  t("--runtime is required", throws(() => R("local", null, undefined)));

  {
    // The same `verify:` block answers the same from ui.yml and from the ui witness's manifest; the manifest wins.
    const dir = mkdtempSync(join(tmpdir(), "verify-env-"));
    try {
      const put = (rel, text) => { const f = join(dir, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
      const block = "  verify:\n    rules:\n      - { paths: ['apps/web/**'], env: preview }\n    default: { env: local }\n";
      put(".agents/aw/ui.yml", `version: 1\n${block.replace(/^  /gm, "")}`);
      const viaAlias = line(chooseEnv(["apps/web/a.tsx"], resolveVerify({}, dir)));
      rmSync(join(dir, ".agents/aw/ui.yml"));
      put(".agents/aw/verify/ui/verify.yml", `version: 1\ndriver: ui\nconfig:\n${block}`);
      const viaManifest = line(chooseEnv(["apps/web/a.tsx"], resolveVerify({}, dir)));
      t("ui.yml and verify/ui/verify.yml route a diff the same way", viaAlias === "VERIFY_ENV: preview after-pr" && viaManifest === viaAlias, `${viaAlias} / ${viaManifest}`);
      put(".agents/aw/ui.yml", "version: 1\nverify:\n  default: { env: checks }\n");
      t("the manifest wins when both exist", line(chooseEnv(["x.go"], resolveVerify({}, dir))) === "VERIFY_ENV: local before-pr");
      t("--ui-yml still names the file outright", resolveVerify({ "ui-yml": join(dir, ".agents/aw/ui.yml") }, dir).default.env === "checks");
      rmSync(join(dir, ".agents/aw/verify"), { recursive: true, force: true });
      t("no ui config at all is no verify block", resolveVerify({}, mkdtempSync(join(tmpdir(), "verify-env-empty-"))) === null);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  console.log(`verify-env self-test: ${pass} passed, ${fail} failed`);
  return fail === 0 ? 0 : 1;
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a["self-test"]) process.exit(selfTest());
  try {
    const unknown = Object.keys(a).filter((k) => !FLAGS.includes(k));
    if (unknown.length) throw new Error(`unknown flag ${unknown.map((k) => `--${k}`).join(", ")} (takes ${FLAGS.map((k) => `--${k}`).join(", ")})`);
    const result = chooseEnv(resolveFiles(a), resolveVerify(a));
    if (a.runtime === undefined) {
      console.log(JSON.stringify(result, null, 2));
      console.log(line(result));
      return;
    }
    if (!["yes", "no"].includes(a.runtime)) throw new Error(`--runtime "${a.runtime}" is not yes or no`);
    const envYml = typeof a["environments-yml"] === "string" ? a["environments-yml"] : ".agents/aw/environments.yml";
    const run = chooseRun(result, { runtime: a.runtime === "yes", hasEnvironments: existsSync(envYml) });
    console.log(JSON.stringify({ ...result, run: run.run, run_when: run.when, run_why: run.why }, null, 2));
    console.log(line(result));
    console.log(runLine(run));
  } catch (err) {
    console.error(`verify-env error: ${err.message}`);
    process.exit(2);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}
if (isMainModule()) main();
