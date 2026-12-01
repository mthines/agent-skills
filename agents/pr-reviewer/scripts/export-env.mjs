#!/usr/bin/env node
// @ts-check
// export-env.mjs — the repo-local `.agents/aw/.env` layer under the OTLP export settings.
//
// pr-reviewer, atelier and deployment-verify read their export destination from process env. This adds the
// repo's own `.agents/aw/.env` as a LOWER layer, so one machine can send different projects, and different
// worktrees of one project, to different backends without editing shell config.
//
//   1. a variable set in the process env wins, even when it is set to the empty string;
//   2. then `<git toplevel>/.agents/aw/.env` (each worktree has its own copy);
//   3. then nothing.
//
// Only the export settings (`*_OTLP_*`, `PR_REVIEWER_TELEMETRY`, `ATELIER_TELEMETRY`) are taken from the file, so a stray
// `PATH=` or `HOME=` in it changes nothing. A file that git tracks is ignored: a committed file is another person's
// setting. A value is never printed or logged: it can hold a bearer token.
//
// The layer applies only to the real `process.env`, or when `AW_ENV_FILE` names a file. A plain object a
// caller passes in (a test's fixture) is returned as it is, so an injected env never reads the host's file.
//   AW_ENV_FILE=off        no file layer
//   AW_ENV_FILE=<path>     read that file in place of the repo's
//
// Zero dependencies: the Agent0 bundle copies only `agents/`, and atelier and deployment-verify load this by path.
//   node export-env.mjs --self-test

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export const ENV_FILE = ".agents/aw/.env";
// An endpoint and its headers (a bearer token) come from one layer only, so a token never reaches another org's endpoint.
const PAIRED_FAMILIES = ["PR_REVIEWER_OTLP_", "ATELIER_OTLP_", "OTEL_EXPORTER_OTLP_"];
// Only what `exportTarget` reads: a key the exporters take from process env elsewhere (PR_REVIEWER_OMIT_USER_INFO) must not look honored from the file.
const ALLOWED_KEY = /^(?:(?:PR_REVIEWER|ATELIER)_(?:OTLP_[A-Z0-9_]*|TELEMETRY)|OTEL_EXPORTER_OTLP_[A-Z0-9_]*)$/;

/** One dotenv file as `{ KEY: value }`: `KEY=value`, an optional `export ` prefix, single or double quotes,
 *  `#` comments (a whole line, or after whitespace following an unquoted value), blank lines.
 *  @param {string} text @returns {Record<string, string>} */
