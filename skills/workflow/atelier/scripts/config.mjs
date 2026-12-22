#!/usr/bin/env node
// config.mjs — the repo's Atelier configuration: `.agents/aw/atelier.yml` over the skill's atelier.defaults.yml,
// validated against atelier.schema.json. Checks and human rules only add: both lists are appended to the defaults,
// never replaced, and the built-in human rules live in merge-gate.mjs and approval-wait.mjs, out of the config's
// reach. The settings moved over from merge.yml / preflight.yml behave as they did there and can loosen a run.
//
//   node config.mjs --explain  [--repo-dir <path>]            the merged config as JSON, and where it came from
//   node config.mjs --validate [--repo-dir <path>]            CONFIG: valid|none|invalid; exit 2 when invalid
//   node config.mjs --adapters [--repo-dir <path>]            ADAPTERS: build <a> (<src>) · verify <a> (<src>)
//   node config.mjs --explain  [--repo-dir <path>]            also prints FROM: <key> = <value> (<file>) for every non-default key
//   node config.mjs --setup    [--repo-dir <path>] [--preset aw|none] [--flags yes|no]   write or extend .agents/aw/atelier.yml; never rewrites a key;
//        a fresh file needs a preset and a flags answer: without both it prints SETUP_ASK and writes nothing. aw pins aw and aw-verify
//        (atelier.aw.example.yml); none pins no adapter, so each person's builder applies (rules/build.md § Who builds)
//   node config.mjs --eval --at <hook> (--pr <url> | --facts-file <json>) [--gate-file <json>]
//        prints `CHECK_RUN: <name>` per check that runs at <hook>, `HUMAN: <need> — <name>: <why>` per matching rule
//   node config.mjs --run  --at <hook> (--pr <url> | --facts-file <json>) [--gate-file <json>] [--merge-sha <sha>]
//                          [--accept-skip <name,…>]
//        runs the checks; `CHECK_RESULT:` per check, then `CHECKS: pass|fail|human|hold — <reason>`
//        exit 0 pass, 1 fail (a block check failed), 3 hold, 5 human, 2 error
//   node config.mjs --rollback [--repo-dir <path>] [--repo <owner/name>]   ROLLBACK: auto|ask|never — <source>
//   node config.mjs --amend   [--repo-dir <path>]            AMEND: off|two-way|flag-contained — <source>; Build passes it to intent.mjs --amend --max-door
//   node config.mjs --self-test
//
// Exit 2 on any config this script cannot read: a run never proceeds on a misread config.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { globToRegExp, isMain, makeTester, parseArgs, skillDir } from "./lib.mjs";
import { markProofReadiness } from "./telemetry.mjs";

const SKILL_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_FILE = join(".agents", "aw", "atelier.yml");
export const SCHEMA_URL = "https://raw.githubusercontent.com/mthines/agent-skills/main/skills/workflow/atelier/atelier.schema.json";
export const HOOKS = ["build.before", "build.after", "ready.after-review", "ready.after-proof", "merge.before", "deliver.after-pipeline", "deliver.after-verify"];
export const PRE_BUILD = "build.before";
export const CHECK_STATUSES = ["pass", "fail", "hold", "skip"];
export const RUN_EXIT = { pass: 0, fail: 1, hold: 3, human: 5 };
const GATE_FACTS = ["user_visible", "door", "flagged"];
const APPENDED_LISTS = ["checks", "human"];

let yamlModule;
async function parseYaml(text) {
	yamlModule ??= await import(pathToFileURL(join(skillDir("deployment-verify", "testing", "DEPLOYMENT_VERIFY_DIR"), "scripts", "yaml-lite.mjs")).href);
	return yamlModule.parseYaml(text);
}

export const loadSchema = () => JSON.parse(readFileSync(join(SKILL_ROOT, "atelier.schema.json"), "utf8"));
export const loadDefaults = async () => parseYaml(readFileSync(join(SKILL_ROOT, "atelier.defaults.yml"), "utf8"));

// ─────────────── Validation: the JSON Schema keywords atelier.schema.json uses, nothing more ───────────────

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const at = (path, key) => (typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key);

export function validate(schema, doc) {
	const errors = [];
	const resolve = (node) => (node?.$ref ? { ...schema.$defs[node.$ref.split("/").pop()], ...Object.fromEntries(Object.entries(node).filter(([k]) => k !== "$ref")) } : node);
	const walk = (raw, v, path) => {
		const s = resolve(raw);
		const err = (m) => errors.push(`${path || "(root)"}: ${m}`);
		if (s.const !== undefined && v !== s.const) return err(`must be ${JSON.stringify(s.const)}, got ${JSON.stringify(v)}`);
		if (s.enum && !s.enum.includes(v)) return err(`must be one of ${s.enum.join(", ")}, got ${JSON.stringify(v)}`);
		const t = typeOf(v);
		if (s.type && !(s.type === t || (s.type === "number" && t === "integer"))) return err(`must be ${s.type}, got ${t}`);
		if (t === "string") {
			if (s.minLength !== undefined && v.length < s.minLength) err(`must not be empty`);
			if (s.pattern && !new RegExp(s.pattern).test(v)) err(`must match ${s.pattern}, got ${JSON.stringify(v)}`);
		}
		if (t === "integer" || t === "number") {
			if (s.minimum !== undefined && v < s.minimum) err(`must be at least ${s.minimum}, got ${v}`);
			if (s.maximum !== undefined && v > s.maximum) err(`must be at most ${s.maximum}, got ${v}`);
		}
		if (t === "array") {
			if (s.minItems !== undefined && v.length < s.minItems) err(`needs at least ${s.minItems} item(s)`);
			if (s.items) v.forEach((item, i) => walk(s.items, item, at(path, i)));
		}
		if (t === "object") {
			const keys = Object.keys(v);
			for (const [key, required] of Object.entries(s.dependentRequired ?? {})) {
				if (Object.hasOwn(v, key)) for (const other of required) if (!Object.hasOwn(v, other)) err(`${key} requires ${other}`);
			}
			if (s.minProperties !== undefined && keys.length < s.minProperties) err(`needs at least ${s.minProperties} key(s)`);
			for (const r of s.required ?? []) if (!Object.hasOwn(v, r)) err(`is missing required key ${r}`);
			for (const k of keys) {
				if (s.propertyNames) walk(s.propertyNames, k, at(path, k));
				if (s.properties && Object.hasOwn(s.properties, k)) walk(s.properties[k], v[k], at(path, k));
				else if (s.additionalProperties === false) err(`unknown key ${k}`);
				else if (typeof s.additionalProperties === "object") walk(s.additionalProperties, v[k], at(path, k));
			}
		}
	};
	walk(schema, doc, "");
	// build.before runs before any PR exists: no PR facts for a `when`, no {pr}/{head}/{merge_sha}/{repo} to fill.
	(Array.isArray(doc?.checks) ? doc.checks : []).forEach((c, i) => {
		if (c?.at !== PRE_BUILD) return;
		if (c.when !== undefined) errors.push(`checks[${i}]: a ${PRE_BUILD} check runs before any PR exists, so it cannot have a when`);
		if (/\{(pr|head|merge_sha|repo)\}/.test(String(c.run ?? ""))) errors.push(`checks[${i}]: a ${PRE_BUILD} check runs before any PR exists, so its run cannot use {pr}, {head}, {merge_sha}, or {repo}`);
	});
	for (const list of APPENDED_LISTS) {
		const seen = new Set();
		(Array.isArray(doc?.[list]) ? doc[list] : []).forEach((item, i) => {
			if (seen.has(item?.name)) errors.push(`${list}[${i}].name: ${item.name} is used twice in ${list}`);
			seen.add(item?.name);
		});
	}
	return errors;
}

// ─────────────── Load and merge ───────────────

// Maps merge key by key; `checks` and `human` are appended to the defaults, so a repo adds to them and never
// removes one; any other list (a glob list, wait_for) is a setting and replaces the default.
export function mergeConfig(defaults, repo, key = null) {
	if (repo === undefined) return defaults;
	if (APPENDED_LISTS.includes(key)) return [...(defaults ?? []), ...(repo ?? [])];
	if (typeOf(defaults) === "object" && typeOf(repo) === "object") {
		const out = { ...defaults };
		for (const [k, v] of Object.entries(repo)) out[k] = mergeConfig(defaults[k], v, key === null ? k : `${key}.${k}`);
		return out;
	}
	return repo;
}

class InvalidConfigError extends Error {}

// The repo's file, parsed and validated; null when it does not exist. Throws on a file that cannot be read.
export async function readRepoConfig(repoDir) {
	const path = join(repoDir, CONFIG_FILE);
	if (!existsSync(path)) return null;
	return parseRepoConfig(readFileSync(path, "utf8"));
}

export async function parseRepoConfig(text) {
	let doc;
	try {
		doc = (await parseYaml(text)) ?? {};
	} catch (e) {
		throw new InvalidConfigError(`${CONFIG_FILE} cannot be parsed: ${e.message}`);
	}
	const errors = validate(loadSchema(), doc);
	if (errors.length) throw new InvalidConfigError(`${CONFIG_FILE} is invalid: ${errors.join("; ")}`);
	return doc;
}

