#!/usr/bin/env node
// custom-verify.mjs — the repo-defined witnesses of aw-verify (rules/custom-verify.md).
//
//   --list                                       every witness the repo defines or aliases, one line each
//   --validate <name>                            is .agents/aw/verify/<name>/verify.yml well formed?
//   --migrate <ui|telemetry> [--dry-run]         move ui.yml / telemetry.yml into verify/<name>/verify.yml (config: holds its settings)
//   --resolve --intent <file> [--changed-file <path>… | --base <ref>] [--json]
//                                                which witness proves which criterion, and which witness a diff suggests
//   --up <name> --intent <file> --out <dir>      preconditions, lock, setup, ready (stops at the first failure)
//   --down <name> --out <dir>                    teardown (every step runs) and the lock release
//   --run <name> --intent <file> --out <dir> [--merge-into <verify dir>]
//                                                up, the command driver's script, down, then --check-output
//   --check-output <name> --intent <file> --out <dir> [--merge-into <verify dir>]
//                                                the output contract: probes.jsonl and findings.jsonl
//
// Output of the decision modes ends in one machine line: `WITNESS: …`, `CUSTOM: …`, `RUN: …`, `OUTPUT: …`.
// With --json, --resolve prints one JSON object and no machine line; its `custom` key carries what the CUSTOM line says.
// Exit: 0 ok, 1 a refusal or a failed witness, 2 usage or IO error. Stdlib only.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, utimesSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseYaml } from "./lib/yaml-lite.mjs";

export const DRIVERS = ["command", "agent", "ui", "telemetry"];
const BUILTIN_ALIAS = { ui: { driver: "ui", file: "ui.yml" }, telemetry: { driver: "telemetry", file: "telemetry.yml" } };
const TOP_KEYS = ["version", "description", "driver", "finding_prefix", "applies", "env", "environment", "run", "config"];
const ENV_KEYS = ["preconditions", "setup", "ready", "teardown", "lock", "lock_wait_seconds"];
const RUN_KEYS = ["command", "instructions", "skill", "allowed_tools", "timeout_seconds", "safety"];
export const FINDING_KINDS = ["functional", "crash", "ungraceful", "ux", "a11y", "layout", "telemetry-error", "performance", "missing-signal", "unlinked", "spec-drift", "criterion-quality"];
export const FINDING_SEVERITIES = ["critical", "high", "medium", "low"];
export const FINDING_STATUSES = ["open", "fixed", "escalated", "wont-fix"];
export const PROBE_RESULTS = ["pass", "fail", "skipped"];
const RESERVED_NAMES = ["test", "api", "human", "custom"]; // ui and telemetry are the built-in aliases, handled by BUILTIN_ALIAS
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const VIDEO = /\.(mp4|webm|mov)$/i;

// ─────────────── Loading: a folder, a single file, or the alias of a built-in's own config file ───────────────

export const defaultPrefix = (name) => name.toUpperCase().replace(/-/g, "");
const awDir = (root) => join(root, ".agents", "aw");
const readYml = (p) => parseYaml(readFileSync(p, "utf8")) ?? {};

export function witnessNames(root) {
  const dir = join(awDir(root), "verify");
  const names = new Set();
  if (existsSync(dir)) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(dir, e.name, "verify.yml"))) names.add(e.name);
      else if (e.isFile() && /^[a-z0-9][a-z0-9-]*\.yml$/.test(e.name)) names.add(e.name.slice(0, -4));
    }
  }
  for (const [name, a] of Object.entries(BUILTIN_ALIAS)) if (existsSync(join(awDir(root), a.file))) names.add(name);
  return [...names].sort();
}

// { name, source, dir, manifest } or null. A verify/ file wins over the alias, so a repo that moves ui.yml there changes nothing else.
export function loadWitness(root, name) {
  const base = join(awDir(root), "verify");
  const folder = join(base, name, "verify.yml");
  const single = join(base, `${name}.yml`);
  const file = existsSync(folder) ? folder : existsSync(single) ? single : null;
  if (file) return { name, source: `verify/${file === folder ? `${name}/verify.yml` : `${name}.yml`}`, dir: dirname(file), folder: file === folder, manifest: readYml(file) };
  const alias = BUILTIN_ALIAS[name];
  if (alias && existsSync(join(awDir(root), alias.file))) {
    return { name, source: `alias ${alias.file}`, dir: awDir(root), folder: false, manifest: { version: 1, driver: alias.driver, config: readYml(join(awDir(root), alias.file)) } };
  }
  return null;
}

// The built-in witnesses' settings: `config` of verify/<name>/verify.yml, else the whole alias file (ui.yml, telemetry.yml).
// The verify/ file wins when both exist; null when the repo has neither. Readers of ui.yml and telemetry.yml go through this.
export function effectiveConfig(root, name) {
  if (!BUILTIN_ALIAS[name]) throw new Error(`${name} is not a built-in witness (${Object.keys(BUILTIN_ALIAS).join(", ")})`);
  const w = loadWitness(root, name);
  return w ? (w.manifest?.config ?? {}) : null;
}

// Keys of a built-in's `config` that its own schema does not know; only for a verify/ file, so an alias file reads as it always did.
function builtinConfigProblems(w) {
  const alias = BUILTIN_ALIAS[w.name];
  if (!alias || w.source.startsWith("alias") || !w.manifest.config || typeof w.manifest.config !== "object") return [];
  try {
    const schema = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", `${w.name}.schema.json`), "utf8"));
    return Object.keys(w.manifest.config).filter((k) => !(k in schema.properties)).map((k) => `config: ${k} is not a ${alias.file} key (${Object.keys(schema.properties).join(", ")})`);
  } catch { return []; }
}