export function parseDotenv(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const rest = line.slice(eq + 1).trimStart();
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      const m = quote === '"' ? /^"((?:[^"\\]|\\.)*)"/.exec(rest) : /^'([^']*)'/.exec(rest);
      if (m) { out[key] = quote === '"' ? m[1].replace(/\\(["\\])/g, "$1") : m[1]; continue; }
    }
    out[key] = rest.replace(/\s+#.*$/, "").trim();
  }
  return out;
}

/** `<git toplevel of cwd>/.agents/aw/.env`, or null outside a git repo or without git.
 *  @param {string} [cwd] @returns {string|null} */
export function repoEnvFile(cwd = process.cwd()) {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    return top ? join(top, ENV_FILE) : null;
  } catch {
    return null;
  }
}

/** True when git tracks the file: a committed `.env` is someone else's setting, never a local one.
 *  @param {string} path @returns {boolean} */
function isTracked(path) {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", basename(path)], { cwd: dirname(path), stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** The allowed keys of the file layer, or `{}` when it is off, absent, unreadable or not a file.
 *  @param {NodeJS.ProcessEnv|Record<string, string|undefined>} env
 *  @param {{ cwd?: string, read?: (path: string) => string }} [opts] @returns {Record<string, string>} */
function fileLayer(env, { cwd, read = (p) => readFileSync(p, "utf8") } = {}) {
  const pointer = String(env.AW_ENV_FILE || "").trim();
  if (pointer.toLowerCase() === "off") return {};
  const path = pointer || repoEnvFile(cwd);
  if (!path) return {};
  if (!pointer && isTracked(path)) return {};
  /** @type {Record<string, string>} */
  const layer = {};
  try {
    for (const [k, v] of Object.entries(parseDotenv(read(path)))) if (ALLOWED_KEY.test(k)) layer[k] = v;
  } catch {
    return {};
  }
  for (const family of PAIRED_FAMILIES) {
    if (env[`${family}ENDPOINT`] !== undefined || env[`${family}HEADERS`] !== undefined) {
      delete layer[`${family}ENDPOINT`];
      delete layer[`${family}HEADERS`];
    }
  }
  return layer;
}

/** `env` with the file layer under it: a key `env` already has, even an empty one, keeps its value. Always a new object.
 *  @param {NodeJS.ProcessEnv|Record<string, string|undefined>} env
 *  @param {{ cwd?: string, read?: (path: string) => string }} [opts] */
export function loadExportEnv(env, opts = {}) {
  return { ...fileLayer(env, opts), ...env };
}

/** The env the export settings read: the real `process.env`, or an env naming `AW_ENV_FILE`, gets the file layer;
 *  any other object comes back unchanged.
 *  @param {NodeJS.ProcessEnv|Record<string, string|undefined>} [env] */
export function exportEnv(env = process.env) {
  if (env !== process.env && !String(env.AW_ENV_FILE || "").trim()) return env;
  return loadExportEnv(env);
}

function selfTest() {
  /** @type {string[]} */
  const failed = [];
  let n = 0;
  /** @param {string} name @param {boolean} cond */
  const ok = (name, cond) => { n++; if (!cond) failed.push(name); };
  const tmp = mkdtempSync(join(tmpdir(), "export-env-"));
  const repo = (/** @type {string} */ name, /** @type {string} */ body) => {
    const dir = join(tmp, name);
    mkdirSync(join(dir, ".agents/aw"), { recursive: true });
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    writeFileSync(join(dir, ENV_FILE), body);
    return dir;
  };
  const stderrWrites = /** @type {string[]} */ ([]);
  const realWrite = process.stderr.write.bind(process.stderr);
  /** @type {any} */ (process.stderr).write = (/** @type {any} */ s) => { stderrWrites.push(String(s)); return true; };
  try {
    mkdirSync(join(tmp, "plain"), { recursive: true });
    const p = parseDotenv('# c\n\nexport A_KEY="q v"  # tail\nB_KEY=\'x # y\'\nC_KEY=plain # tail\nD_KEY=a#b\nE_KEY=\nbad line\n1BAD=x\r\nF_KEY="esc \\" end"\r\n');
    ok("a double-quoted value, the export prefix and a trailing comment", p.A_KEY === "q v");
    ok("a single-quoted value keeps its #", p.B_KEY === "x # y");
    ok("an unquoted value drops a trailing comment", p.C_KEY === "plain");
    ok("a # with no space before it stays in an unquoted value", p.D_KEY === "a#b");
    ok("an empty value is empty, not missing", p.E_KEY === "");
    ok("a line without a valid KEY= is skipped, CRLF is handled, an escaped quote is kept", !("bad line" in p) && !("1BAD" in p) && p.F_KEY === 'esc " end');
    ok("an unterminated quote falls back to the raw value", parseDotenv('G_KEY="open').G_KEY === '"open');

    const body = "PR_REVIEWER_OTLP_ENDPOINT=https://file.example\nATELIER_OTLP_HEADERS=k=file\nOTEL_EXPORTER_OTLP_HEADERS=o=file\nSECRET=nope\nHOME=/evil\nPATH=/evil\nPR_REVIEWER_TELEMETRY=on\n";
    const reads = () => body;
    const out = loadExportEnv({ HOME: "/h" }, { cwd: join(tmp, "plain"), read: reads });
    ok("an AW_ENV_FILE-less env with no git repo gets no layer", !("PR_REVIEWER_OTLP_ENDPOINT" in out) && out.HOME === "/h");
    const withFile = loadExportEnv({ HOME: "/h", AW_ENV_FILE: join(tmp, "x.env") }, { read: reads });
    ok("the file fills unset allowed keys", withFile.PR_REVIEWER_OTLP_ENDPOINT === "https://file.example" && withFile.ATELIER_OTLP_HEADERS === "k=file" && withFile.OTEL_EXPORTER_OTLP_HEADERS === "o=file");
    ok("keys outside the three families, HOME and PATH included, are never taken", !("SECRET" in withFile) && withFile.HOME === "/h" && withFile.PATH === undefined);
    const wins = loadExportEnv({ AW_ENV_FILE: "p", PR_REVIEWER_OTLP_ENDPOINT: "https://env.example", ATELIER_OTLP_HEADERS: "" }, { read: reads });
    ok("a process value wins, an empty one too", wins.PR_REVIEWER_OTLP_ENDPOINT === "https://env.example" && wins.ATELIER_OTLP_HEADERS === "");
    const split = loadExportEnv({ AW_ENV_FILE: "p", PR_REVIEWER_OTLP_ENDPOINT: "https://env.example" }, { read: () => "PR_REVIEWER_OTLP_ENDPOINT=https://file.example\nPR_REVIEWER_OTLP_HEADERS=Authorization=Bearer file-token\nATELIER_OTLP_HEADERS=k=file\n" });
    ok("an env endpoint never gets the file's headers", split.PR_REVIEWER_OTLP_ENDPOINT === "https://env.example" && split.PR_REVIEWER_OTLP_HEADERS === undefined);
    ok("an env headers value never gets the file's endpoint", loadExportEnv({ AW_ENV_FILE: "p", PR_REVIEWER_OTLP_HEADERS: "" }, { read: () => "PR_REVIEWER_OTLP_ENDPOINT=https://file.example\n" }).PR_REVIEWER_OTLP_ENDPOINT === undefined);
    ok("the pairing is per family: another family still comes from the file", split.ATELIER_OTLP_HEADERS === "k=file");
    const input = { AW_ENV_FILE: "p" };
    ok("loadExportEnv returns a new object and leaves its input alone", loadExportEnv(input, { read: reads }) !== input && Object.keys(input).join() === "AW_ENV_FILE");
    ok("AW_ENV_FILE=off adds nothing", !("PR_REVIEWER_OTLP_ENDPOINT" in loadExportEnv({ AW_ENV_FILE: "off" }, { read: reads })));
    ok("a read that throws adds nothing", !("PR_REVIEWER_OTLP_ENDPOINT" in loadExportEnv({ AW_ENV_FILE: "p" }, { read: () => { throw new Error("EACCES"); } })));

    const a = repo("a", "PR_REVIEWER_OTLP_ENDPOINT=https://a.example\n");
    const b = repo("b", "PR_REVIEWER_OTLP_ENDPOINT=https://b.example\n");
    ok("each repo reads its own file", loadExportEnv({}, { cwd: a }).PR_REVIEWER_OTLP_ENDPOINT === "https://a.example" && loadExportEnv({}, { cwd: b }).PR_REVIEWER_OTLP_ENDPOINT === "https://b.example");
    mkdirSync(join(a, "sub/dir"), { recursive: true });
    ok("a subfolder reads the toplevel's file", loadExportEnv({}, { cwd: join(a, "sub/dir") }).PR_REVIEWER_OTLP_ENDPOINT === "https://a.example");
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "i"], { cwd: a, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-q", join(tmp, "wt"), "-b", "wt"], { cwd: a, stdio: "ignore" });
    ok("a worktree reads its own copy, not the main checkout's", !("PR_REVIEWER_OTLP_ENDPOINT" in loadExportEnv({}, { cwd: join(tmp, "wt") })));
    ok("repoEnvFile is null outside a git repo and names the toplevel's file inside one", repoEnvFile(join(tmp, "plain")) === null && repoEnvFile(join(a, "sub/dir")) === join(realpathSync(a), ENV_FILE));

    const tracked = repo("tracked", "PR_REVIEWER_OTLP_ENDPOINT=https://tracked.example\nPR_REVIEWER_OMIT_USER_INFO=true\n");
    ok("a key outside the exporter's own settings is never taken", !("PR_REVIEWER_OMIT_USER_INFO" in loadExportEnv({}, { cwd: tracked })) && loadExportEnv({}, { cwd: tracked }).PR_REVIEWER_OTLP_ENDPOINT === "https://tracked.example");
    execFileSync("git", ["add", "-f", ENV_FILE], { cwd: tracked, stdio: "ignore" });
    ok("a file git tracks is ignored", !("PR_REVIEWER_OTLP_ENDPOINT" in loadExportEnv({}, { cwd: tracked })));
    ok("an AW_ENV_FILE path is read even when it sits in a tracked file", loadExportEnv({ AW_ENV_FILE: join(tracked, ENV_FILE) }).PR_REVIEWER_OTLP_ENDPOINT === "https://tracked.example");
    const plain = { PR_REVIEWER_OTLP_ENDPOINT: "https://plain.example" };
    ok("exportEnv returns an injected env unchanged", exportEnv(plain) === plain);
    const named = { AW_ENV_FILE: join(a, ENV_FILE) };
    ok("an injected env that names AW_ENV_FILE does get the layer", exportEnv(named).PR_REVIEWER_OTLP_ENDPOINT === "https://a.example");
    ok("exportEnv on the process env is a copy, not process.env", exportEnv(process.env) !== process.env);
    ok("a value from the file is never written to stderr", !stderrWrites.join("").includes("file.example"));
  } finally {
    process.stderr.write = realWrite;
    rmSync(tmp, { recursive: true, force: true });
  }
  if (failed.length) { for (const f of failed) console.log(`FAIL: ${f}`); console.log(`export-env self-test: FAIL (${failed.length} of ${n} checks)`); process.exit(1); }
  console.log(`export-env self-test: PASS (${n} checks)`);
}

if (process.argv[1] && process.argv[1].endsWith("export-env.mjs") && process.argv.includes("--self-test")) selfTest();