// `{ source, config }`: source is `atelier.yml` or `defaults`. The legacy merge.yml / preflight.yml are read by
// each script's own fallback when this returns source `defaults`, and the safety keys also through legacyMergeValue.
export async function loadConfig(repoDir, { defaults } = {}) {
	const base = defaults ?? (await loadDefaults());
	const repo = await readRepoConfig(repoDir);
	return { source: repo ? CONFIG_FILE : "defaults", config: mergeConfig(base, repo ?? undefined) };
}

export async function deploymentVerificationEnabled(repoDir) {
	return (await loadConfig(repoDir)).config.stages.deliver.verify === true;
}

// Whether this repo ships behind feature flags (stages.merge.flags, default true). false: nothing mentions flags.
export async function flagsEnabled(repoDir) {
	return (await loadConfig(repoDir)).config.stages.merge.flags !== false;
}

// The rollback plan policy (stages.merge.rollback): the test command and extra paths that need a plan.
export async function rollbackPolicy(repoDir) {
	const r = (await loadConfig(repoDir)).config.stages.merge.rollback ?? {};
	return { test: typeof r.test === "string" && r.test.trim() ? r.test.trim() : null, requireGlobs: Array.isArray(r.require_globs) ? r.require_globs : [] };
}

// The repo's scoped CI checks (stages.ready.ci.scoped_checks) compiled for prepare's ci-ran.mjs: [{ name: RegExp,
// paths: RegExp[], why, type: "status" | "check_run" }]. [] without an atelier.yml or a rule. Throws on an unreadable file or an invalid regex.
export async function scopedCiChecks(repoDir) {
	const rules = (await readRepoConfig(repoDir))?.stages?.ready?.ci?.scoped_checks ?? [];
	return rules.map((r) => {
		try {
			return { name: new RegExp(r.name, "i"), paths: r.paths.map(globToRegExp), why: r.why, type: r.type ?? "status" };
		} catch (e) {
			throw new InvalidConfigError(`${CONFIG_FILE} is invalid: stages.ready.ci.scoped_checks name ${JSON.stringify(r.name)}: ${e.message}`);
		}
	});
}

// The merged config when the repo has an atelier.yml, else null (the caller then reads its legacy file).
export async function atelierConfig(repoDir) {
	const repo = await readRepoConfig(repoDir);
	return repo ? mergeConfig(await loadDefaults(), repo) : null;
}

// ─────────────── The person's builder ───────────────
// The repo's atelier.yml is the team's policy. A person chooses only the builder, and only where the repo leaves
// adapters.build unset: ATELIER_BUILDER (Amp's personal setting) or ~/.config/atelier/profile.yml `builder:`.
export const PERSONAL_FILE = join(".config", "atelier", "profile.yml");
export const BUILDER = /^(aw|session|skill:[A-Za-z0-9._-]+|command:\S.*)$/;

export async function personalBuilder({ home = homedir(), env = process.env } = {}) {
	if (env.ATELIER_BUILDER) {
		if (!BUILDER.test(env.ATELIER_BUILDER)) throw new InvalidConfigError(`ATELIER_BUILDER ${JSON.stringify(env.ATELIER_BUILDER)} is not aw, session, skill:<name>, or command:<cmd>`);
		return { value: env.ATELIER_BUILDER, source: "ATELIER_BUILDER (personal setting)" };
	}
	const path = join(home, PERSONAL_FILE);
	if (!existsSync(path)) return null;
	const doc = (await parseYaml(readFileSync(path, "utf8"))) ?? {};
	const extra = Object.keys(doc).filter((k) => k !== "builder");
	if (extra.length) throw new InvalidConfigError(`~/${PERSONAL_FILE} sets ${extra.join(", ")}: a profile holds only builder; every other key is the repo's .agents/aw/atelier.yml`);
	if (doc.builder === undefined) return null;
	if (!BUILDER.test(String(doc.builder))) throw new InvalidConfigError(`~/${PERSONAL_FILE} builder ${JSON.stringify(doc.builder)} is not aw, session, skill:<name>, or command:<cmd>`);
	return { value: String(doc.builder), source: `~/${PERSONAL_FILE}` };
}

// The run's config: defaults → atelier.yml, then the person's builder where the repo pins none, with where each
// leaf came from.
export async function loadLayered(repoDir, { home = homedir(), env = process.env } = {}) {
	const defaults = await loadDefaults();
	const repo = await readRepoConfig(repoDir);
	const provenance = {};
	for (const [path] of leaves(defaults)) provenance[path] = "atelier.defaults.yml";
	for (const [path] of leaves(repo)) provenance[path] = CONFIG_FILE;
	let config = mergeConfig(defaults, repo ?? undefined);
	const mine = config.adapters?.build ? null : await personalBuilder({ home, env });
	if (mine) {
		config = mergeConfig(config, { adapters: { build: mine.value } });
		provenance["adapters.build"] = mine.source;
	}
	return { config, provenance };
}

const leaves = (o, prefix = "") => Object.entries(o ?? {}).flatMap(([k, v]) => (typeOf(v) === "object" ? leaves(v, `${prefix}${k}.`) : [[`${prefix}${k}`, v]]));

// The adapter for each stage and where it came from. An unset build is aw when the aw skill is installed, otherwise
// session; an unset verify is aw-verify when that skill is installed, otherwise none (a person's word per criterion).
export function resolveAdapters(repoConfig, { awInstalled = awIsInstalled(), verifyInstalled = installed("aw-verify", "testing", "AW_VERIFY_DIR"), provenance = {} } = {}) {
	const set = repoConfig?.adapters ?? {};
	const from = (k) => provenance[`adapters.${k}`] ?? CONFIG_FILE;
	return {
		build: set.build ? { value: set.build, source: from("build") } : { value: awInstalled ? "aw" : "session", source: awInstalled ? "default: aw installed" : "default: aw not installed" },
		verify: set.verify ? { value: set.verify, source: from("verify") } : { value: verifyInstalled ? "aw-verify" : "none", source: verifyInstalled ? "default: aw-verify installed" : "default: aw-verify not installed" },
	};
}

function installed(name, category, envVar) {
	try {
		skillDir(name, category, envVar);
		return true;
	} catch {
		return false;
	}
}

const awIsInstalled = () => installed("aw", "workflow", "AW_DIR");

// merge.yml's value at legacyPath when the repo's atelier.yml does not set atelierPath (or does not exist), so an
// atelier.yml written by hand never silently drops a legacy safety setting; undefined otherwise.
export async function legacyMergeValue(repoDir, atelierPath, legacyPath) {
	const get = (o, p) => p.split(".").reduce((v, k) => v?.[k], o);
	if (get(await readRepoConfig(repoDir), atelierPath) !== undefined) return undefined;
	const path = join(repoDir, ".agents", "aw", "merge.yml");
	return existsSync(path) ? get((await parseYaml(readFileSync(path, "utf8"))) ?? {}, legacyPath) : undefined;
}

// ─────────────── Conditions ───────────────

export function needsGateFacts(cond) {
	if (!cond) return false;
	return GATE_FACTS.some((k) => k in cond) || [...(cond.all ?? []), ...(cond.any ?? []), ...(cond.not ? [cond.not] : [])].some(needsGateFacts);
}

// Every key in one object must hold. A gate fact that is absent is an error, never a guess.
export function evalCondition(cond, facts) {
	if (!cond) return true;
	const need = (k) => {
		if (facts[k] === undefined || facts[k] === null) throw new Error(`the condition reads ${k}, which needs the merge gate's facts (--gate-file or --pr)`);
		return facts[k];
	};
	for (const [k, v] of Object.entries(cond)) {
		const ok = {
			paths: () => (facts.files ?? []).some((f) => v.map(globToRegExp).some((re) => re.test(f))),
			user_visible: () => need("user_visible") === v,
			door: () => v.includes(need("door")),
			flagged: () => need("flagged") === v,
			diff_lines: () => (v.gt === undefined || facts.diff_lines > v.gt) && (v.lt === undefined || facts.diff_lines < v.lt),
			labels: () => (facts.labels ?? []).some((l) => v.includes(l)),
			all: () => v.every((c) => evalCondition(c, facts)),
			any: () => v.some((c) => evalCondition(c, facts)),
			not: () => !evalCondition(v, facts),
		}[k];
		if (!ok) throw new Error(`unknown condition key ${k}`);
		if (!ok()) return false;
	}
	return true;
}

// merge-gate.mjs's JSON → the three gate facts. `one-way-<tier>` → `<tier>`; `n/a` matches no door.
export function gateFacts(gate) {
	const tier = String(gate?.door?.tier ?? "n/a").replace(/^one-way-/, "");
	return { user_visible: !!gate?.user_visible, door: tier, flagged: !!gate?.has_flag_contract && !!gate?.flag };
}

export function matchHumanRules(rules, facts) {
	return (rules ?? []).filter((r) => evalCondition(r.when, facts));
}

export const humanLine = (r) => `HUMAN: ${r.need} — ${r.name}: ${r.why ?? "a person is needed"}`;

// ─────────────── PR facts ───────────────

const gh = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export function repoOfPr(pr) {
	const m = String(pr).match(/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/);
	return m ? m[1] : null;
}

// The merge gate's JSON from its printed output: the first `{` line through the first `}` line.
export function gateJsonFrom(stdout) {
	const m = String(stdout).match(/^\{\n[\s\S]*?\n\}$/m);
	if (!m) throw new Error("merge-gate.mjs printed no JSON");
	return JSON.parse(m[0]);
}