// ui.yml / telemetry.yml → verify/<name>/verify.yml: the old file's keys become `config:`, comments kept, nothing reinterpreted.
// Refuses unless the new file parses back to the same settings, so a migration can never change what a reader sees.
export function migrateBuiltin(root, name) {
  const alias = BUILTIN_ALIAS[name];
  if (!alias) throw new Error(`${name} is not a built-in witness (${Object.keys(BUILTIN_ALIAS).join(", ")})`);
  const from = join(awDir(root), alias.file);
  const to = join(awDir(root), "verify", name, "verify.yml");
  if (!existsSync(from)) throw new Error(`no ${alias.file} to migrate`);
  if (existsSync(to) || existsSync(join(awDir(root), "verify", `${name}.yml`))) throw new Error(`verify/${name} already exists; merge ${alias.file} into its config by hand, then delete ${alias.file}`);
  const text = readFileSync(from, "utf8");
  const old = parseYaml(text) ?? {};
  const body = text.split("\n").filter((l) => !/^#\s*yaml-language-server:/.test(l) && !/^version:\s*1\s*(#.*)?$/.test(l));
  while (body.length && !body[0].trim()) body.shift();
  while (body.length && !body[body.length - 1].trim()) body.pop();
  const header = "# yaml-language-server: $schema=https://raw.githubusercontent.com/mthines/agent-skills/main/skills/testing/aw-verify/verify.schema.json";
  const out = `${header}\n# .agents/aw/verify/${name}/verify.yml — the ${name} witness (rules/custom-verify.md). Committed; no secrets. Moved from ${alias.file}; \`config\` holds what it held.\nversion: 1\ndriver: ${alias.driver}\nconfig:\n${body.map((l) => (l.trim() ? `  ${l}` : "")).join("\n")}\n`;
  const back = parseYaml(out)?.config ?? {};
  const want = { ...old }; delete want.version;
  if (JSON.stringify(back) !== JSON.stringify(want)) throw new Error(`the migrated file does not read back as ${alias.file} does (a flow list over several lines, a block scalar?); move it by hand`);
  return { from, to, text: out };
}

// ─────────────── Validation: what the schema cannot say (a driver needs its own block) ───────────────

const stepProblems = (where, list, out) => {
  if (list == null) return;
  if (!Array.isArray(list)) return out.push(`${where} must be a list`);
  list.forEach((s, i) => {
    const run = typeof s === "string" ? s : s?.run;
    if (typeof run !== "string" || !run.trim()) out.push(`${where}[${i}] needs a command (a string, or a map with run:)`);
  });
};

export function validateManifest(w, root) {
  const { name, manifest: m } = w;
  const out = [];
  if (!m || typeof m !== "object" || Array.isArray(m)) return [`${w.source} is not a map`];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) out.push(`witness name "${name}" must be lower-case letters, digits, and hyphens`);
  if (RESERVED_NAMES.includes(name)) out.push(`the name "${name}" is a built-in proof method; intent refuses proof: custom ${name}, so no criterion could reach this witness`);
  for (const k of Object.keys(m)) if (!TOP_KEYS.includes(k)) out.push(`unknown key ${k} (takes ${TOP_KEYS.join(", ")})`);
  if (m.version != null && m.version !== 1) out.push("version must be 1");
  if (!DRIVERS.includes(m.driver)) return [...out, `driver must be one of ${DRIVERS.join(", ")}`];
  if (BUILTIN_ALIAS[name] && m.driver !== BUILTIN_ALIAS[name].driver) out.push(`the witness "${name}" is the built-in ${BUILTIN_ALIAS[name].driver} driver; its driver cannot be ${m.driver}`);
  if (!BUILTIN_ALIAS[name] && (m.driver === "ui" || m.driver === "telemetry")) out.push(`only the witness named ${m.driver} uses the built-in ${m.driver} driver; name this one ${m.driver} or give it a command or agent driver`);
  if (m.finding_prefix != null && !/^[A-Z][A-Z0-9]*$/.test(m.finding_prefix)) out.push("finding_prefix must be upper case letters and digits");
  const prefix = m.finding_prefix ?? defaultPrefix(name);
  if (!/^[A-Z][A-Z0-9]*$/.test(prefix) || ["F", "T"].includes(prefix)) out.push(`the finding prefix ${JSON.stringify(prefix)} is not usable (F and T belong to the browser and telemetry witnesses); set finding_prefix to a prefix of upper case letters and digits that starts with a letter`);
  if (m.applies != null) {
    for (const k of Object.keys(m.applies ?? {})) if (k !== "paths" && k !== "required") out.push(`applies: unknown key ${k}`);
    if (m.applies?.required != null && typeof m.applies.required !== "boolean") out.push("applies.required must be true or false");
    const p = m.applies?.paths;
    if (p != null && (!Array.isArray(p) || p.some((g) => typeof g !== "string" || !g.trim() || /[{}]/.test(g)))) out.push("applies.paths must be a list of globs without braces");
  }
  const builtin = m.driver === "ui" || m.driver === "telemetry";
  if (builtin) {
    if (m.run != null) out.push(`the ${m.driver} driver takes no run block`);
    if (m.environment != null) out.push(`the ${m.driver} driver takes no environment block; its environment is environments.yml`);
  } else {
    if (m.config != null) out.push("config belongs to the ui and telemetry drivers");
    const r = m.run;
    if (!r || typeof r !== "object") out.push(`the ${m.driver} driver needs a run block`);
    else {
      for (const k of Object.keys(r)) if (!RUN_KEYS.includes(k)) out.push(`run: unknown key ${k}`);
      if (m.driver === "command") {
        if (typeof r.command !== "string" || !r.command.trim()) out.push("run.command is required for the command driver");
        else {
          const script = r.command.match(/^node\s+(\S+\.m?js)\b/)?.[1];
          if (script && !existsSync(resolve(root, script))) out.push(`run.command names ${script}, which does not exist`);
        }
        if (r.instructions != null || r.skill != null) out.push("run.instructions and run.skill belong to the agent driver");
      } else {
        if (r.command != null) out.push("run.command belongs to the command driver");
        if (r.skill == null) {
          const file = r.instructions ?? "instructions.md";
          if (!w.folder) out.push("an agent witness with instructions needs its own folder (verify/<name>/verify.yml) to hold the file");
          else if (!existsSync(join(w.dir, file))) out.push(`run.instructions names ${file}, which does not exist in verify/${name}/`);
        } else if (r.instructions != null) out.push("run.instructions and run.skill are alternatives; set one");
      }
      if (r.timeout_seconds != null && !(Number.isInteger(r.timeout_seconds) && r.timeout_seconds > 0)) out.push("run.timeout_seconds must be a positive integer");
      if (r.safety != null && (!Array.isArray(r.safety) || r.safety.some((x) => typeof x !== "string" || !x.trim()))) out.push("run.safety must be a list of sentences");
    }
    const e = m.environment;
    if (e != null) {
      for (const k of Object.keys(e)) if (!ENV_KEYS.includes(k)) out.push(`environment: unknown key ${k}`);
      for (const k of ["preconditions", "setup", "teardown"]) stepProblems(`environment.${k}`, e[k], out);
      if (e.ready != null && (typeof e.ready.run !== "string" || !e.ready.run.trim())) out.push("environment.ready needs run:");
      const num = (where, v, min) => { if (v != null && !(Number.isInteger(v) && v >= min)) out.push(`${where} must be an integer of at least ${min}, got ${JSON.stringify(v)}`); };
      num("environment.ready.timeout_seconds", e.ready?.timeout_seconds, 1);
      num("environment.ready.interval_seconds", e.ready?.interval_seconds, 1);
      num("environment.lock_wait_seconds", e.lock_wait_seconds, 0);
      for (const k of ["preconditions", "setup", "teardown"]) for (const [i, st] of (Array.isArray(e[k]) ? e[k] : []).entries()) if (st && typeof st === "object") num(`environment.${k}[${i}].timeout_seconds`, st.timeout_seconds, 1);
      if (e.lock != null && !/^[a-z0-9][a-z0-9-]*$/.test(String(e.lock))) out.push("environment.lock must be lower-case letters, digits, and hyphens");
      if (e.ready != null && !(e.setup?.length)) out.push("environment.ready without environment.setup polls nothing this witness started; drop it or add setup");
      if (e.setup?.length && !(e.teardown?.length)) out.push("environment.setup without environment.teardown leaves what it started running; add teardown");
    }
  }
  if (m.env != null) {
    const envFile = join(awDir(root), "environments.yml");
    if (!existsSync(envFile)) out.push(`env: ${m.env} needs .agents/aw/environments.yml, which does not exist`);
    else if (!readYml(envFile).environments?.[m.env]) out.push(`env: ${m.env} is not an environment in environments.yml`);
  }
  out.push(...builtinConfigProblems(w));
  return out;
}

// ─────────────── Routing: which witness proves which criterion ───────────────