const gateFileFacts = (path) => gateFacts(gateJsonFrom(readFileSync(path, "utf8")));

// A gate JSON judges one head (`ci.head`); an --early gate read no CI and names none. Either way, a gate file that
// does not name the PR's head is another run's answer, and reading it would judge facts the head no longer has.
export function assertGateHead(gate, head) {
	const judged = gate?.ci?.head;
	if (!judged || !head || !(judged.startsWith(head) || head.startsWith(judged))) {
		throw new Error(`the gate file judged ${judged ? judged.slice(0, 7) : "no head (an --early or --contract-only gate)"}, not the PR head ${head ? head.slice(0, 7) : "(unknown)"}: run merge-gate.mjs --pr on the live head and pass its output`);
	}
}

export function prFacts(pr, { gateFile = null, needGate = false, repoDir = process.cwd() } = {}) {
	const v = JSON.parse(gh(["pr", "view", pr, "--json", "files,labels,additions,deletions,headRefOid,mergeCommit"]));
	const facts = {
		files: (v.files ?? []).map((f) => f.path),
		labels: (v.labels ?? []).map((l) => l.name),
		diff_lines: (v.additions ?? 0) + (v.deletions ?? 0),
		head: v.headRefOid ?? null,
		merge_sha: v.mergeCommit?.oid ?? null,
	};
	if (gateFile) {
		const gate = gateJsonFrom(readFileSync(gateFile, "utf8"));
		assertGateHead(gate, facts.head);
		return { ...facts, ...gateFacts(gate) };
	}
	if (!needGate) return facts;
	const r = spawnSync(process.execPath, [join(SKILL_ROOT, "scripts", "merge-gate.mjs"), "--pr", pr, "--contract-only", "--repo-dir", repoDir], { encoding: "utf8" });
	if (r.status === 2) throw new Error(`merge-gate.mjs --contract-only failed: ${(r.stderr || "").trim().slice(0, 300)}`);
	return { ...facts, ...gateFacts(gateJsonFrom(r.stdout)) };
}

// ─────────────── Checks ───────────────

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function fillPlaceholders(run, vars) {
	return run.replace(/\{(pr|head|merge_sha|repo)\}/g, (_, k) => {
		if (!vars[k]) throw new Error(`placeholder {${k}} has no value here`);
		return shellQuote(vars[k]);
	});
}

const EXPECTED_EXIT = { pass: 0, skip: 0, fail: 1, hold: 3 };

// One finished command → { status: pass|fail|hold|skip|error, reason, report }. The last line decides; an exit code
// that contradicts it, a missing line, exit 2, or a timeout is an error, which counts as a fail.
export function parseCheckOutput({ stdout = "", status = null, timedOut = false, minutes = null }) {
	const lines = String(stdout).trimEnd().split("\n");
	const report = lines.map((l) => l.match(/^CHECK_REPORT: (.+)$/)?.[1]).filter(Boolean).pop() ?? null;
	if (timedOut) return { status: "error", reason: `timed out after ${minutes} min`, report };
	const m = lines.at(-1).match(/^CHECK: (pass|fail|hold|skip)\s+[—–-]+\s*(.*)$/);
	if (!m) return { status: "error", reason: `exit ${status}, and the last line is not \`CHECK: pass|fail|hold|skip — <reason>\``, report };
	if (status !== EXPECTED_EXIT[m[1]]) return { status: "error", reason: `the line says ${m[1]} but the exit code is ${status}`, report };
	return { status: m[1], reason: m[2] || m[1], report };
}

// What one check's result does to the run.
export function checkOutcome(check, result, accept = []) {
	if (["pass", "skip"].includes(result.status)) return "ok";
	if (result.status === "hold") return "hold";
	const onFail = check.on_fail ?? "report";
	if (onFail === "report") return "reported";
	if (onFail === "block") return "fail";
	return accept.includes(check.name) ? "accepted" : "human";
}

export function runChecks(checks, { facts, vars, repoDir, accept = [], spawn = spawnSync }) {
	return checks.map((check) => {
		if (!evalCondition(check.when, facts)) return { check, result: { status: "skip", reason: "its condition does not hold" }, outcome: "ok" };
		let cmd;
		try {
			cmd = fillPlaceholders(check.run, vars);
		} catch (e) {
			const result = { status: "error", reason: e.message };
			return { check, result, outcome: checkOutcome(check, result, accept) };
		}
		const minutes = check.timeout_minutes ?? 15;
		const r = spawn("sh", ["-c", cmd], { cwd: repoDir, encoding: "utf8", timeout: minutes * 60_000, maxBuffer: 16 * 1024 * 1024 });
		const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
		const result = parseCheckOutput({ stdout: r.stdout, status: r.status, timedOut, minutes });
		return { check, result, outcome: checkOutcome(check, result, accept) };
	});
}

// fail (a block check failed) beats human beats hold beats pass.
export function overall(results) {
	const of = (o) => results.filter((r) => r.outcome === o);
	const names = (rs) => rs.map((r) => `${r.check.name}: ${r.result.reason}`).join("; ");
	if (of("fail").length) return { state: "fail", reason: names(of("fail")) };
	if (of("human").length) return { state: "human", reason: `${names(of("human"))} — a person decides; continue with --accept-skip ${of("human").map((r) => r.check.name).join(",")}` };
	if (of("hold").length) return { state: "hold", reason: names(of("hold")) };
	const ran = results.filter((r) => r.result.status !== "skip").length;
	const reported = of("reported");
	return { state: "pass", reason: `${ran} ran${reported.length ? `; reported: ${names(reported)}` : ""}${of("accepted").length ? `; accepted by the user: ${of("accepted").map((r) => r.check.name).join(", ")}` : ""}` };
}

// ─────────────── Rollback ───────────────

// stages.deliver.rollback from atelier.yml; `inherit`, or no atelier.yml, reads ~/.agents/aw/config.yml
// `policies.rollback` (a `repos.<slug>.policies.rollback` wins). With no value there: auto, the defaults' value.
export async function resolveRollback({ repoConfig, home = homedir(), slug = null }) {
	const own = repoConfig?.stages?.deliver?.rollback;
	if (own && own !== "inherit") return { policy: own, source: `${CONFIG_FILE} stages.deliver.rollback` };
	const path = join(home, ".agents", "aw", "config.yml");
	const user = existsSync(path) ? (await parseYaml(readFileSync(path, "utf8"))) ?? {} : {};
	const repoPolicy = slug ? user.repos?.[slug]?.policies?.rollback : undefined;
	const policy = repoPolicy ?? user.policies?.rollback;
	if (policy !== undefined) {
		if (!["auto", "ask", "never"].includes(policy)) throw new Error(`~/.agents/aw/config.yml policies.rollback must be auto, ask or never, got ${policy}`);
		return { policy, source: `~/.agents/aw/config.yml ${repoPolicy ? `repos.${slug}.` : ""}policies.rollback` };
	}
	return { policy: "auto", source: `atelier.defaults.yml${own === "inherit" ? " (inherit, and ~/.agents/aw/config.yml sets no policies.rollback)" : ""}` };
}

// ─────────────── Setup ───────────────

const list = (v) => (v === undefined || v === null ? undefined : Array.isArray(v) ? v.map(String) : [String(v)]);

// What the repo already says in merge.yml and preflight.yml, as atelier.yml keys.
export function fromLegacy(merge = {}, preflight = {}) {
	const doc = { version: 1, autonomy: merge.autonomy ?? "auto" };
	const approval = { wait_for: list(merge.approval?.wait_for) ?? [] };
	// merge.yml took any non-negative number; atelier.yml takes whole numbers, so a fraction rounds to the stricter side.
	for (const k of ["max_wait_minutes", "start_grace_minutes"]) if (merge.approval?.[k] !== undefined) approval[k] = Math.ceil(Number(merge.approval[k]));
	const stages = { merge: { approval } };
	if (merge.stage_requirements?.proof !== undefined) stages.ready = { proof: merge.stage_requirements.proof };
	if (merge.flag_policy) {
		const fp = {};
		for (const [k, v] of Object.entries(merge.flag_policy)) {
			const isList = Array.isArray(v) || (typeof v === "string" && k.endsWith("globs")) || ["always_flag", "classes", "public_url_params"].includes(k);
			// An empty legacy list switched a built-in glob list off; atelier.yml cannot, so the stricter default stays.
			// An empty classes list is itself the strictest setting (no class passes), so it migrates as is.
			if (isList && !list(v)?.length && k !== "classes") continue;
			fp[k] = isList ? list(v) : v;
		}
		stages.merge.flag_policy = fp;
	}
	doc.stages = stages;
	const accept = Object.fromEntries(Object.entries(preflight.accept ?? {}).filter(([, v]) => typeof v === "string" && v.trim()));
	if (Object.keys(accept).length) doc.preflight = { accept };
	doc.checks = [];
	// manual_merge_paths is not migrated: no human rule means "a person merges it by hand", so it stays in merge.yml.
	doc.human = [];
	return doc;
}

const PLAIN = /^[A-Za-z_./*][A-Za-z0-9_ ./*@-]*$/;
const RESERVED = /^(true|false|null|yes|no|on|off|~)$/i;
function scalarYaml(v) {
	if (typeof v !== "string") return String(v);
	if (PLAIN.test(v) && !RESERVED.test(v) && v.trim() === v) return v;
	// yaml-lite has no escapes: a quoted string ends at the next matching quote.
	if (!v.includes('"')) return `"${v}"`;
	if (!v.includes("'")) return `'${v}'`;
	throw new Error(`cannot write ${JSON.stringify(v)}: yaml-lite reads no string holding both quote characters`);
}

// A YAML writer for the subset yaml-lite reads back: block maps, block lists of maps, flow lists of scalars.
export function toYaml(value, indent = 0) {
	const pad = " ".repeat(indent);
	const lines = [];
	for (const [k, v] of Object.entries(value)) {
		if (Array.isArray(v) && v.length && typeOf(v[0]) === "object") {
			lines.push(`${pad}${k}:`);
			for (const item of v) {
				const body = toYaml(item, indent + 4).split("\n");
				lines.push(`${pad}  - ${body[0].trimStart()}`, ...body.slice(1));
			}
		} else if (Array.isArray(v)) lines.push(`${pad}${k}: [${v.map(scalarYaml).join(", ")}]`);
		else if (typeOf(v) === "object") lines.push(Object.keys(v).length ? `${pad}${k}:\n${toYaml(v, indent + 2)}` : `${pad}${k}: {}`);
		else lines.push(`${pad}${k}: ${scalarYaml(v)}`);
	}
	return lines.join("\n");
}

const HEADER = [
	`# yaml-language-server: $schema=${SCHEMA_URL}`,
	"#",
	"# .agents/aw/atelier.yml — written by `/atelier setup` (scripts/config.mjs --setup).",
	"# Every key except version is optional; a missing key uses the skill's defaults, which ship with no person.",
	"# Add checks and human rules here. Re-running setup adds keys it detects and never removes or rewrites yours.",
	"",
].join("\n");

// Paths in `detected` that the repo file lacks under a parent it already has: printed, never written.
function missingLeaves(detected, doc, path = "") {
	const out = [];
	for (const [k, v] of Object.entries(detected)) {
		const p = path ? `${path}.${k}` : k;
		if (!(k in doc)) out.push({ path: p, value: v });
		else if (typeOf(v) === "object" && typeOf(doc[k]) === "object") out.push(...missingLeaves(v, doc[k], p));
		else if (APPENDED_LISTS.includes(p)) for (const item of v) if (!(doc[k] ?? []).some((d) => d.name === item.name)) out.push({ path: `${p}[name=${item.name}]`, value: item });
	}
	return out;
}

// { action: wrote|updated|unchanged, text, added: [lines], suggestions: [{path, value}], kept: [merge.yml keys] }. Pure: no I/O.
export const PRESETS = { aw: { build: "aw", verify: "aw-verify" }, none: null };
// A file without stages.merge.flags predates the preset and flags questions, so setup asks them again.
export const predatesQuestions = (doc) => doc?.stages?.merge?.flags === undefined;

// Adds `flags:` under the user's stages.merge with a line edit that keeps their comments; null when the result
// does not read back as their document plus that one key (an indent the edit cannot match, a flow map).
async function insertMergeFlag(text, doc, flags) {
	const lines = text.split("\n");
	const s = lines.findIndex((l) => /^stages:\s*(#.*)?$/.test(l));
	if (s < 0) return null;
	const end = lines.findIndex((l, i) => i > s && /^\S/.test(l));
	const m = lines.findIndex((l, i) => i > s && (end < 0 || i < end) && /^ {2}merge:\s*(#.*)?$/.test(l));
	if (m >= 0) lines.splice(m + 1, 0, `    flags: ${flags}`);
	else lines.splice(s + 1, 0, "  merge:", `    flags: ${flags}`);
	const out = lines.join("\n");
	const want = structuredClone(doc);
	want.stages.merge = { flags, ...want.stages.merge };
	const got = await parseYaml(out).catch(() => null);
	const norm = (d) => JSON.stringify(d, (_, v) => (v && typeOf(v) === "object" ? Object.fromEntries(Object.entries(v).sort()) : v));
	return got && norm(got) === norm(want) ? out : null;
}

export async function planSetup({ existing = null, merge = {}, preflight = {}, preset = "none", flags = null }) {
	const detected = fromLegacy(merge, preflight);
	const doc = existing === null ? null : ((await parseYaml(existing)) ?? {});
	const asked = doc === null || predatesQuestions(doc);
	if (PRESETS[preset] && asked && !(doc && "adapters" in doc)) detected.adapters = { ...PRESETS[preset] };
	if (flags !== null && (doc === null || !("stages" in doc))) detected.stages = { ...detected.stages, merge: { flags, ...detected.stages?.merge } };
	const kept = list(merge.manual_merge_paths)?.length ? ["manual_merge_paths"] : [];
	if (doc === null) {
		const text = `${HEADER}${toYaml(detected)}\n`;
		return { action: "wrote", text, added: text.trimEnd().split("\n"), suggestions: [], kept };
	}
	const blocks = Object.keys(detected).filter((k) => !(k in doc));
	const suggestions = missingLeaves(Object.fromEntries(Object.entries(detected).filter(([k]) => k in doc && k !== "version")), doc);
	let text = existing;
	const added = [];
	if (flags !== null && "stages" in doc && predatesQuestions(doc)) {
		const withFlag = typeOf(doc.stages) === "object" ? await insertMergeFlag(text, doc, flags) : null;
		if (withFlag) { text = withFlag; added.push(`stages.merge.flags: ${flags}`); }
		else suggestions.push({ path: "stages.merge.flags", value: flags });
	}
	if (blocks.length) {
		const add = blocks.map((k) => toYaml({ [k]: detected[k] })).join("\n");
		text = `${text.trimEnd()}\n${add}\n`;
		added.push(...add.split("\n"));
	}
	return { action: added.length ? "updated" : "unchanged", text, added, suggestions, kept };
}

async function readYamlFile(path) {
	return existsSync(path) ? ((await parseYaml(readFileSync(path, "utf8"))) ?? {}) : {};
}

async function setup(repoDir, { preset = null, flags = null } = {}) {
	const path = join(repoDir, CONFIG_FILE);
	const fresh = !existsSync(path);
	if (preset !== null && !(preset in PRESETS)) throw new Error(`--preset must be ${Object.keys(PRESETS).join(" or ")}, got ${preset}`);
	if (flags !== null && !["yes", "no"].includes(flags)) throw new Error(`--flags must be yes or no, got ${flags}`);
	const doc = fresh ? null : ((await parseYaml(readFileSync(path, "utf8"))) ?? {});
	const askFlags = fresh || predatesQuestions(doc);
	const askPreset = askFlags && !(doc && "adapters" in doc);
	if ((askPreset && preset === null) || (askFlags && flags === null)) {
		const propose = awIsInstalled() ? "aw" : "none";
		if (!fresh) console.log(`SETUP_ASK: ${CONFIG_FILE} predates the ${askPreset ? "preset and flags questions" : "flags question"}; the answers add keys and change none of yours`);
		if (askPreset && preset === null) console.log(`SETUP_ASK: preset aw|none — propose ${propose}. aw: the team builds with aw and proves with aw-verify (atelier.aw.example.yml). none: the repo pins no adapter; each person's builder applies`);
		if (flags === null) console.log("SETUP_ASK: flags yes|no — does this repo ship risky changes behind feature flags? no: atelier never mentions flags, and any one-way change (a migration, a deletion, a contract change) waits for a person's approval");
		console.log(`SETUP_ASK: re-run with ${[askPreset && preset === null && "--preset <answer>", flags === null && "--flags <answer>"].filter(Boolean).join(" ")}; nothing was written`);
		return;
	}
	const plan = await planSetup({
		preset: preset ?? "none",
		flags: flags === null ? null : flags === "yes",
		existing: fresh ? null : readFileSync(path, "utf8"),
		merge: await readYamlFile(join(repoDir, ".agents", "aw", "merge.yml")),
		preflight: await readYamlFile(join(repoDir, ".agents", "aw", "preflight.yml")),
	});
	const errors = validate(loadSchema(), (await parseYaml(plan.text)) ?? {});
	if (errors.length) throw new Error(`setup would write an invalid ${CONFIG_FILE}, so it wrote nothing: ${errors.join("; ")}`);
	if (plan.action !== "unchanged") { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, plan.text); }
	for (const l of plan.added) console.log(`+ ${l}`);
	for (const s of plan.suggestions) console.log(`SETUP_SUGGEST: ${s.path} = ${JSON.stringify(s.value)} (not written: that part of the file is yours)`);
	for (const k of plan.kept) console.log(`SETUP_KEEP: ${k} stays in .agents/aw/merge.yml, which approval-wait.mjs still reads: a PR that changes one of those paths is merged only by a person`);
	console.log(`SETUP: ${plan.action} — ${CONFIG_FILE}`);
}

// ─────────────── Self-test ───────────────

async function selfTest() {
	const { t, done } = makeTester("config");
	const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const schema = loadSchema();
	const defaults = await loadDefaults();
	const v = (doc) => validate(schema, doc);

	for (const f of ["atelier.defaults.yml", "atelier.dash0.example.yml", "atelier.aw.example.yml", "atelier.session.example.yml", "atelier.example.yml"]) {
		const errors = v(await parseYaml(readFileSync(join(SKILL_ROOT, f), "utf8")));
		t(`schema accepts the shipped ${f}`, errors.length === 0, errors.join("; "));
	}
	const base = { version: 1 };
	const rejects = (label, doc, re) => {
		const e = v(doc);
		t(`✗ schema rejects ${label}`, e.length > 0 && re.test(e.join("; ")), e.join("; ") || "accepted");
	};
	rejects("an unknown hook point, naming the path", { ...base, checks: [{ name: "x-y", at: "ready", run: "true" }] }, /^checks\[0\]\.at: must be one of build\.before, build\.after/);
	rejects("✗ a build.before check with a when: no PR exists yet", { ...base, checks: [{ name: "x-y", at: "build.before", when: { paths: ["src/**"] }, run: "true" }] }, /build\.before check runs before any PR exists, so it cannot have a when/);
	rejects("✗ a build.before check that fills {pr}: no PR exists yet", { ...base, checks: [{ name: "x-y", at: "build.before", run: "echo {head}" }] }, /build\.before check runs before any PR exists, so its run cannot use \{pr\}/);
	t("✓ a build.before check with neither validates", validate(schema, { ...base, checks: [{ name: "aws-creds", at: "build.before", run: "true", on_fail: "block" }] }).length === 0);
	t("✓ preflight.baseline validates; a baseline without failure_pattern does not", validate(schema, { ...base, preflight: { baseline: { run: "pnpm test", failure_pattern: "^FAIL (\\S+)" } } }).length === 0 && validate(schema, { ...base, preflight: { baseline: { run: "pnpm test" } } }).some((e) => /failure_pattern/.test(e)));
	rejects("an unknown need", { ...base, human: [{ name: "x-y", when: { paths: ["a"] }, need: "merge" }] }, /human\[0\]\.need/);
	rejects("an empty condition", { ...base, human: [{ name: "x-y", when: {}, need: "review" }] }, /human\[0\]\.when: needs at least 1 key/);
	rejects("an unknown top-level key", { ...base, deploy: true }, /unknown key deploy/);
	rejects("an unknown condition key", { ...base, human: [{ name: "x-y", when: { time: "night" }, need: "approve" }] }, /unknown key time/);
	rejects("a missing version", {}, /missing required key version/);
	rejects("version 2", { version: 2 }, /version: must be 1/);
	rejects("an unknown on_fail", { ...base, checks: [{ name: "x-y", at: "merge.before", run: "true", on_fail: "ignore" }] }, /on_fail/);
	rejects("a timeout over a day", { ...base, checks: [{ name: "x-y", at: "merge.before", run: "true", timeout_minutes: 2000 }] }, /timeout_minutes: must be at most 1440/);
	rejects("an unknown preflight gap", { ...base, preflight: { accept: { pipelines: "x" } } }, /preflight\.accept\.pipelines/);
	rejects("a bad check name", { ...base, checks: [{ name: "Profile Verify", at: "merge.before", run: "true" }] }, /checks\[0\]\.name: must match/);
	rejects("a duplicate check name", { ...base, checks: [{ name: "x-y", at: "merge.before", run: "a" }, { name: "x-y", at: "build.after", run: "b" }] }, /x-y is used twice/);
	t("deploy verification is off by default", defaults.stages.deliver.verify === false);
	t("schema accepts explicit deployment verification", v({ ...base, stages: { deliver: { verify: true } } }).length === 0);
	rejects("a string deployment verification switch", { ...base, stages: { deliver: { verify: "false" } } }, /verify: must be boolean/);
	t("schema accepts nested any/all/not", v({ ...base, human: [{ name: "x-y", when: { any: [{ labels: ["a"] }, { all: [{ not: { flagged: true } }, { door: ["two-way"] }] }] }, need: "approve" }] }).length === 0);
	t("the schema's hook points are HOOKS", JSON.stringify(schema.$defs.check.properties.at.enum) === JSON.stringify(HOOKS));
	const { CHECK_NAMES } = await import("./preflight.mjs");
	t("the schema's preflight gaps are preflight.mjs's CHECK_NAMES", JSON.stringify([...schema.properties.preflight.properties.accept.propertyNames.enum].sort()) === JSON.stringify([...CHECK_NAMES].sort()));

	const missing = [];
	const resolve = (n) => (n.$ref ? schema.$defs[n.$ref.split("/").pop()] : n);
	const walk = (node, path) => {
		if (!node || typeof node !== "object") return;
		if (!node.description && !resolve(node)?.description) missing.push(path);
		for (const [k, c] of Object.entries(node.properties ?? {})) walk(c, `${path}.${k}`);
		if (node.items) walk(node.items, `${path}[]`);
		if (typeof node.additionalProperties === "object") walk(node.additionalProperties, `${path}{value}`);
		if (node.propertyNames) walk(node.propertyNames, `${path}{key}`);
	};
	walk(schema, "$");
	for (const [k, d] of Object.entries(schema.$defs)) walk(d, `$defs.${k}`);
	t("every schema property, item and $def has a description", missing.length === 0, missing.join(", "));

	const builtIn = { ...defaults, checks: [{ name: "built-in", at: "merge.before", run: "true" }], human: [{ name: "built-in", when: { door: ["irreversible"] }, need: "verify" }] };
	const merged = mergeConfig(builtIn, { version: 1, checks: [], human: [{ name: "infra", when: { paths: ["infra/**"] }, need: "approve" }], stages: { merge: { approval: { wait_for: ["bot"] } } } });
	t("checks: a repo's empty list keeps the defaults' checks", merged.checks.length === 1 && merged.checks[0].name === "built-in");
	t("human: a repo's rules are appended after the defaults'", merged.human.map((r) => r.name).join(",") === "built-in,infra");
	t("maps merge key by key: wait_for set, max_wait_minutes kept", JSON.stringify(merged.stages.merge.approval.wait_for) === '["bot"]' && merged.stages.merge.approval.max_wait_minutes === 5);
	t("a repo setting replaces the default (autonomy)", mergeConfig(defaults, { version: 1, autonomy: "ask" }).autonomy === "ask" && mergeConfig(defaults, { version: 1 }).autonomy === "auto");
	t("the shipped defaults: autonomous, no human rules, rollback auto", defaults.autonomy === "auto" && defaults.human.length === 0 && defaults.stages.deliver.rollback === "auto");

	const repo = mkdtempSync(join(tmpdir(), "atelier-config-"));
	mkdirSync(join(repo, ".agents", "aw"), { recursive: true });
	const file = join(repo, CONFIG_FILE);
	t("no atelier.yml: source defaults, atelierConfig null", (await loadConfig(repo)).source === "defaults" && (await atelierConfig(repo)) === null);
	writeFileSync(file, "version: 1\nautonomy: ask\nhuman:\n  - name: infra\n    when:\n      paths: [\"infra/**\"]\n    need: approve\n");
	const loaded = await loadConfig(repo);
	t("atelier.yml: source atelier.yml, merged over the defaults", loaded.source === CONFIG_FILE && loaded.config.autonomy === "ask" && loaded.config.human.length === 1 && loaded.config.stages.deliver.rollback === "auto");
	writeFileSync(file, "version: 1\nchecks:\n  - name: x-y\n    at: ready\n    run: \"true\"\n");
	let bad = "";
	try { await atelierConfig(repo); } catch (e) { bad = e.message; }
	t("✗ an invalid atelier.yml throws, naming the path — never a silent default", /is invalid: checks\[0\]\.at/.test(bad), bad);
	writeFileSync(file, "version: 1\nautonomy: &a auto\n");
	bad = "";
	try { await atelierConfig(repo); } catch (e) { bad = e.message; }
	t("✗ an unparseable atelier.yml throws", /cannot be parsed/.test(bad), bad);
	const scoped = (type) => `version: 1\nstages:\n  ready:\n    ci:\n      scoped_checks:\n        - name: "^Netlify$"\n          paths: ["apps/web/**"]\n          why: "builds the UI"\n${type}`;
	writeFileSync(file, scoped(""));
	t("scoped_checks: a rule's type defaults to status", (await scopedCiChecks(repo))[0]?.type === "status");
	writeFileSync(file, scoped("          type: check_run\n"));
	t("scoped_checks: type check_run is kept", (await scopedCiChecks(repo))[0]?.type === "check_run");
	writeFileSync(file, scoped("          type: deployment\n"));
	bad = "";
	try { await scopedCiChecks(repo); } catch (e) { bad = e.message; }
	t("✗ scoped_checks: an unknown type throws, naming the path", /scoped_checks\[0\]\.type: must be one of status, check_run/.test(bad), bad);
	const cli = (args) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { encoding: "utf8" });
	let r = cli(["--validate", "--repo-dir", repo]);
	t("✗ an unreadable atelier.yml prints CONFIG: invalid, exit 2", r.status === 2 && /^CONFIG: invalid — /m.test(r.stdout), r.stdout);
	writeFileSync(file, "version: 1\n");
	r = cli(["--eval", "--at", "merge.before", "--facts-file", join(repo, "missing.json"), "--repo-dir", repo]);
	t("✗ any other failure prints CONFIG: error, exit 2", r.status === 2 && /^CONFIG: error — /m.test(r.stdout), r.stdout);

	const facts = { files: ["infra/main.tf", "src/a.ts"], labels: ["needs-human"], diff_lines: 420, user_visible: true, door: "two-way", flagged: false };
	const holds = (c, f = facts) => evalCondition(c, f);
	t("paths: one matching file holds", holds({ paths: ["infra/**"] }) && !holds({ paths: ["deployments/**"] }));
	t("user_visible, door, flagged compare the gate facts", holds({ user_visible: true }) && !holds({ user_visible: false }) && holds({ door: ["two-way", "outward"] }) && !holds({ door: ["irreversible"] }) && holds({ flagged: false }));
	t("diff_lines: gt and lt are exclusive", holds({ diff_lines: { gt: 400 } }) && !holds({ diff_lines: { gt: 420 } }) && holds({ diff_lines: { lt: 421 } }) && !holds({ diff_lines: { gt: 100, lt: 420 } }));
	t("labels: any one label holds", holds({ labels: ["x", "needs-human"] }) && !holds({ labels: ["x"] }));
	t("keys in one object are ANDed", !holds({ paths: ["infra/**"], labels: ["x"] }) && holds({ paths: ["infra/**"], labels: ["needs-human"] }));
	t("all / any / not", holds({ all: [{ user_visible: true }, { flagged: false }] }) && !holds({ all: [{ user_visible: true }, { flagged: true }] }) && holds({ any: [{ flagged: true }, { labels: ["needs-human"] }] }) && holds({ not: { door: ["irreversible"] } }) && !holds({ not: { user_visible: true } }));
	bad = "";
	try { evalCondition({ door: ["two-way"] }, { files: [] }); } catch (e) { bad = e.message; }
	t("✗ a gate fact that was not read is an error, never false", /needs the merge gate's facts/.test(bad), bad);
	t("needsGateFacts sees a gate key nested in any/not", needsGateFacts({ any: [{ labels: ["a"] }, { not: { flagged: true } }] }) && !needsGateFacts({ paths: ["a"], labels: ["b"] }));
	t("gateFacts maps merge-gate's door tiers", gateFacts({ door: { tier: "one-way-irreversible" }, user_visible: true, has_flag_contract: true, flag: "f" }).door === "irreversible" && gateFacts({ door: { tier: "two-way" } }).door === "two-way" && gateFacts({ has_flag_contract: true, flag: null }).flagged === false && gateFacts({ has_flag_contract: true, flag: "f" }).flagged === true);
	t("gateJsonFrom reads merge-gate's pretty JSON among its other lines", gateJsonFrom('{\n  "decision": "pass",\n  "door": {\n    "tier": "two-way"\n  }\n}\nMERGE_GATE: pass — ok').door.tier === "two-way");
	writeFileSync(join(repo, "facts.json"), JSON.stringify({ files: [] }));
	writeFileSync(join(repo, "gate.json"), '{\n  "decision": "pass",\n  "door": {\n    "tier": "one-way-irreversible"\n  }\n}\nMERGE_GATE: pass — ok\n');
	t("--gate-file reads merge-gate's stdout, MERGE_GATE line and all", readFacts({ "facts-file": join(repo, "facts.json"), "gate-file": join(repo, "gate.json") }, {}).door === "irreversible");
	t("a gate file on the PR's head is read", (() => { try { assertGateHead({ ci: { head: "abc1234def" } }, "abc1234def"); return true; } catch { return false; } })());
	for (const [label, gate] of [["another head", { ci: { head: "fff0000aaa" } }], ["an --early gate", { ci: "skipped" }]]) {
		bad = "";
		try { assertGateHead(gate, "abc1234def"); } catch (e) { bad = e.message; }
		t(`✗ a gate file from ${label} is an error, never another head's facts`, /not the PR head abc1234/.test(bad), bad);
	}
	const rules = [{ name: "infra", when: { paths: ["infra/**"] }, need: "approve", why: "infra" }, { name: "big", when: { diff_lines: { gt: 1000 } }, need: "review" }];
	t("matchHumanRules returns only the rules whose condition holds", matchHumanRules(rules, facts).map((r) => r.name).join() === "infra");
	t("HUMAN line names the need, the rule and why", humanLine(rules[0]) === "HUMAN: approve — infra: infra");

	t("CHECK: pass with exit 0 is pass", parseCheckOutput({ stdout: "x\nCHECK: pass — all good\n", status: 0 }).status === "pass");
	t("CHECK: skip with exit 0 is skip", parseCheckOutput({ stdout: "CHECK: skip — not a Go change", status: 0 }).reason === "not a Go change");
	t("CHECK: fail with exit 1 is fail", parseCheckOutput({ stdout: "CHECK: fail — 3 paths untested", status: 1 }).status === "fail");
	t("CHECK: hold with exit 3 is hold", parseCheckOutput({ stdout: "CHECK: hold - waiting for samples", status: 3 }).status === "hold");
	t("CHECK_REPORT is read", parseCheckOutput({ stdout: "CHECK_REPORT: out/r.md\nCHECK: pass — ok", status: 0 }).report === "out/r.md");
	t("✗ a missing CHECK line is an error", parseCheckOutput({ stdout: "done", status: 0 }).status === "error");
	t("✗ a line that contradicts the exit code is an error", parseCheckOutput({ stdout: "CHECK: pass — ok", status: 1 }).status === "error");
	t("✗ exit 2 is an error", parseCheckOutput({ stdout: "CHECK: fail — boom", status: 2 }).status === "error");
	t("✗ a timeout is an error naming the limit", /timed out after 1 min/.test(parseCheckOutput({ stdout: "", status: null, timedOut: true, minutes: 1 }).reason));
	const chk = (on_fail) => ({ name: "c-x", at: "merge.before", run: "x", on_fail });
	t("on_fail report: a fail is only reported", checkOutcome(chk("report"), { status: "fail" }) === "reported" && checkOutcome({ name: "c-x" }, { status: "error" }) === "reported");
	t("on_fail block: a fail or an error blocks", checkOutcome(chk("block"), { status: "fail" }) === "fail" && checkOutcome(chk("block"), { status: "error" }) === "fail");
	t("on_fail human: a person decides, unless --accept-skip names it", checkOutcome(chk("human"), { status: "fail" }) === "human" && checkOutcome(chk("human"), { status: "fail" }, ["c-x"]) === "accepted");
	t("a hold is a hold whatever on_fail says", checkOutcome(chk("report"), { status: "hold" }) === "hold");
	t("placeholders are filled and quoted", fillPlaceholders("x --pr {pr} --sha {merge_sha}", { pr: "https://github.com/o/r/pull/1", merge_sha: "abc" }) === "x --pr 'https://github.com/o/r/pull/1' --sha 'abc'");
	bad = "";
	try { fillPlaceholders("x {merge_sha}", { pr: "p" }); } catch (e) { bad = e.message; }
	t("✗ a placeholder with no value is an error", /\{merge_sha\} has no value/.test(bad));

	const realChecks = [
		{ name: "passes", at: "merge.before", run: "echo 'CHECK: pass — fine'" },
		{ name: "fails-report", at: "merge.before", run: "echo 'CHECK: fail — noted'; exit 1" },
		{ name: "skipped", at: "merge.before", when: { paths: ["nothing/**"] }, run: "exit 9" },
		{ name: "uses-pr", at: "merge.before", run: "echo CHECK: pass — {pr}" },
	];
	let results = runChecks(realChecks, { facts, vars: { pr: "P1" }, repoDir: repo });
	t("runChecks runs real commands, skips on condition, fills placeholders", results.map((r) => r.result.status).join() === "pass,fail,skip,pass" && results[3].result.reason === "P1", JSON.stringify(results.map((r) => r.result)));
	t("overall: a reported fail still passes, and is named", overall(results).state === "pass" && /reported: fails-report: noted/.test(overall(results).reason));
	results = runChecks([{ name: "blocks", at: "merge.before", run: "echo 'CHECK: fail — drift'; exit 1", on_fail: "block" }, { name: "asks", at: "merge.before", run: "exit 1", on_fail: "human" }], { facts, vars: {}, repoDir: repo });
	t("overall: a block fail beats a human one", overall(results).state === "fail" && /blocks: drift/.test(overall(results).reason));
	results = runChecks([{ name: "asks", at: "merge.before", run: "echo 'CHECK: fail — x'; exit 1", on_fail: "human" }, { name: "waits", at: "merge.before", run: "echo 'CHECK: hold — y'; exit 3" }], { facts, vars: {}, repoDir: repo });
	t("overall: human beats hold, naming --accept-skip", overall(results).state === "human" && /--accept-skip asks/.test(overall(results).reason));
	results = runChecks([{ name: "waits", at: "merge.before", run: "echo 'CHECK: hold — y'; exit 3" }], { facts, vars: {}, repoDir: repo });
	t("overall: a hold alone holds", overall(results).state === "hold");
	results = runChecks([{ name: "slow", at: "merge.before", run: "sleep 5", on_fail: "block", timeout_minutes: 1 }], { facts, vars: {}, repoDir: repo, spawn: (cmd, args, o) => spawnSync(cmd, args, { ...o, timeout: 200 }) });
	t("a check past its timeout is stopped and counts as an error", results[0].result.status === "error" && /timed out after 1 min/.test(results[0].result.reason) && overall(results).state === "fail", JSON.stringify(results[0].result));
	t("run exit codes are distinct and never 2", new Set(Object.values(RUN_EXIT)).size === 4 && !Object.values(RUN_EXIT).includes(2));

	const home = mkdtempSync(join(tmpdir(), "atelier-home-"));
	t("the shipped defaults let Build amend a sealed row behind a two-way door only", defaults.stages.build.amend === "two-way");
	t("stages.build.amend accepts off, two-way, and flag-contained; ✗ anything else", ["off", "two-way", "flag-contained"].every((v) => validate(schema, { ...base, stages: { build: { amend: v } } }).length === 0) && validate(schema, { ...base, stages: { build: { amend: "irreversible" } } }).some((e) => /amend/.test(e)));
	t("rollback: no atelier.yml and no user setting is auto", (await resolveRollback({ repoConfig: null, home })).policy === "auto");
	t("rollback: inherit with no user setting is auto too", (await resolveRollback({ repoConfig: { stages: { deliver: { rollback: "inherit" } } }, home })).policy === "auto");
	t("rollback: atelier.yml's value wins", (await resolveRollback({ repoConfig: { stages: { deliver: { rollback: "never" } } }, home })).policy === "never");
	mkdirSync(join(home, ".agents", "aw"), { recursive: true });
	writeFileSync(join(home, ".agents", "aw", "config.yml"), "version: 1\npolicies: { rollback: ask }\nrepos:\n  o/r:\n    policies: { rollback: never }\n");
	t("rollback: inherit reads the user's policies.rollback", (await resolveRollback({ repoConfig: { stages: { deliver: { rollback: "inherit" } } }, home })).policy === "ask");
	t("rollback: a repos.<slug> policy beats the global one", (await resolveRollback({ repoConfig: { stages: { deliver: { rollback: "inherit" } } }, home, slug: "o/r" })).policy === "never");
	t("rollback: with no atelier.yml the user's setting still applies (legacy)", (await resolveRollback({ repoConfig: null, home })).policy === "ask");
	t("rollback: atelier.yml auto beats the user's ask", (await resolveRollback({ repoConfig: { stages: { deliver: { rollback: "auto" } } }, home })).policy === "auto");
	rmSync(home, { recursive: true, force: true });

	const roundTrip = { version: 1, autonomy: "auto", stages: { merge: { approval: { wait_for: ["Darkplane auto-approval", "a|b"], max_wait_minutes: 10 }, flag_policy: { always_flag: ["src/billing/**"], require_flag: "always" } } }, preflight: { accept: { "flag-provider": "no flags; a person flips by hand" } }, checks: [], human: [{ name: "infra", when: { paths: ["infra/**"], diff_lines: { gt: 4 } }, need: "approve", why: "a person's go: infra" }, { name: "quoted", when: { labels: ["say \"stop\""] }, need: "review", why: "true" }] };
	t("toYaml round-trips through yaml-lite", JSON.stringify(await parseYaml(toYaml(roundTrip))) === JSON.stringify(roundTrip), toYaml(roundTrip));
	bad = "";
	try { toYaml({ why: `it's "both"` }); } catch (e) { bad = e.message; }
	t("✗ toYaml refuses a string yaml-lite cannot read back", /both quote characters/.test(bad));

	const legacyMerge = { version: 1, autonomy: "ask", approval: { wait_for: "Darkplane auto-approval", max_wait_minutes: 10 }, stage_requirements: { proof: "never" }, flag_policy: { always_flag: "src/billing/**" }, manual_merge_paths: ["secrets/**"] };
	const legacyPreflight = { accept: { "flag-provider": "no flag system", ci: "  " } };
	let plan = await planSetup({ merge: legacyMerge, preflight: legacyPreflight });
	const written = await parseYaml(plan.text);
	t("setup: a fresh file migrates merge.yml and preflight.yml", plan.action === "wrote" && written.autonomy === "ask" && JSON.stringify(written.stages.merge.approval) === '{"wait_for":["Darkplane auto-approval"],"max_wait_minutes":10}' && written.stages.ready.proof === "never" && JSON.stringify(written.stages.merge.flag_policy.always_flag) === '["src/billing/**"]' && JSON.stringify(written.preflight.accept) === '{"flag-provider":"no flag system"}', plan.text);
	t("setup: manual_merge_paths stays in merge.yml, never weakened to a human rule --merge clears", written.human.length === 0 && JSON.stringify(plan.kept) === '["manual_merge_paths"]');
	t("setup: the fresh file is valid and carries the schema header", v(written).length === 0 && plan.text.startsWith(`# yaml-language-server: $schema=${SCHEMA_URL}`));
	plan = await planSetup({});
	t("setup: an empty repo gets version, autonomy auto, wait_for [], empty lists", JSON.stringify(await parseYaml(plan.text)) === '{"version":1,"autonomy":"auto","stages":{"merge":{"approval":{"wait_for":[]}}},"checks":[],"human":[]}', plan.text);
	t("setup is deterministic", (await planSetup({ merge: legacyMerge })).text === (await planSetup({ merge: legacyMerge })).text);
	const mine = "# my comment\nversion: 1\nautonomy: ask   # keep\nchecks:\n  - name: mine\n    at: merge.before\n    run: \"true\"\n";
	plan = await planSetup({ existing: mine, merge: { autonomy: "auto", approval: { wait_for: ["bot"] }, manual_merge_paths: ["x/**"] } });
	t("setup on an existing file appends only missing blocks, keeping comments and the user's values", plan.action === "updated" && plan.text.startsWith(mine.trimEnd()) && /autonomy: ask {3}# keep/.test(plan.text) && (await parseYaml(plan.text)).human.length === 0 && (await parseYaml(plan.text)).checks.length === 1 && plan.kept[0] === "manual_merge_paths", plan.text);
	plan = await planSetup({ existing: "version: 1\nstages:\n  merge:\n    flag_policy:\n      require_flag: always\n", merge: { approval: { wait_for: ["bot"] } } });
	t("setup never writes into a block the user owns; it suggests the key", plan.text.includes("require_flag: always") && !plan.text.includes("bot") && plan.suggestions.some((s) => s.path === "stages.merge.approval"), JSON.stringify(plan.suggestions));
	plan = await planSetup({ existing: `${HEADER}${toYaml(fromLegacy())}\n` });
	t("setup re-run on its own output is unchanged", plan.action === "unchanged" && plan.suggestions.length === 0, JSON.stringify(plan));
	const odd = fromLegacy({ approval: { max_wait_minutes: 0, start_grace_minutes: 2.5 }, flag_policy: { one_way_globs: [], always_flag: "src/billing/**" } });
	t("legacy 0, fractions and an empty glob list migrate to a valid atelier.yml, on the stricter side",
		validate(schema, odd).length === 0 && odd.stages.merge.approval.max_wait_minutes === 0 && odd.stages.merge.approval.start_grace_minutes === 3
			&& !("one_way_globs" in odd.stages.merge.flag_policy), JSON.stringify([odd, validate(schema, odd)]));
	const noClasses = fromLegacy({ flag_policy: { classes: [] } });
	t("a key named after an Object.prototype member is still an unknown key",
		validate(schema, { version: 1, constructor: 5 }).some((e) => e.includes("unknown key constructor")), JSON.stringify(validate(schema, { version: 1, constructor: 5 })));
	t("legacy classes: [] migrates as [], so no no-flag class passes",
		validate(schema, noClasses).length === 0 && JSON.stringify(noClasses.stages.merge.flag_policy.classes) === "[]", JSON.stringify(noClasses));
	const { NO_FLAG_CLASSES } = await import("./merge-gate.mjs");
	t("the schema's no-flag classes are merge-gate.mjs's NO_FLAG_CLASSES",
		JSON.stringify([...schema.$defs.flagPolicy.properties.classes.items.enum].sort()) === JSON.stringify([...NO_FLAG_CLASSES].sort()));

	t("adapters: no config with aw installed builds with aw, verifies with aw-verify", (({ build, verify }) => [build.value, verify.value].join())(resolveAdapters(null, { awInstalled: true, verifyInstalled: true })) === "aw,aw-verify");
	t("adapters: no config without aw builds in the session", resolveAdapters(null, { awInstalled: false }).build.value === "session");
	t("adapters: atelier.yml wins over an installed aw, and names its file", resolveAdapters({ adapters: { build: "session" } }, { awInstalled: true }).build.source === CONFIG_FILE);
	t("adapters: aw, session, skill:<name>, command:<cmd> and verify none are valid", ["aw", "session", "skill:my-flow", "command:make pr"].every((b) => v({ version: 1, adapters: { build: b, verify: "none" } }).length === 0));
	t("✗ adapters: an unknown builder, a bare skill:, or an unknown key is invalid", v({ version: 1, adapters: { build: "cursor" } }).length === 1 && v({ version: 1, adapters: { build: "skill:" } }).length === 1 && v({ version: 1, adapters: { rollout: "none" } }).length === 1);

	{
		const home = mkdtempSync(join(tmpdir(), "atelier-profile-"));
		const r2 = mkdtempSync(join(tmpdir(), "atelier-layered-"));
		mkdirSync(join(r2, ".agents", "aw"), { recursive: true });
		writeFileSync(join(r2, CONFIG_FILE), "version: 1\n");
		mkdirSync(join(home, ".config", "atelier"), { recursive: true });
		const throws = async (f) => { try { await f(); return ""; } catch (e) { return e.message; } };
		writeFileSync(join(home, PERSONAL_FILE), "builder: session\n");
		let L = await loadLayered(r2, { home, env: {} });
		t("layered: an unpinned builder comes from the profile, naming it", L.config.adapters.build === "session" && L.provenance["adapters.build"] === `~/${PERSONAL_FILE}`);
		L = await loadLayered(r2, { home, env: { ATELIER_BUILDER: "aw" } });
		t("layered: ATELIER_BUILDER, Amp's personal setting, wins over the file", L.config.adapters.build === "aw");
		writeFileSync(join(r2, CONFIG_FILE), "version: 1\nadapters:\n  build: command:make pr\n");
		t("layered: a builder the repo pins wins", (await loadLayered(r2, { home, env: { ATELIER_BUILDER: "aw" } })).config.adapters.build === "command:make pr");
		writeFileSync(join(home, PERSONAL_FILE), "builder: cursor\n");
		writeFileSync(join(r2, CONFIG_FILE), "version: 1\n");
		t("✗ layered: an unknown personal builder is an error", /builder "cursor"/.test(await throws(() => loadLayered(r2, { home, env: {} }))));
		{
			const bare = mkdtempSync(join(tmpdir(), "atelier-setup-"));
			const log = console.log;
			console.log = () => {};
			try { await setup(bare, { preset: "aw", flags: "no" }); } finally { console.log = log; }
			const written = existsSync(join(bare, CONFIG_FILE)) ? await parseYaml(readFileSync(join(bare, CONFIG_FILE), "utf8")) : null;
			t("setup on a repo with no .agents/aw creates the directory and writes the preset", written?.adapters?.build === "aw" && written?.adapters?.verify === "aw-verify");
			rmSync(bare, { recursive: true, force: true });
		}
		rmSync(home, { recursive: true, force: true });
		rmSync(r2, { recursive: true, force: true });
	}
	t("verify: aw-verify when installed, else none, a person's word per criterion", resolveAdapters(null, { verifyInstalled: true }).verify.value === "aw-verify" && resolveAdapters(null, { verifyInstalled: false }).verify.value === "none");
	t("setup: --flags no writes stages.merge.flags false on a fresh file", (await parseYaml((await planSetup({ preset: "none", flags: false })).text)).stages.merge.flags === false);
	t("the shipped defaults keep flags on", defaults.stages.merge.flags === true);
	t("setup: preset none writes no adapters", !/adapters/.test((await planSetup({ preset: "none" })).text));
	t("setup: a file that already answered flags never gets a preset written", !/adapters/.test((await planSetup({ existing: "version: 1\nstages:\n  merge:\n    flags: true\n", preset: "aw" })).text));
	{
		const old = "# mine\nversion: 1\nstages:\n  ready:\n    proof: never\n  merge:   # keep\n    approval:\n      wait_for: [bot]\nchecks: []\nhuman: []\n";
		plan = await planSetup({ existing: old, preset: "aw", flags: false });
		const doc = await parseYaml(plan.text);
		t("setup: a file from before the questions gets the preset and flags under the user's own stages.merge, comments kept",
			plan.action === "updated" && doc.stages.merge.flags === false && doc.adapters.build === "aw" && doc.stages.ready.proof === "never"
				&& JSON.stringify(doc.stages.merge.approval.wait_for) === '["bot"]' && plan.text.includes("  merge:   # keep\n    flags: false\n") && v(doc).length === 0, plan.text);
		t("setup: rerun after the answers is unchanged", (await planSetup({ existing: plan.text, preset: "aw", flags: true })).action === "unchanged");
		plan = await planSetup({ existing: "version: 1\nstages: {}\n", flags: true });
		t("setup: a flags line it cannot place is suggested, never written", plan.suggestions.some((s) => s.path === "stages.merge.flags") && !/flags/.test(plan.text), JSON.stringify(plan));
	}

	rmSync(repo, { recursive: true, force: true });
	return done();
}

// ─────────────── CLI ───────────────

function readFacts(a, { needGate, repoDir }) {
	if (typeof a["facts-file"] === "string") {
		const f = JSON.parse(readFileSync(a["facts-file"], "utf8"));
		return typeof a["gate-file"] === "string" ? { ...f, ...gateFileFacts(a["gate-file"]) } : f;
	}
	if (typeof a.pr !== "string") throw new Error("pass --pr <url> or --facts-file <json>");
	return prFacts(a.pr, { gateFile: typeof a["gate-file"] === "string" ? a["gate-file"] : null, needGate, repoDir });
}

function hookOf(a) {
	if (!HOOKS.includes(a.at)) throw new Error(`--at must be one of ${HOOKS.join(", ")}, got ${a.at}`);
	return a.at;
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
	try {
		if (a.validate) {
			const repo = await readRepoConfig(repoDir);
			console.log(repo ? `CONFIG: valid — ${CONFIG_FILE}` : `CONFIG: none — no ${CONFIG_FILE}; the defaults (and any merge.yml / preflight.yml) apply`);
			return;
		}
		if (a.explain) {
			const { config, provenance } = await loadLayered(repoDir);
			console.log(JSON.stringify(config, null, 2));
			for (const [path, v] of leaves(config)) if (!path.startsWith("adapters.") && provenance[path] && provenance[path] !== "atelier.defaults.yml") console.log(`FROM: ${path} = ${JSON.stringify(v)} (${provenance[path]})`);
			for (const [k, r] of Object.entries(resolveAdapters(config, { provenance }))) console.log(`FROM: adapters.${k} = ${JSON.stringify(r.value)} (${r.source})`);
			const layers = [...new Set(Object.values(provenance))];
			console.log(`CONFIG: ${layers.length > 1 ? "valid" : "none"} — merged from ${layers.join(" + ")}`);
			return;
		}
		if (a.adapters) {
			const { config, provenance } = await loadLayered(repoDir);
			const r = resolveAdapters(config, { provenance });
			console.log(`ADAPTERS: build ${r.build.value} (${r.build.source}) · verify ${r.verify.value} (${r.verify.source})`);
			return;
		}
		if (a.setup) return await setup(repoDir, { preset: typeof a.preset === "string" ? a.preset : null, flags: typeof a.flags === "string" ? a.flags : null });
		if (a.rollback) {
			const r = await resolveRollback({ repoConfig: await readRepoConfig(repoDir), slug: typeof a.repo === "string" ? a.repo : null });
			console.log(`ROLLBACK: ${r.policy} — ${r.source}`);
			return;
		}
		if (a.amend) {
			const { config, provenance } = await loadLayered(repoDir);
			console.log(`AMEND: ${config.stages.build.amend} — ${provenance["stages.build.amend"] ?? "atelier.defaults.yml"}`);
			return;
		}
		if (a.eval || a.run) {
			const hook = hookOf(a);
			const { config } = await loadConfig(repoDir);
			const checks = config.checks.filter((c) => c.at === hook);
			const human = hook === "merge.before" || (a.eval && hook !== PRE_BUILD) ? config.human : [];
			const needGate = [...checks.map((c) => c.when), ...human.map((r) => r.when)].some(needsGateFacts);
			// Before Build no PR exists: its checks read no facts, and validation keeps them from needing any.
			const facts = hook === PRE_BUILD ? {} : readFacts(a, { needGate, repoDir });
			if (a.eval) {
				for (const c of checks) if (evalCondition(c.when, facts)) console.log(`CHECK_RUN: ${c.name}`);
				const matched = matchHumanRules(human, facts);
				for (const r of matched) console.log(humanLine(r));
				console.log(`EVAL: ${checks.filter((c) => evalCondition(c.when, facts)).length} check(s) at ${hook}, ${matched.length} human rule(s)`);
				return;
			}
			const vars = hook === PRE_BUILD ? {} : { pr: a.pr ?? facts.pr, head: facts.head, merge_sha: typeof a["merge-sha"] === "string" ? a["merge-sha"] : facts.merge_sha, repo: repoOfPr(a.pr ?? facts.pr ?? "") ?? facts.repo };
			const accept = typeof a["accept-skip"] === "string" ? a["accept-skip"].split(",").map((s) => s.trim()) : [];
			const results = runChecks(checks, { facts, vars, repoDir, accept });
			const required = new Set();
			if (a.require !== undefined) {
				if (hook !== PRE_BUILD || typeof a.require !== "string") throw new Error("--require needs check names at build.before");
				for (const name of a.require.split(",").map((s) => s.trim())) {
					if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error("--require needs comma-separated check names");
					required.add(name);
					const probe = results.find((r) => r.check.name === name);
					if (!probe) results.push({ check: { name, on_fail: "block" }, result: { status: "error", reason: "missing build.before probe" }, outcome: "fail" });
					else if (probe.result.status !== "pass" && probe.result.status !== "hold") probe.outcome = "fail";
				}
			}
			for (const r of results) {
				if (r.result.report) console.log(`CHECK_REPORT: ${r.check.name} ${r.result.report}`);
				console.log(`CHECK_RESULT: ${r.check.name} ${r.result.status} (on_fail ${r.check.on_fail ?? "report"}, ${r.outcome}) — ${r.result.reason}`);
			}
			const o = overall(results);
			if (hook === PRE_BUILD) await markProofReadiness({ state: o.state, required: required.size, missing: results.filter((r) => required.has(r.check.name) && r.result.status !== "pass").length });
			console.log(`CHECKS: ${o.state} — ${results.length ? o.reason : `no checks at ${hook}`}`);
			process.exit(RUN_EXIT[o.state]);
		}
		throw new Error("pass one of --explain, --validate, --setup, --eval, --run, --rollback, --amend, --adapters, --self-test");
	} catch (e) {
		console.error(`config.mjs: ${e.message}`);
		console.log(`CONFIG: ${e instanceof InvalidConfigError ? "invalid" : "error"} — ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