const globRe = (g) => {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") { if (g[i + 1] === "*") { re += "(?:.*/)?"; i++; if (g[i + 1] === "/") i++; else re += ".*"; } else re += "[^/]*"; }
    else if (c === "?") re += "[^/]";
    else re += ".+^${}()|[]\\".includes(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${re}$`);
};
export const pathsMatch = (file, globs) => globs.some((g) => globRe(g).test(file));

// The witness a criterion routes to: `custom <name>` names it; ui and telemetry route by their proof method.
export const witnessOf = (c) => (c.proof === "custom" ? c.witness : c.proof === "ui" || c.proof === "telemetry" ? c.proof : null);

export function route({ criteria, root, changed = [] }) {
  const witnesses = new Map();
  const problems = [];
  for (const c of criteria) {
    const n = witnessOf(c);
    if (!n) continue;
    if (!witnesses.has(n)) witnesses.set(n, []);
    witnesses.get(n).push(c.id);
  }
  const suggest = [];
  for (const name of witnessNames(root)) {
    const globs = loadWitness(root, name)?.manifest?.applies?.paths;
    if (!Array.isArray(globs) || witnesses.has(name)) continue;
    const hit = changed.find((f) => pathsMatch(f, globs));
    if (hit) suggest.push({ name, file: hit });
  }
  return { witnesses, suggest, problems };
}

// ─────────────── Output contract ───────────────

const readJsonl = (file) => readFileSync(file, "utf8").split("\n").map((l, i) => ({ l: l.trim(), n: i + 1 })).filter((x) => x.l).map(({ l, n }) => {
  try { return { n, v: JSON.parse(l) }; } catch { return { n, bad: true }; }
});

export function checkOutput({ out, ids, prefix, root, since = null }) {
  const problems = [];
  const rows = new Map();
  const probesFile = join(out, "probes.jsonl");
  const where = (p) => (isAbsolute(p) ? p : existsSync(resolve(root, p)) ? resolve(root, p) : resolve(out, p));
  // Evidence is a real, non-empty file this run wrote: one older than the run is a leftover, never a measurement.
  const evidenceProblem = (p) => {
    const f = where(p);
    if (!existsSync(f)) return "does not exist";
    const st = statSync(f);
    if (st.isFile() && st.size === 0) return "is empty";
    if (since != null && st.mtimeMs < since - 1000) return "is older than this run";
    return null;
  };
  if (!existsSync(probesFile)) problems.push("probes.jsonl is missing");
  else {
    for (const { n, v, bad } of readJsonl(probesFile)) {
      const at = `probes.jsonl:${n}`;
      if (bad || !v || typeof v !== "object") { problems.push(`${at}: not a JSON object`); continue; }
      if (!ids.includes(v.id)) { problems.push(`${at}: id ${JSON.stringify(v.id)} is not a criterion of this witness (${ids.join(",")})`); continue; }
      if (rows.has(v.id)) { problems.push(`${at}: a second row for ${v.id}; one row per criterion`); continue; }
      if (!PROBE_RESULTS.includes(v.result)) problems.push(`${at}: ${v.id} result must be ${PROBE_RESULTS.join("|")}`);
      if (!ISO.test(v.window_start ?? "") || !ISO.test(v.window_end ?? "")) problems.push(`${at}: ${v.id} needs window_start and window_end as UTC ISO-8601 (2026-01-02T03:04:05Z)`);
      else if (!(Date.parse(v.window_start) <= Date.parse(v.window_end))) problems.push(`${at}: ${v.id} window_end is before window_start, or a date is not real`);
      if (!Array.isArray(v.evidence) || v.evidence.some((e) => typeof e !== "string")) problems.push(`${at}: ${v.id} evidence must be a list of file paths`);
      else if (v.result !== "skipped") {
        if (!v.evidence.length) problems.push(`${at}: ${v.id} ${v.result} with no evidence file; a result cites what it measured`);
        for (const e of v.evidence) { const bad = evidenceProblem(e); if (bad) problems.push(`${at}: ${v.id} evidence ${e} ${bad}`); }
      }
      if (v.result === "skipped" && (typeof v.reason !== "string" || !v.reason.trim())) problems.push(`${at}: ${v.id} skipped needs a reason`);
      rows.set(v.id, v);
    }
    for (const id of ids) if (!rows.has(id)) problems.push(`${id}: no probe row; the witness did not report it`);
  }
  const findings = [];
  const findingsFile = join(out, "findings.jsonl");
  if (existsSync(findingsFile)) {
    const seen = new Set();
    for (const { n, v, bad } of readJsonl(findingsFile)) {
      const at = `findings.jsonl:${n}`;
      if (bad || !v || typeof v !== "object") { problems.push(`${at}: not a JSON object`); continue; }
      if (!new RegExp(`^${prefix}-\\d+$`).test(v.id ?? "")) problems.push(`${at}: id must look like ${prefix}-1`);
      if (seen.has(v.id)) problems.push(`${at}: duplicate id ${v.id}`);
      seen.add(v.id);
      if (!FINDING_KINDS.includes(v.kind)) problems.push(`${at}: ${v.id} kind must be one of ${FINDING_KINDS.join("|")}`);
      if (!FINDING_SEVERITIES.includes(v.severity)) problems.push(`${at}: ${v.id} severity must be ${FINDING_SEVERITIES.join("|")}`);
      if (!FINDING_STATUSES.includes(v.status)) problems.push(`${at}: ${v.id} status must be ${FINDING_STATUSES.join("|")}`);
      if (typeof v.in_scope !== "boolean") problems.push(`${at}: ${v.id} in_scope must be true or false`);
      for (const k of ["observed", "expected"]) if (typeof v[k] !== "string" || !v[k].trim()) problems.push(`${at}: ${v.id} needs ${k}`);
      if (!Array.isArray(v.evidence)) problems.push(`${at}: ${v.id} evidence must be a list`);
      findings.push(v);
    }
  }
  return { problems, rows, findings };
}

// What the witness found, as one verdict: a missing or broken report is inconclusive, never a pass.
// `partial`: no problem and nothing failed, but some criteria were skipped; the pass rows hold, the skipped ones are not proven.
export function verdict({ problems, rows, findings }) {
  if (problems.length) return "inconclusive";
  const open = findings.some((f) => f.in_scope && (f.status === "open" || f.status === "escalated") && ["critical", "high"].includes(f.severity));
  if ([...rows.values()].some((r) => r.result === "fail") || open) return "fail";
  const skipped = [...rows.values()].filter((r) => r.result === "skipped").length;
  if (skipped === rows.size) return "inconclusive";
  return skipped ? "partial" : "pass";
}

// Appends this witness's rows to the run's own probes.jsonl and findings.jsonl in the shape the report already reads:
// an image is a screenshot, a video a recording, anything else stays in `evidence`.
// A re-run after a fix replaces this witness's earlier rows and findings; another witness's rows are never touched,
// and a finding id another witness already holds is refused.
export function mergeInto(dir, { name, rows, findings }) {
  mkdirSync(dir, { recursive: true });
  const keep = (file) => (existsSync(file) ? readJsonl(file).filter((x) => x.v && x.v.witness !== name).map((x) => x.v) : []);
  const otherFindings = keep(join(dir, "findings.jsonl"));
  const clash = findings.find((f) => otherFindings.some((o) => o.id === f.id));
  if (clash) throw new Error(`finding id ${clash.id} already exists in ${join(dir, "findings.jsonl")}; set finding_prefix to a prefix no other witness uses`);
  const probes = keep(join(dir, "probes.jsonl"));
  for (const r of rows.values()) {
    const ev = r.evidence ?? [];
    probes.push({ ...r, witness: name, screenshots: ev.filter((e) => IMAGE.test(e)), recordings: ev.filter((e) => VIDEO.test(e)), evidence: ev.filter((e) => !IMAGE.test(e) && !VIDEO.test(e)) });
  }
  const lines = (list) => list.map((x) => `${JSON.stringify(x)}\n`).join("");
  writeFileSync(join(dir, "probes.jsonl"), lines(probes));
  writeFileSync(join(dir, "findings.jsonl"), lines([...otherFindings, ...findings.map((f) => ({ ...f, witness: name }))]));
}

// ─────────────── Lifecycle ───────────────

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const lockDir = (name, base = join(tmpdir(), "aw-verify-locks")) => join(base, name);
const readOwner = (dir) => { try { return JSON.parse(readFileSync(join(dir, "owner"), "utf8")); } catch { return null; } };
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// One owner at a time. A one-process run (--run) is held by its pid; the split flow (--up, a dispatch, --down) outlives
// the process that took the lock, so it is held by a lease of `leaseSeconds` instead. A stale lock is removed by one waiter
// at a time (the `<lock>.reap` folder is the claim), and that waiter judges the lock stale again under the claim, so a slower
// waiter that read the same stale owner never removes the fresh lock the first one just took.
const isStale = (o) => Boolean(o) && (o.lease ? Date.now() - o.at > (o.leaseSeconds ?? 3600) * 1000 : !alive(o.pid));
export function acquireLock(name, { waitSeconds = 0, base, out = "", lease = false, leaseSeconds = 3600, pid = process.pid, sleep = sleepMs } = {}) {
  const dir = lockDir(name, base);
  const reap = `${dir}.reap`;
  mkdirSync(dirname(dir), { recursive: true });
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    try { mkdirSync(dir); writeFileSync(join(dir, "owner"), JSON.stringify({ pid, out, at: Date.now(), lease, leaseSeconds })); return { ok: true, dir }; } catch (e) { if (e.code !== "EEXIST") throw e; }
    const o = readOwner(dir);
    let pause = 500;
    if (isStale(o)) {
      let claimed = false;
      try { mkdirSync(reap); claimed = true; } catch (e) {
        if (e.code !== "EEXIST") throw e;
        try { if (Date.now() - statSync(reap).mtimeMs > 30000) rmSync(reap, { recursive: true, force: true }); } catch { /* the reaper just finished */ }
      }
      if (claimed) {
        try {
          if (isStale(readOwner(dir))) { const gone = `${dir}.stale-${process.pid}-${Date.now()}`; renameSync(dir, gone); rmSync(gone, { recursive: true, force: true }); }
        } finally { rmSync(reap, { recursive: true, force: true }); }
        continue;
      }
      pause = 50;
    }
    if (Date.now() >= deadline) return { ok: false, owner: o?.pid ?? null };
    sleep(pause);
  }
}
// Releases only a lock this run's output folder holds, so a late --down never frees another run's lock.
export function releaseLock(name, { base, out = null } = {}) {
  const dir = lockDir(name, base);
  const o = readOwner(dir);
  if (out != null && o && o.out !== out) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

const stepRun = (s) => (typeof s === "string" ? s : s.run);
const stepName = (s) => (typeof s === "string" ? s : s.name ?? s.run).slice(0, 60);
const stepTimeout = (s) => (typeof s === "object" && s.timeout_seconds ? s.timeout_seconds : 120);
const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

// Runs one shell command in its own process group, logging to <out>/logs/<log>.log. A timeout kills the whole group, so a
// script that forked is stopped too; `reap` also kills what the command left behind when it exits on its own.
function sh(cmd, { cwd, env, out, log, timeout, reap = false, track = null }) {
  mkdirSync(join(out, "logs"), { recursive: true });
  const fd = openSync(join(out, "logs", `${log}.log`), "a");
  return new Promise((done) => {
    const child = spawn("sh", ["-c", cmd.replaceAll("{out}", quote(out))], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", fd, fd], detached: true });
    track?.add(child);
    let timedOut = false;
    const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout * 1000);
    child.on("error", () => { clearTimeout(timer); closeSync(fd); done({ code: 1, timedOut: false }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      track?.delete(child);
      if (reap || timedOut) killGroup();
      closeSync(fd);
      done({ code: code ?? 1, timedOut });
    });
  });
}

const statePath = (out) => join(out, "state.json");
// No file is no state; a file that does not parse is an error, so a truncated state.json cannot turn --down into a silent no-op.
const readState = (out) => {
  if (!existsSync(statePath(out))) return {};
  try { return JSON.parse(readFileSync(statePath(out), "utf8")); } catch (e) { throw new Error(`${statePath(out)} is not valid JSON (${e.message}); remove it after tearing the run down by hand`); }
};
const writeState = (out, s) => writeFileSync(statePath(out), JSON.stringify(s, null, 2));

export function witnessEnv(w, { root, out, ids, head, criteriaFile }) {
  const m = w.manifest;
  const e = m.env ? (existsSync(join(awDir(root), "environments.yml")) ? readYml(join(awDir(root), "environments.yml")).environments?.[m.env] : null) : null;
  return {
    AW_VERIFY_WITNESS: w.name, AW_VERIFY_OUT: out, AW_VERIFY_CRITERIA: criteriaFile, AW_VERIFY_IDS: ids.join(","), AW_VERIFY_HEAD: head ?? "",
    AW_VERIFY_FINDING_PREFIX: m.finding_prefix ?? defaultPrefix(w.name),
    ...(m.env ? { AW_VERIFY_ENV: m.env } : {}), ...(typeof e?.url === "string" ? { AW_VERIFY_URL: e.url } : {}),
  };
}

// Starts a fresh run in `out`: what an earlier run left there (its rows, findings, logs, state) is never read as this run's.
export function freshOut(out) {
  for (const f of ["probes.jsonl", "findings.jsonl", "state.json"]) rmSync(join(out, f), { force: true });
  rmSync(join(out, "logs"), { recursive: true, force: true });
}

// Preconditions, lock, setup, ready. Stops at the first failure; `down` still undoes what already started.
export async function up(w, ctx) {
  const e = w.manifest.environment ?? {};
  const state = { started: false, lock: null, started_at: Date.now(), split: !!ctx.split };
  const save = () => writeState(ctx.out, state);
  const stop = (why) => { save(); return { ok: false, why }; };
  save();
  for (const s of e.preconditions ?? []) {
    const r = await sh(stepRun(s), { ...ctx, log: "precondition", timeout: stepTimeout(s) });
    if (r.code !== 0) return stop(`precondition "${stepName(s)}" failed${s.why ? `: ${s.why}` : ""}`);
  }
  if (e.lock) {
    const l = acquireLock(e.lock, { waitSeconds: e.lock_wait_seconds ?? 0, base: ctx.lockBase, out: ctx.out, lease: !!ctx.split, leaseSeconds: ctx.leaseSeconds });
    if (!l.ok) return stop(`lock "${e.lock}" is held by process ${l.owner}; another run is using it`);
    state.lock = e.lock;
  }
  state.started = true;
  save();
  for (const s of e.setup ?? []) {
    const r = await sh(stepRun(s), { ...ctx, log: "setup", timeout: stepTimeout(s) });
    if (r.code !== 0) return stop(`setup "${stepName(s)}" failed (logs/setup.log)`);
  }
  if (e.ready) {
    const deadline = Date.now() + (e.ready.timeout_seconds ?? 60) * 1000;
    const every = (e.ready.interval_seconds ?? 2) * 1000;
    for (;;) {
      if ((await sh(e.ready.run, { ...ctx, log: "ready", timeout: 30 })).code === 0) break;
      if (Date.now() >= deadline) return stop(`not ready after ${e.ready.timeout_seconds ?? 60} s (logs/ready.log)`);
      await new Promise((r) => setTimeout(r, every));
    }
  }
  save();
  return { ok: true };
}

// A split run that crashed between --up and --down left its state.json and a lease lock behind, and freshOut is about to delete the
// state; tear that run down first, so the next --up is not blocked by its own lease for an hour.
export async function recover(w, ctx) {
  const state = readState(ctx.out);
  if (!state.started && !state.lock) return false;
  await down(w, ctx);
  return true;
}

// Teardown runs every step, even after one fails, and always releases the lock this run took. It needs only the manifest to
// parse, so a witness whose script went missing is still torn down.
export async function down(w, ctx) {
  const e = w.manifest.environment ?? {};
  const state = readState(ctx.out);
  const failed = [];
  if (state.started) for (const s of e.teardown ?? []) if ((await sh(stepRun(s), { ...ctx, log: "teardown", timeout: stepTimeout(s) })).code !== 0) failed.push(stepName(s));
  if (state.lock) releaseLock(state.lock, { base: ctx.lockBase, out: ctx.out });
  writeState(ctx.out, { ...state, started: false, lock: null, torn_down: true });
  return { ok: !failed.length, failed };
}

// ─────────────── The CLI ───────────────

function criteriaOf(w, criteria) { return criteria.filter((c) => witnessOf(c) === w.name); }

async function findIntent() {
  const here = dirname(fileURLToPath(import.meta.url));
  const tries = [process.env.INTENT_DIR, join(here, "..", "..", "intent"), join(here, "..", "..", "..", "workflow", "intent"), join(process.env.HOME ?? "", ".claude", "skills", "intent")].filter(Boolean);
  for (const d of tries) {
    const f = join(d, "scripts", "intent.mjs");
    if (existsSync(f)) return import(pathToFileURL(f).href);
  }
  throw new Error("the intent skill's scripts/intent.mjs was not found; set INTENT_DIR");
}

function parseArgs(argv) {
  const a = { "changed-file": [] };
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) { (a._ ??= []).push(argv[i]); continue; }
    const k = argv[i].slice(2);
    const next = argv[i + 1];
    const v = next === undefined || next.startsWith("--") ? true : (i++, next);
    if (k === "changed-file") a[k].push(v); else a[k] = v;
  }
  return a;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a["self-test"]) process.exit(await selfTest());
  const root = resolve(typeof a["repo-dir"] === "string" ? a["repo-dir"] : spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim() || process.cwd());
  const say = (l) => console.log(l);
  const fail = (code, msg) => { console.error(`custom-verify: ${msg}`); process.exit(code); };
  const name = a.validate ?? a.run ?? a.up ?? a.down ?? a["check-output"];
  if (a.migrate) {
    if (typeof a.migrate !== "string") fail(2, "--migrate takes ui or telemetry");
    let m;
    try { m = migrateBuiltin(root, a.migrate); } catch (e) { say(`MIGRATE: refused — ${e.message}`); process.exit(1); }
    if (!a["dry-run"]) { mkdirSync(dirname(m.to), { recursive: true }); writeFileSync(m.to, m.text); rmSync(m.from); }
    say(`MIGRATE: ${a["dry-run"] ? "would move" : "moved"} ${m.from.replace(`${root}/`, "")} → ${m.to.replace(`${root}/`, "")}`);
    return;
  }
  if (a.list) {
    const names = witnessNames(root);
    for (const n of names) { const w = loadWitness(root, n); say(`WITNESS: ${n} — driver ${w.manifest?.driver ?? "?"} · ${w.source}${w.manifest?.description ? ` · ${w.manifest.description}` : ""}`); }
    say(`CUSTOM: ${names.length ? names.join(", ") : "none"}`);
    return;
  }
  if (a.resolve) {
    if (typeof a.intent !== "string") fail(2, "--resolve needs --intent <file>");
    const { parseIntent } = await findIntent();
    const intent = parseIntent(readFileSync(a.intent, "utf8"));
    if (intent.problems.length) fail(1, `intent is invalid — ${intent.problems[0]}`);
    let changed = a["changed-file"].filter((f) => typeof f === "string");
    if (!changed.length && typeof a.base === "string") changed = spawnSync("git", ["diff", "--no-renames", "--name-only", `${a.base}...HEAD`], { cwd: root, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    const r = route({ criteria: intent.criteria, root, changed });
    const lines = [];
    for (const [n, ids] of r.witnesses) {
      const w = loadWitness(root, n);
      lines.push(w ? `WITNESS: ${n} — driver ${w.manifest?.driver ?? "?"} · ${ids.join(",")} · ${w.source}`
        : BUILTIN_ALIAS[n] ? `WITNESS: ${n} — driver ${n} · ${ids.join(",")} · built-in defaults (no ${BUILTIN_ALIAS[n].file})`
        : `WITNESS: ${n} — missing · ${ids.join(",")} · no config for it`);
    }
    for (const s of r.suggest) lines.push(`SUGGEST: ${s.name} applies to this diff (${s.file}) but no criterion has proof: custom ${s.name}`);
    const custom = [...r.witnesses].filter(([n]) => !BUILTIN_ALIAS[n]);
    if (a.json) say(JSON.stringify({ witnesses: Object.fromEntries(r.witnesses), suggest: r.suggest, custom: Object.fromEntries(custom) }));
    else {
      lines.forEach(say);
      say(`CUSTOM: ${custom.map(([n, ids]) => `${n}(${ids.join(",")})`).join(" ") || "none"}`);
    }
    return;
  }
  if (!name || name === true) fail(2, "pass one of --list, --validate <name>, --resolve, --up/--down/--run/--check-output <name>");
  const w = loadWitness(root, name);
  if (!w) { say(`WITNESS: missing — no .agents/aw/verify/${name}/verify.yml (or verify/${name}.yml)`); process.exit(1); }
  const problems = validateManifest(w, root);
  if (a.validate) {
    say(problems.length ? `WITNESS: invalid — ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ""}` : `WITNESS: ok — ${name} (${w.manifest.driver}, ${w.source})`);
    problems.slice(1).forEach((p) => console.error(`  ${p}`));
    process.exit(problems.length ? 1 : 0);
  }
  if (typeof a.out !== "string") fail(2, "--out <dir> is required");
  const out = resolve(a.out);
  mkdirSync(out, { recursive: true });
  // Teardown needs only a manifest that parses; every other mode needs a valid one.
  if (problems.length && !a.down) { say(`RUN: blocked — ${name}: ${problems[0]}`); process.exit(1); }
  let ids = [];
  let criteria = [];
  if (!a.down) {
    if (typeof a.intent !== "string") fail(2, "--intent <file> is required");
    const { parseIntent } = await findIntent();
    const intent = parseIntent(readFileSync(a.intent, "utf8"));
    criteria = criteriaOf(w, intent.criteria);
    ids = criteria.map((c) => c.id);
    if (!ids.length) { say(`RUN: nothing — no criterion has proof: custom ${name}`); return; }
  }
  const criteriaFile = join(out, "criteria.json");
  const ctx = { cwd: root, root, out, split: !!a.up, env: witnessEnv(w, { root, out, ids, head: typeof a.head === "string" ? a.head : undefined, criteriaFile }) };
  if (a.up || a.run) {
    if (await recover(w, ctx)) console.error(`custom-verify: tore down an unfinished earlier run in ${out}`);
    freshOut(out);
    writeFileSync(criteriaFile, JSON.stringify(criteria.map(({ id, kind, target, statement }) => ({ id, kind, target, statement })), null, 2));
  }
  const prefix = ctx.env.AW_VERIFY_FINDING_PREFIX;
  const finish = () => {
    const c = checkOutput({ out, ids, prefix, root, since: readState(out).started_at ?? null });
    const v = verdict(c);
    let mergeError = null;
    if (typeof a["merge-into"] === "string" && !c.problems.length) { try { mergeInto(resolve(a["merge-into"]), { name, rows: c.rows, findings: c.findings }); } catch (e) { mergeError = e.message; } }
    c.problems.forEach((p) => console.error(`  ${p}`));
    say(`OUTPUT: ${mergeError ? "inconclusive" : v} — ${ids.map((id) => `${id} ${c.rows.get(id)?.result ?? "missing"}`).join(" · ")}${c.problems.length ? ` · ${c.problems.length} problem${c.problems.length === 1 ? "" : "s"}` : ""}${mergeError ? ` · ${mergeError}` : ""}`);
    return mergeError ? "inconclusive" : v;
  };
  if (a.up) { const r = await up(w, ctx); say(r.ok ? `RUN: up — ${name}` : `RUN: blocked — ${r.why}`); process.exit(r.ok ? 0 : 1); }
  if (a.down) { const r = await down(w, ctx); say(r.ok ? `RUN: down — ${name}` : `RUN: down — ${name}; teardown failed: ${r.failed.join(", ")}`); process.exit(r.ok ? 0 : 1); }
  if (a["check-output"]) { const v = finish(); process.exit(v === "pass" ? 0 : 1); }
  if (w.manifest.driver !== "command") fail(2, `--run drives the command driver; a ${w.manifest.driver} witness runs --up, the dispatch, --down, then --check-output`);

  // One process owns the whole run, so an interrupt tears down before it exits.
  const live = new Set();
  let tornDown = false;
  const teardown = async () => { if (tornDown) return { ok: true, failed: [] }; tornDown = true; return down(w, ctx); };
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => { live.forEach((c) => { try { process.kill(-c.pid, "SIGKILL"); } catch { /* gone */ } }); const t = await teardown(); say(`RUN: inconclusive — interrupted by ${sig}${t.ok ? "" : `; teardown failed: ${t.failed.join(", ")}`}`); process.exit(130); });
  const u = await up(w, { ...ctx, track: live });
  let v = "blocked";
  let reason = u.why;
  let td = { ok: true, failed: [] };
  try {
    if (u.ok) {
      const budget = w.manifest.run.timeout_seconds ?? 600;
      const r = await sh(w.manifest.run.command, { ...ctx, log: "run", timeout: budget, reap: true, track: live });
      if (r.timedOut) { v = "inconclusive"; reason = `the run hit its ${budget} s budget`; }
      else if (r.code !== 0) { v = "inconclusive"; reason = `the script exited ${r.code}; its rows are not trusted (logs/run.log)`; }
    }
  } finally { td = await teardown(); }
  if (u.ok && !reason && td.ok) v = finish();
  else {
    if (u.ok && !reason && !td.ok) { v = "inconclusive"; reason = `teardown failed: ${td.failed.join(", ")}`; }
    else if (!td.ok) reason += `; teardown failed: ${td.failed.join(", ")}`;
    say(`RUN: ${v} — ${reason}`);
  }
  process.exit(v === "pass" ? 0 : 1);
}

// ─────────────── Self-test ───────────────

async function selfTest() {
  let pass = 0, failN = 0;
  const t = (name, cond, extra = "") => { if (cond) pass++; else { failN++; console.error(`FAIL ${name} ${extra}`); } };
  const tmp = mkdtempSync(join(tmpdir(), "custom-verify-"));
  try {
    const put = (rel, text) => { const f = join(tmp, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); return f; };
    const manifest = (extra = "") => `version: 1\ndriver: command\nrun:\n  command: node .agents/aw/verify/rig/probe.mjs\n${extra}`;
    put(".agents/aw/verify/rig/verify.yml", manifest("applies:\n  paths: ['rig/**']\nenvironment:\n  setup:\n    - 'touch {out}/up'\n  ready: { run: 'test -f {out}/up', timeout_seconds: 5 }\n  teardown:\n    - 'rm -f {out}/up; touch {out}/torn'\n  lock: rig\n"));
    put(".agents/aw/verify/rig/probe.mjs", `import { appendFileSync, writeFileSync } from "node:fs";
const out = process.env.AW_VERIFY_OUT, ids = process.env.AW_VERIFY_IDS.split(",");
const now = new Date().toISOString().replace(/\\.\\d+Z$/, "Z");
writeFileSync(out + "/measure.txt", "5.0 V\\n");
for (const id of ids) appendFileSync(out + "/probes.jsonl", JSON.stringify({ id, result: process.env.RIG_RESULT || "pass", window_start: now, window_end: now, evidence: [out + "/measure.txt"] }) + "\\n");
if (process.env.RIG_FINDING) appendFileSync(out + "/findings.jsonl", JSON.stringify({ id: process.env.AW_VERIFY_FINDING_PREFIX + "-1", kind: "functional", severity: "high", source: ids[0], surface: "cli:rig", observed: "5.1 V", expected: "5.0 V", evidence: [out + "/measure.txt"], in_scope: true, status: "open" }) + "\\n");
`);
    const intent = put("intent.md", "<!-- intent:v1 -->\nDone when: x.\nDoor: two-way — x\n- AC-1 [cli:rig]{rig/**} Rig reads 5 V — proof: custom rig\n- AC-2 [ui:/x]{x/**} X shows — proof: ui\n<!-- /intent -->\n");
    const { parseIntent, RESERVED_WITNESS_NAMES } = await findIntent();
    const criteria = parseIntent(readFileSync(intent, "utf8")).criteria;

    // The two lists must not drift: every name intent reserves is a refused witness name or a built-in alias here, and nothing else is.
    t("the reserved names here and in intent.mjs are the same set", [...RESERVED_NAMES, ...Object.keys(BUILTIN_ALIAS)].sort().join() === [...RESERVED_WITNESS_NAMES].sort().join(), `${RESERVED_NAMES} + ${Object.keys(BUILTIN_ALIAS)} vs ${RESERVED_WITNESS_NAMES}`);

    // Loading and validation
    t("a folder witness loads", loadWitness(tmp, "rig")?.source === "verify/rig/verify.yml");
    t("a missing witness is null", loadWitness(tmp, "nope") === null);
    t("a valid manifest has no problems", validateManifest(loadWitness(tmp, "rig"), tmp).length === 0, JSON.stringify(validateManifest(loadWitness(tmp, "rig"), tmp)));
    const bad = (m, text) => validateManifest({ name: "x", source: "x", dir: tmp, folder: false, manifest: m }, tmp).some((p) => p.includes(text));
    t("✗ an unknown key is refused", bad({ driver: "command", run: { command: "true" }, color: 1 }, "unknown key color"));
    t("applies.required takes a boolean only", bad({ driver: "command", run: { command: "true" }, applies: { required: "yes" } }, "applies.required must be true or false") && !bad({ driver: "command", run: { command: "true" }, applies: { required: true, paths: ["a/**"] } }, "applies"));
    t("✗ a command driver needs run.command", bad({ driver: "command", run: {} }, "run.command is required"));
    t("✗ a command that names a missing script is refused", bad({ driver: "command", run: { command: "node nope.mjs" } }, "nope.mjs, which does not exist"));
    t("✗ ui is a built-in name", bad({ driver: "ui" }, "only the witness named ui"));
    t("✗ setup with no teardown leaves things running", bad({ driver: "command", run: { command: "true" }, environment: { setup: ["a"] } }, "without environment.teardown"));
    t("✗ env: must name an environment", bad({ driver: "command", run: { command: "true" }, env: "local" }, "needs .agents/aw/environments.yml"));
    t("✗ an agent witness needs its instructions file", validateManifest({ name: "x", source: "x", dir: tmp, folder: true, manifest: { driver: "agent", run: {} } }, tmp).some((p) => p.includes("instructions.md")));
    put(".agents/aw/ui.yml", "version: 1\ndriver: auto\n");
    const alias = loadWitness(tmp, "ui");
    t("ui.yml is the alias of the built-in ui witness", alias.source === "alias ui.yml" && alias.manifest.driver === "ui" && alias.manifest.config.driver === "auto" && validateManifest(alias, tmp).length === 0);

    t("effectiveConfig reads the alias file whole", effectiveConfig(tmp, "ui").driver === "auto");
    put(".agents/aw/verify/ui/verify.yml", "version: 1\ndriver: ui\nconfig:\n  driver: chrome\n  screenshots: false\n");
    t("a verify/ui manifest wins over ui.yml, and its config is the settings", effectiveConfig(tmp, "ui").driver === "chrome" && loadWitness(tmp, "ui").source === "verify/ui/verify.yml" && validateManifest(loadWitness(tmp, "ui"), tmp).length === 0);
    put(".agents/aw/verify/ui/verify.yml", "version: 1\ndriver: ui\nconfig:\n  colour: red\n");
    t("✗ a verify/ui config key the ui schema does not know is refused", validateManifest(loadWitness(tmp, "ui"), tmp).some((p) => p.includes("colour is not a ui.yml key")));
    t("✗ effectiveConfig refuses a name that is not built in", (() => { try { effectiveConfig(tmp, "rig"); return false; } catch { return true; } })());
    t("a repo with neither has no ui config", effectiveConfig(mkdtempSync(join(tmpdir(), "cv-empty-")), "ui") === null);
    rmSync(join(tmp, ".agents/aw/verify/ui"), { recursive: true, force: true });

    for (const n of ["ui", "telemetry"]) {
      put(`.agents/aw/verify/${n}/verify.yml`, readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "aw", "verify", n, "verify.yml"), "utf8"));
      const pr = validateManifest(loadWitness(tmp, n), tmp);
      t(`the shipped verify/${n}/verify.yml template is a valid ${n} witness`, pr.length === 0, JSON.stringify(pr));
      rmSync(join(tmp, `.agents/aw/verify/${n}`), { recursive: true, force: true });
    }

    {
      const mr = mkdtempSync(join(tmpdir(), "cv-mig-"));
      const mput = (rel, text) => { const f = join(mr, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
      mput(".agents/aw/ui.yml", "# yaml-language-server: $schema=https://example/ui.schema.json\n# the browser witness\nversion: 1\nsurface:\n  include: ['apps/web/**']\ndriver: auto\nverify:\n  rules:\n    - { paths: ['apps/web/**'], env: preview }\n  default: { env: checks }\n");
      const mg = migrateBuiltin(mr, "ui");
      t("migrate: the settings read back identically under config", JSON.stringify(parseYaml(mg.text).config) === JSON.stringify((() => { const o = parseYaml(readFileSync(join(mr, ".agents/aw/ui.yml"), "utf8")); delete o.version; return o; })()) && parseYaml(mg.text).driver === "ui");
      t("migrate: comments stay, the old schema header goes", mg.text.includes("# the browser witness") && !mg.text.includes("ui.schema.json"));
      const dry = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--repo-dir", mr, "--migrate", "ui", "--dry-run"], { encoding: "utf8" });
      t("migrate --dry-run changes nothing", /would move/.test(dry.stdout) && existsSync(join(mr, ".agents/aw/ui.yml")) && !existsSync(join(mr, ".agents/aw/verify/ui/verify.yml")));
      const real = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--repo-dir", mr, "--migrate", "ui"], { encoding: "utf8" });
      t("migrate moves the file, and the readers see the same settings", /moved/.test(real.stdout) && !existsSync(join(mr, ".agents/aw/ui.yml")) && effectiveConfig(mr, "ui").verify.default.env === "checks" && validateManifest(loadWitness(mr, "ui"), mr).length === 0, real.stdout + real.stderr);
      mput(".agents/aw/telemetry.yml", "version: 1\nbackend: logs\n");
      mput(".agents/aw/verify/telemetry/verify.yml", "version: 1\ndriver: telemetry\n");
      t("✗ migrate refuses when verify/<name> already exists", (() => { try { migrateBuiltin(mr, "telemetry"); return false; } catch (e) { return /already exists/.test(e.message); } })());
      rmSync(mr, { recursive: true, force: true });
    }

    // Routing
    const r = route({ criteria, root: tmp, changed: ["rig/a.c"] });
    t("custom <name> and ui route to their witnesses", r.witnesses.get("rig")?.join() === "AC-1" && r.witnesses.get("ui")?.join() === "AC-2");
    t("a diff in applies.paths whose criteria forgot the witness is suggested", route({ criteria: [], root: tmp, changed: ["rig/a.c"] }).suggest[0]?.name === "rig");
    t("a diff outside applies.paths suggests nothing", route({ criteria, root: tmp, changed: ["docs/a.md"] }).suggest.length === 0 && route({ criteria: [], root: tmp, changed: ["docs/a.md"] }).suggest.length === 0);

    // Output contract
    const o = join(tmp, "o1"); mkdirSync(o);
    const now = "2026-01-02T03:04:05Z";
    writeFileSync(join(o, "e.txt"), "x");
    const row = (x) => JSON.stringify({ id: "AC-1", result: "pass", window_start: now, window_end: now, evidence: [join(o, "e.txt")], ...x });
    const chk = (probes, findings, ids = ["AC-1"]) => { writeFileSync(join(o, "probes.jsonl"), probes); rmSync(join(o, "findings.jsonl"), { force: true }); if (findings) writeFileSync(join(o, "findings.jsonl"), findings); return checkOutput({ out: o, ids, prefix: "RIG", root: tmp }); };
    t("a good probe row passes the contract", verdict(chk(`${row()}\n`)) === "pass");
    t("✗ a criterion with no row is inconclusive", verdict(chk("")) === "inconclusive" && chk("").problems[0].includes("no probe row"));
    t("✗ a pass with no evidence file is refused", chk(`${row({ evidence: [] })}\n`).problems[0].includes("cites what it measured"));
    t("✗ evidence that does not exist is refused", chk(`${row({ evidence: [join(o, "gone.txt")] })}\n`).problems[0].includes("does not exist"));
    t("✗ a window that is not UTC ISO is refused", chk(`${row({ window_start: "yesterday" })}\n`).problems[0].includes("window_start"));
    t("✗ a skipped row needs a reason", chk(`${row({ result: "skipped", evidence: [] })}\n`).problems[0].includes("needs a reason"));
    t("a skipped row with a reason is allowed, but all-skipped is inconclusive", verdict(chk(`${row({ result: "skipped", evidence: [], reason: "no device" })}\n`)) === "inconclusive");
    t("✗ two rows for one criterion are refused", chk(`${row()}\n${row()}\n`).problems.some((p) => p.includes("second row")));
    t("a fail row is a fail", verdict(chk(`${row({ result: "fail" })}\n`)) === "fail");
    t("✗ an unknown id is refused", chk(`${row({ id: "AC-9" })}\n`).problems[0].includes("not a criterion of this witness"));
    const finding = (x) => JSON.stringify({ id: "RIG-1", kind: "functional", severity: "high", source: "AC-1", surface: "cli:rig", observed: "a", expected: "b", evidence: [], in_scope: true, status: "open", ...x });
    t("an open high finding fails a passing probe", verdict(chk(`${row()}\n`, `${finding()}\n`)) === "fail");
    t("a fixed finding does not", verdict(chk(`${row()}\n`, `${finding({ status: "fixed" })}\n`)) === "pass");
    t("✗ a finding id outside the witness's prefix is refused", chk(`${row()}\n`, `${finding({ id: "F-1" })}\n`).problems[0].includes("RIG-1"));
    t("✗ an unknown finding kind is refused", chk(`${row()}\n`, `${finding({ kind: "weird" })}\n`).problems[0].includes("kind must be"));

    // Merge into the run's own files, in the shape the report reads
    const run = join(tmp, "verify-run");
    writeFileSync(join(o, "shot.png"), "x");
    const merged = chk(`${row({ evidence: [join(o, "e.txt"), join(o, "shot.png")] })}\n`, `${finding({ status: "fixed" })}\n`);
    mergeInto(run, { name: "rig", rows: merged.rows, findings: merged.findings });
    const prow = JSON.parse(readFileSync(join(run, "probes.jsonl"), "utf8"));
    t("an image becomes a screenshot, the rest stays evidence", prow.screenshots.length === 1 && prow.evidence.length === 1 && prow.witness === "rig");
    mergeInto(run, { name: "rig", rows: merged.rows, findings: merged.findings });
    t("a re-run replaces this witness's rows and findings, never duplicates", readFileSync(join(run, "probes.jsonl"), "utf8").trim().split("\n").length === 1 && readFileSync(join(run, "findings.jsonl"), "utf8").trim().split("\n").length === 1);
    let clash = false; try { mergeInto(run, { name: "other", rows: merged.rows, findings: merged.findings }); } catch { clash = true; }
    t("✗ a finding id another witness already holds is refused", clash);
    t("a skipped row beside a pass is partial, not pass", verdict(chk(`${row()}\n${row({ id: "AC-2", result: "skipped", evidence: [], reason: "no device" })}\n`, null, ["AC-1", "AC-2"])) === "partial");
    t("✗ an empty evidence file is refused", (() => { writeFileSync(join(o, "empty.txt"), ""); return chk(`${row({ evidence: [join(o, "empty.txt")] })}\n`).problems[0].includes("is empty"); })());
    t("✗ real-date check: window_end before window_start by Date.parse", chk(`${row({ window_start: "2026-01-02T03:04:05.500Z", window_end: "2026-01-02T03:04:05Z" })}\n`).problems.some((x) => x.includes("window_end is before")));
    t("a later fractional second is not flagged as before", chk(`${row({ window_start: "2026-01-02T03:04:05Z", window_end: "2026-01-02T03:04:05.500Z" })}\n`).problems.length === 0);
    t("✗ evidence older than the run is a leftover", (() => { const old = join(o, "old.txt"); writeFileSync(old, "x"); utimesSync(old, 1000, 1000); writeFileSync(join(o, "probes.jsonl"), `${row({ evidence: [old] })}\n`); return checkOutput({ out: o, ids: ["AC-1"], prefix: "RIG", root: tmp, since: Date.now() }).problems.some((x) => x.includes("older than this run")); })());
    t("validate: ready.timeout_seconds 3s is refused", validateManifest({ name: "x", source: "x", dir: tmp, folder: false, manifest: { driver: "command", run: { command: "true" }, environment: { setup: ["a"], teardown: ["b"], ready: { run: "true", timeout_seconds: "3s" } } } }, tmp).some((x) => x.includes("ready.timeout_seconds")));
    t("✗ validate: a name intent reserves is refused, ui stays an alias", ["test", "api", "human", "custom"].every((n) => validateManifest({ name: n, source: "x", dir: tmp, folder: false, manifest: { driver: "command", run: { command: "true" } } }, tmp).some((x) => x.includes("built-in proof method"))) && !bad({ driver: "ui" }, "built-in proof method"));
    t("validate: a witness named f collides with the browser prefix", validateManifest({ name: "f", source: "x", dir: tmp, folder: false, manifest: { driver: "command", run: { command: "true" } } }, tmp).some((x) => x.includes("finding prefix")));

    // The lock
    const base = join(tmp, "locks");
    t("a lock is taken once", acquireLock("a", { base }).ok && !acquireLock("a", { base }).ok);
    releaseLock("a", { base });
    t("a released lock is free", acquireLock("a", { base }).ok);
    releaseLock("a", { base });
    mkdirSync(join(base, "dead"), { recursive: true }); writeFileSync(join(base, "dead", "owner"), JSON.stringify({ pid: 2147483646, out: "x", at: Date.now(), lease: false }));
    t("a lock whose owner is gone is taken over", acquireLock("dead", { base }).ok);
    const leaseHeld = acquireLock("lease", { base, out: "/run/a", lease: true, pid: 2147483646 });
    t("a lease outlives its process: a dead pid does not free it", leaseHeld.ok && !acquireLock("lease", { base, out: "/run/b", lease: true }).ok);
    t("✗ a late release by another run does not free the lease", releaseLock("lease", { base, out: "/run/b" }) === false && !acquireLock("lease", { base }).ok);
    t("the owning run releases it", releaseLock("lease", { base, out: "/run/a" }) === true && acquireLock("lease", { base }).ok);
    releaseLock("lease", { base });
    // Six processes find the same expired lease at once: exactly one may end up holding the lock.
    // The winner holds by lease, because a pid-held lock whose process already exited is rightly taken over by a late starter.
    const racer = `const m = await import(process.env.CV_MODULE); while (Date.now() < Number(process.env.CV_START)) {} process.stdout.write(m.acquireLock("race", { base: process.env.CV_BASE, lease: true }).ok ? "1" : "0");`;
    const holders = [];
    for (let trial = 0; trial < 5; trial++) {
      const rbase = join(tmp, `race${trial}`);
      mkdirSync(join(rbase, "race"), { recursive: true });
      writeFileSync(join(rbase, "race", "owner"), JSON.stringify({ pid: 1, out: "x", at: 0, lease: true, leaseSeconds: 1 }));
      const start = Date.now() + 600;
      const results = await Promise.all(Array.from({ length: 6 }, () => new Promise((done) => {
        let outText = "";
        const c = spawn(process.execPath, ["--input-type=module", "-e", racer], { env: { ...process.env, CV_MODULE: import.meta.url, CV_START: String(start), CV_BASE: rbase }, stdio: ["ignore", "pipe", "inherit"] });
        c.stdout.on("data", (d) => { outText += d; });
        c.on("close", () => done(outText));
      })));
      holders.push(results.filter((r) => r === "1").length);
    }
    t("✗ six waiters on one expired lease never give it to two runs", holders.every((n) => n === 1), `holders per trial: ${holders.join(",")}`);

    // A whole run: up → script → down → check, through the CLI
    const cli = (args, env = {}) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--repo-dir", tmp, ...args], { encoding: "utf8", env: { ...process.env, INTENT_DIR: join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "workflow", "intent"), ...env } });
    const o2 = join(tmp, "o2");
    const ok = cli(["--run", "rig", "--intent", intent, "--out", o2, "--merge-into", join(tmp, "m2")]);
    t("--run passes end to end", ok.status === 0 && /^OUTPUT: pass — AC-1 pass$/m.test(ok.stdout), ok.stdout + ok.stderr);
    t("teardown ran and the lock is released", existsSync(join(o2, "torn")) && !existsSync(join(o2, "up")) && acquireLock("rig").ok);
    releaseLock("rig");
    // A split run that crashed between --up and --down: its lease lock and state.json must not block the next --up.
    const o7 = join(tmp, "o7"); mkdirSync(o7);
    acquireLock("rig", { out: o7, lease: true });
    writeState(o7, { started: true, lock: "rig", split: true });
    const again = cli(["--up", "rig", "--intent", intent, "--out", o7]);
    t("✗ --up after a crashed split run tears it down instead of being blocked by its lease", again.status === 0 && /^RUN: up — rig$/m.test(again.stdout) && existsSync(join(o7, "torn")), again.stdout + again.stderr);
    t("--down after that --up releases the lease", cli(["--down", "rig", "--out", o7]).status === 0 && acquireLock("rig").ok);
    releaseLock("rig");
    // A truncated state.json must stop --down with exit 2 instead of reading as no state and skipping the teardown.
    const o8 = join(tmp, "o8"); mkdirSync(o8);
    writeFileSync(join(o8, "state.json"), '{"started": tr');
    const corrupt = cli(["--down", "rig", "--out", o8]);
    t("✗ --down with a corrupt state.json exits 2 and names the file", corrupt.status === 2 && /state\.json is not valid JSON/.test(corrupt.stderr), corrupt.status + corrupt.stderr);
    t("--down with no state.json is still a no-op that exits 0", cli(["--down", "rig", "--out", join(tmp, "o9")]).status === 0);
    t("the run's own probes.jsonl got the row", /"witness":"rig"/.test(readFileSync(join(tmp, "m2", "probes.jsonl"), "utf8")));
    const o3 = join(tmp, "o3");
    const bad3 = cli(["--run", "rig", "--intent", intent, "--out", o3], { RIG_RESULT: "fail", RIG_FINDING: "1" });
    t("a failing witness exits 1 and still tears down", bad3.status === 1 && /^OUTPUT: fail/m.test(bad3.stdout) && existsSync(join(o3, "torn")), bad3.stdout + bad3.stderr);
    put(".agents/aw/verify/rig/verify.yml", manifest("environment:\n  preconditions:\n    - { name: tool, run: 'exit 1', why: install the tool }\n"));
    const o4 = join(tmp, "o4");
    const pre = cli(["--run", "rig", "--intent", intent, "--out", o4]);
    t("a failed precondition blocks the run and starts nothing", pre.status === 1 && /^RUN: blocked — precondition "tool" failed: install the tool$/m.test(pre.stdout) && !existsSync(join(o4, "probes.jsonl")), pre.stdout);
    put(".agents/aw/verify/rig/verify.yml", manifest() + "environment:\n  setup: ['exit 1']\n  teardown: ['touch {out}/torn']\n");
    const o5 = join(tmp, "o5");
    const su = cli(["--run", "rig", "--intent", intent, "--out", o5]);
    t("a failed setup still runs teardown", su.status === 1 && /RUN: blocked — setup/.test(su.stdout) && existsSync(join(o5, "torn")), su.stdout);
    put(".agents/aw/verify/rig/verify.yml", manifest("  timeout_seconds: 1\n"));
    put(".agents/aw/verify/rig/probe.mjs", "await new Promise((r) => setTimeout(r, 4000));\n");
    const slow = cli(["--run", "rig", "--intent", intent, "--out", join(tmp, "o6")]);
    t("a run over its budget is inconclusive, never a pass", slow.status === 1 && /^RUN: inconclusive — the run hit its 1 s budget$/m.test(slow.stdout), slow.stdout);
    const res = cli(["--resolve", "--intent", intent, "--changed-file", "rig/a.c"]);
    t("--resolve prints the routing and the custom line", /^WITNESS: rig — driver command · AC-1 · verify\/rig\/verify\.yml$/m.test(res.stdout) && /^WITNESS: ui — driver ui · AC-2 · alias ui\.yml$/m.test(res.stdout) && /^CUSTOM: rig\(AC-1\)$/m.test(res.stdout), res.stdout + res.stderr);
    const asJson = cli(["--resolve", "--intent", intent, "--changed-file", "rig/a.c", "--json"]);
    t("✗ --resolve --json prints one JSON object and nothing else", (() => { try { const j = JSON.parse(asJson.stdout); return j.custom.rig.join() === "AC-1" && j.witnesses.ui.join() === "AC-2"; } catch { return false; } })(), asJson.stdout);
    t("--validate says ok or invalid on one line", /^WITNESS: ok — rig/.test(cli(["--validate", "rig"]).stdout) && /^WITNESS: missing/.test(cli(["--validate", "nope"]).stdout));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`custom-verify self-test: ${pass} passed, ${failN} failed`);
  return failN === 0 ? 0 : 1;
}

const isMain = () => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain()) main().catch((e) => { console.error(`custom-verify: ${e.message}`); process.exit(2); });
