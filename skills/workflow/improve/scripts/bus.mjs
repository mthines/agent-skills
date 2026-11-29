#!/usr/bin/env node
// improve hypothesis bus. One LoreKit record per hypothesis:
//   scope repo::<owner>/<name>, key improve-hypotheses::<id>, tag loop::improve-hypotheses, kind bus, host improve.
// The state machine and the revise rule are pure; the LoreKit I/O around them is optimistic (expected_version)
// and never blocks a caller: an unreachable store is one `Degraded:` line and exit 0.
//
//   node bus.mjs --check <from> <to> [--attempt <n>]                         → exit 0 legal, 1 illegal
//   node bus.mjs --list  --repo <owner/name> [--state <s>]                  → JSON array of records
//   node bus.mjs --streak --repo <owner/name> --risk-class <class>          → the confirmed-approval streak (a number)
//   node bus.mjs --get   --repo <owner/name> --id <id>                      → the record JSON
//   node bus.mjs --put   --repo <owner/name> --record <file.json>           → create (must not exist yet)
//   node bus.mjs --apply --repo <owner/name> --id <id> --to <state> [--reason <t>] [--patch <json>] [--at <ISO>]
//   node bus.mjs --revise --repo <owner/name> --id <id> --new-id <id> [--at <ISO>] [--patch <json>]
//   node bus.mjs --self-test
//
// Rules this implements: rules/bus.md.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const LOREKIT_CLI = "@lorekit/cli@1.78.0"; // the first CLI with --expected-version
export const LOREKIT_DEFAULT_ENDPOINT = "https://pqokxlhvnosogizsjztg.supabase.co/functions/v1/mcp";
export const KEY_PREFIX = "improve-hypotheses::";
export const TAG = "loop::improve-hypotheses";
export const TTL_DAYS = 90;
export const MAX_ATTEMPTS = 2;

// `retried`, `escalated`, `closed`, and `rejected` are terminal. `insufficient_data` is not a state: the record stays deployed.
export const TRANSITIONS = {
	proposed: ["validated", "rejected"],
	validated: ["approved", "rejected"],
	approved: ["shipping"],
	shipping: ["deployed", "escalated"],
	deployed: ["confirmed", "neutral", "regressed", "escalated"],
	confirmed: ["closed"],
	neutral: ["retried", "escalated"],
	regressed: ["retried", "escalated"],
	retried: [],
	escalated: [],
	closed: [],
	rejected: [],
};
export const OPEN_STATES = ["proposed", "validated", "approved", "shipping", "deployed", "neutral", "regressed"];

/** Legal when `to` is listed for `from`, and a retry only while attempts remain. */
export function canTransition(from, to, attempt = 1) {
	if (!TRANSITIONS[from]) return { ok: false, reason: `unknown state ${from}` };
	if (!TRANSITIONS[to]) return { ok: false, reason: `unknown state ${to}` };
	if (!TRANSITIONS[from].includes(to)) return { ok: false, reason: `${from} → ${to} is not a legal transition` };
	if (to === "retried" && attempt >= MAX_ATTEMPTS) return { ok: false, reason: `attempt ${attempt} is the last: escalate instead of retrying` };
	return { ok: true };
}

/** Pure. Returns the next record with the transition appended to history; throws on an illegal one. */
export function applyTransition(record, to, { reason = "", at = null, patch = {} } = {}) {
	const check = canTransition(record.state, to, record.attempt ?? 1);
	if (!check.ok) throw new Error(check.reason);
	return { ...record, ...patch, state: to, history: [...(record.history || []), { at, state: to, reason }] };
}

/** The attempt-2 child of a neutral or regressed parent: a fresh proposal that points back at it. */
export function reviseRecord(parent, { id, at = null, patch = {} }) {
	const attempt = (parent.attempt ?? 1) + 1;
	if (attempt > MAX_ATTEMPTS) throw new Error(`attempt ${attempt} exceeds ${MAX_ATTEMPTS}`);
	if (!["neutral", "regressed"].includes(parent.state)) throw new Error(`cannot revise a ${parent.state} hypothesis`);
	if (typeof patch.hypothesis !== "string" || !patch.hypothesis.trim() || patch.hypothesis === parent.hypothesis) throw new Error("a revision needs its own hypothesis: a different mechanism, not the same change again");
	const inherited = Object.fromEntries(["risk_class", "metric", "baseline", "target", "scores"].filter((k) => parent[k] !== undefined).map((k) => [k, parent[k]]));
	return {
		v: 1, ...inherited, ...patch, id, state: "proposed", attempt, parent: parent.id,
		pr: null, merge_sha: null, deployed_at: null, verdict: null,
		history: [{ at, state: "proposed", reason: `attempt ${attempt} after ${parent.id} was ${parent.verdict?.verdict ?? parent.state}` }],
	};
}

/**
 * The earned-autonomy track record for one risk class, derived from the bus (no second record to keep in step):
 * walk the human-approved hypotheses of that class newest first, count the ones that ended CONFIRMED (confirmed or
 * closed), skip the ones still unjudged, and stop at the first that did not work (neutral, regressed, retried, escalated).
 */
export function streakFor(records, riskClass) {
	const approvedAt = (r) => (r.history || []).findLast?.((h) => h.state === "approved")?.at ?? null;
	const mine = records.filter((r) => r.risk_class === riskClass && approvedAt(r)).sort((a, b) => String(approvedAt(b)).localeCompare(String(approvedAt(a))));
	let streak = 0;
	for (const r of mine) {
		if (["confirmed", "closed"].includes(r.state)) streak++;
		else if (["shipping", "deployed", "approved"].includes(r.state)) continue;
		else break;
	}
	return streak;
}

export function refFor(repo, id) {
	return { scope: `repo::${String(repo).toLowerCase()}`, key: `${KEY_PREFIX}${id}` };
}

/** Labels on every write: the machine tag, the skill label (one filter across repos), and the current state, rewritten on each transition. */
export function tagsFor(record) {
	return [TAG, "skill::improve", `status::${record.state}`];
}

/** Listing attributes: enough to filter the bus without reading every value. */
export function attributesFor(record) {
	return { state: record.state, risk_class: record.risk_class ?? null, composite: record.scores?.composite ?? null, pr: record.pr ?? null };
}

// ───────────────────────────── LoreKit ────────────────────────────

export function lorekitEnv(env = process.env) {
	// The CLI finds its own credentials (.mcp.json, its config), so a missing variable is not a reason to skip it:
	// only an explicit token also pins the endpoint. A store the CLI cannot reach surfaces as Degraded from its answer.
	const token = env.LOREKIT_API_KEY || env.LOREKIT_TOKEN;
	return { ...env, ...(token ? { LOREKIT_TOKEN: token, LOREKIT_MCP_URL: env.LOREKIT_MCP_URL || env.LOREKIT_ENDPOINT || LOREKIT_DEFAULT_ENDPOINT } : {}), LOREKIT_TELEMETRY: "0" };
}

function runLorekit(args, env) {
	return execFileSync("npx", ["--yes", LOREKIT_CLI, ...args], { env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
}

/** `show --json` → found (record + version), absent (version 0), or unavailable. */
export function parseShow(stdout) {
	let j;
	try {
		j = JSON.parse(stdout);
	} catch {
		return { status: "unavailable", reason: "unparseable show output" };
	}
	const remote = j?.remote;
	if (!remote || remote.available !== true) return { status: "unavailable", reason: remote?.reason || "remote store unavailable" };
	if (remote.found === false) return { status: "absent", version: 0 };
	const rec = remote.record;
	if (remote.found !== true || typeof rec?.value !== "string") return { status: "unavailable", reason: "remote record had no value" };
	if (!Number.isInteger(rec.version)) return { status: "unavailable", reason: "remote record had no version" };
	try {
		return { status: "found", value: JSON.parse(rec.value), version: rec.version };
	} catch {
		return { status: "unavailable", reason: "hypothesis value is not JSON" };
	}
}

/** `list --json` → the parsed remote entries (key, value, version); an entry that is not JSON is skipped. */
export function parseList(stdout) {
	let j;
	try {
		j = JSON.parse(stdout);
	} catch {
		return { status: "unavailable", reason: "unparseable list output" };
	}
	if (!j?.remote || j.remote.available !== true) return { status: "unavailable", reason: j?.remote?.reason || "remote store unavailable" };
	const records = [];
	for (const group of j.remote.groups || []) {
		for (const e of group.entries || []) {
			if (!String(e.key).startsWith(KEY_PREFIX)) continue;
			try {
				records.push({ ...JSON.parse(e.value), _version: e.version });
			} catch {
				/* a hand-edited entry is not a hypothesis */
			}
		}
	}
	return { status: "ok", records };
}

function read(ref, env, run) {
	let out = "";
	try {
		out = run(["show", "--scope", ref.scope, "--key", ref.key, "--json"], env);
	} catch (err) {
		out = String(err.stdout || ""); // `show` exits 1 on a missing key with JSON on stdout
		if (!out.trim()) return { status: "unavailable", reason: `LoreKit CLI failed: ${String(err.code === "ETIMEDOUT" ? "timed out" : err.message || err).split("\n")[0]}` };
	}
	return parseShow(out);
}

function write(ref, record, version, env, run) {
	try {
		run(["write", "--scope", ref.scope, "--key", ref.key, "--value", JSON.stringify(record), "--content-type", "application/json",
			"--tags", tagsFor(record).join(","), "--kind", "bus", "--host", "improve", "--ttl-days", String(TTL_DAYS),
			"--attributes", JSON.stringify(attributesFor(record)),
			"--expected-version", String(version), "--source-agent", "improve", "--remote", "--json"], env);
		return { status: "ok" };
	} catch (err) {
		const text = `${err.stdout || ""}${err.stderr || ""}${err.message || ""}`;
		return /version[ _]conflict/i.test(text) ? { status: "conflict" } : { status: "failed", reason: text.trim().split("\n").pop() || "write failed" };
	}
}

const degraded = (what, reason) => ({ status: "degraded", line: `Degraded: improve bus ${what} — ${reason}` });

export function listRecords({ repo, state, env = lorekitEnv(), run = runLorekit }) {
	let out;
	try {
		out = run(["list", "--scope", refFor(repo, "x").scope, "--tags", TAG, "--json"], env);
	} catch (err) {
		return degraded("not listed", String(err.message || err).split("\n")[0]);
	}
	const parsed = parseList(out);
	if (parsed.status === "unavailable") return degraded("not listed", parsed.reason);
	return { status: "ok", records: state ? parsed.records.filter((r) => r.state === state) : parsed.records };
}

export function getRecord({ repo, id, env = lorekitEnv(), run = runLorekit }) {
	const r = read(refFor(repo, id), env, run);
	if (r.status === "unavailable") return degraded("not read", r.reason);
	return r.status === "found" ? { status: "ok", record: r.value, version: r.version } : { status: "absent" };
}

export function putRecord({ repo, record, env = lorekitEnv(), run = runLorekit }) {
	const w = write(refFor(repo, record.id), record, 0, env, run);
	if (w.status === "ok") return { status: "ok" };
	return w.status === "conflict" ? { status: "exists" } : degraded("not written", w.reason);
}

/**
 * Read, apply one transition, write with expected_version. On a conflict re-read and retry once, which re-checks
 * the transition against what the other writer stored: two `verify` runs cannot both move the same record.
 * An illegal transition throws (the caller's bug); anything unreadable or unwritable is Degraded.
 */
export function applyOnBus({ repo, id, to, reason, at, patch, env = lorekitEnv(), run = runLorekit }) {
	const ref = refFor(repo, id);
	for (let attempt = 0; attempt < 2; attempt++) {
		const r = read(ref, env, run);
		if (r.status === "unavailable") return degraded("not updated", r.reason);
		if (r.status === "absent") return degraded("not updated", `no hypothesis ${id}`);
		const next = applyTransition(r.value, to, { reason, at, patch });
		const w = write(ref, next, r.version, env, run);
		if (w.status === "ok") return { status: "ok", record: next, retried: attempt > 0 };
		if (w.status === "failed") return degraded("not updated", w.reason);
	}
	return degraded("not updated", "expected_version conflicted twice");
}

/**
 * Revise a neutral or regressed parent once: the parent moves to `retried` first (compare-and-swap, so a second
 * revise of the same parent finds it already `retried` and is refused), then the attempt-2 child is written.
 * A crash between the two leaves a `retried` parent with no child; `status` shows it and `--put` repairs it by hand.
 */
export function reviseOnBus({ repo, id, newId, at, patch = {}, env = lorekitEnv(), run = runLorekit }) {
	const got = getRecord({ repo, id, env, run });
	if (got.status !== "ok") return got;
	const child = reviseRecord(got.record, { id: newId, at, patch });
	const taken = getRecord({ repo, id: newId, env, run });
	if (taken.status !== "absent") return taken.status === "ok" ? { status: "exists" } : taken;
	const moved = applyOnBus({ repo, id, to: "retried", reason: `revised as ${newId}`, at, env, run });
	if (moved.status !== "ok") return moved;
	return putRecord({ repo, record: child, env, run });
}

// ──────────────────────────── self-test ───────────────────────────

// `conflicts` = how many writes lose a race; `conflictState` = the state the winning writer left behind (null: only a version bump).
function fakeLorekit({ stored = null, version = 0, conflicts = 0, conflictState = null, available = true, list = null } = {}) {
	const calls = [];
	let lastWrite = null;
	const run = (args) => {
		calls.push(args[0]);
		if (args[0] === "write") lastWrite = args;
		if (args[0] === "list") return JSON.stringify(list);
		if (args[0] === "show") {
			if (!available) return JSON.stringify({ remote: { available: false, reason: "network down" } });
			return JSON.stringify({ remote: stored ? { available: true, found: true, record: { value: JSON.stringify(stored), version } } : { available: true, found: false } });
		}
		const expected = Number(args[args.indexOf("--expected-version") + 1]);
		if (conflicts > 0) {
			conflicts--;
			// Someone else moved the record in between.
			stored = { ...stored, ...(conflictState ? { state: conflictState } : {}) };
			version += 1;
			throw Object.assign(new Error("exit 1"), { stderr: `Error: version conflict — ${args[args.indexOf("--key") + 1]} is at version ${version}, not ${expected}. Nothing was written.\nRe-read it, then retry with --expected-version ${version}.\n` }); // the CLI's real text, captured from a live conflict
		}
		if (expected !== version) throw Object.assign(new Error("exit 1"), { stderr: `Error: version conflict — is at version ${version}, not ${expected}. Nothing was written.\n` });
		stored = JSON.parse(args[args.indexOf("--value") + 1]);
		version += 1;
		return "{}";
	};
	return { run, calls, get stored() { return stored; }, get lastWrite() { return lastWrite; } };
}

function selfTest() {
	const env = { LOREKIT_TOKEN: "x" };
	const rec = (state, extra = {}) => ({ v: 1, id: "h1", state, attempt: 1, parent: null, risk_class: "ui", scores: { composite: 22 }, pr: 7, history: [], ...extra });
	const throws = (fn) => { try { fn(); return false; } catch { return true; } };
	const checks = [
		["machine: the happy path is legal end to end", ["proposed", "validated", "approved", "shipping", "deployed", "confirmed", "closed"].every((s, i, a) => i === 0 || canTransition(a[i - 1], s).ok)],
		["machine: no skipping the human gate", !canTransition("validated", "shipping").ok && !canTransition("proposed", "approved").ok],
		["machine: terminal states go nowhere", ["closed", "escalated", "rejected", "retried"].every((s) => TRANSITIONS[s].length === 0)],
		["machine: a confirmed result cannot be re-judged", !canTransition("confirmed", "regressed").ok],
		["machine: attempt 1 may retry, attempt 2 must escalate", canTransition("neutral", "retried", 1).ok && !canTransition("neutral", "retried", 2).ok && canTransition("neutral", "escalated", 2).ok],
		["machine: an unknown state is refused", !canTransition("proposed", "vibing").ok],
		["apply: appends history and keeps the patch", (() => { const n = applyTransition(rec("deployed"), "confirmed", { reason: "ok", at: "T", patch: { verdict: { verdict: "CONFIRMED" } } }); return n.state === "confirmed" && n.history.at(-1).reason === "ok" && n.verdict.verdict === "CONFIRMED"; })()],
		["apply: an illegal transition throws", throws(() => applyTransition(rec("proposed"), "shipping"))],
		["revise: attempt 2 is a fresh proposal pointing at its parent", (() => { const c = reviseRecord(rec("neutral", { verdict: { verdict: "NEUTRAL" } }), { id: "h2", at: "T", patch: { hypothesis: "a different mechanism" } }); return c.state === "proposed" && c.attempt === 2 && c.parent === "h1" && c.pr === null && c.verdict === null && c.risk_class === "ui" && c.scores.composite === 22 && c.hypothesis === "a different mechanism"; })()],
		["revise: attempt 3 is refused", throws(() => reviseRecord(rec("neutral", { attempt: 2 }), { id: "h3", patch: { hypothesis: "x" } }))],
		["revise: only a neutral or regressed parent", throws(() => reviseRecord(rec("confirmed"), { id: "h2", patch: { hypothesis: "x" } }))],
		["revise: a retried parent cannot be revised again", throws(() => reviseRecord(rec("retried"), { id: "h2", patch: { hypothesis: "x" } }))],
		["revise: the same hypothesis again is refused", throws(() => reviseRecord(rec("neutral", { hypothesis: "same" }), { id: "h2", patch: { hypothesis: "same" } }))],
		["revise: no hypothesis is refused", throws(() => reviseRecord(rec("neutral"), { id: "h2" }))],
		["io: revise moves the parent to retried first, then creates the child", (() => { const f = fakeLorekit({ stored: rec("neutral", { hypothesis: "old" }), version: 4 }); const writes = []; const run = (a) => { if (a[0] === "write") writes.push({ key: a[a.indexOf("--key") + 1], expected: Number(a[a.indexOf("--expected-version") + 1]), value: JSON.parse(a[a.indexOf("--value") + 1]) }); if (a[0] === "show" && a[a.indexOf("--key") + 1].endsWith("h2")) return JSON.stringify({ remote: { available: true, found: false } }); return a[0] === "write" && writes.length === 2 ? "{}" : f.run(a); }; const r = reviseOnBus({ repo: "a/b", id: "h1", newId: "h2", patch: { hypothesis: "new" }, env, run }); return r.status === "ok" && writes.length === 2 && writes[0].key.endsWith("h1") && writes[0].expected === 4 && writes[0].value.state === "retried" && writes[1].key.endsWith("h2") && writes[1].expected === 0 && writes[1].value.attempt === 2 && writes[1].value.parent === "h1"; })()],
		["io: a reused child id leaves the parent untouched", (() => { const f = fakeLorekit({ stored: rec("neutral"), version: 4 }); const r = reviseOnBus({ repo: "a/b", id: "h1", newId: "h2", patch: { hypothesis: "new" }, env, run: f.run }); return r.status === "exists" && !f.calls.includes("write"); })()],
		["io: revising an already retried parent writes nothing", (() => { const f = fakeLorekit({ stored: rec("retried"), version: 5 }); const threw = throws(() => reviseOnBus({ repo: "a/b", id: "h1", newId: "h3", patch: { hypothesis: "x" }, env, run: f.run })); return threw && !f.calls.includes("write"); })()],
		["streak: counts confirmed approvals newest first and stops at the first that did not work", (() => {
			const h = (at) => [{ at, state: "approved", reason: "ok" }];
			const rs = [rec("confirmed", { id: "a", history: h("2026-01-01") }), rec("closed", { id: "b", history: h("2026-01-02") }), rec("neutral", { id: "c", history: h("2026-01-03") }),
				rec("confirmed", { id: "d", history: h("2026-01-04") }), rec("confirmed", { id: "e", history: h("2026-01-05") })];
			return streakFor(rs, "ui") === 2; // e, d count; c (neutral) stops the walk
		})()],
		["streak: unjudged records are skipped, other classes and never-approved records are ignored", (() => {
			const h = (at) => [{ at, state: "approved", reason: "ok" }];
			const rs = [rec("confirmed", { id: "a", history: h("2026-01-01") }), rec("deployed", { id: "b", history: h("2026-01-02") }),
				rec("neutral", { id: "x", risk_class: "api", history: h("2026-01-03") }), rec("closed", { id: "y", history: [] })];
			return streakFor(rs, "ui") === 1;
		})()],
		["key: per repo × id, lower-cased scope", JSON.stringify(refFor("Acme/Web", "h1")) === '{"scope":"repo::acme/web","key":"improve-hypotheses::h1"}'],
		["attributes: listing fields mirror the record", JSON.stringify(attributesFor(rec("deployed"))) === '{"state":"deployed","risk_class":"ui","composite":22,"pr":7}'],
		["list: parses remote entries, skips foreign keys and non-JSON", (() => {
			const j = { remote: { available: true, groups: [{ entries: [
				{ key: "improve-hypotheses::h1", value: JSON.stringify(rec("deployed")), version: 4 },
				{ key: "aw-lessons::x", value: "text" },
				{ key: "improve-hypotheses::bad", value: "not json" }] }] } };
			const p = parseList(JSON.stringify(j));
			return p.status === "ok" && p.records.length === 1 && p.records[0]._version === 4;
		})()],
		["list: unavailable remote is reported, not thrown", parseList(JSON.stringify({ remote: { available: false, reason: "down" } })).status === "unavailable"],
		["io: apply writes the next state at the stored version", (() => { const f = fakeLorekit({ stored: rec("deployed"), version: 3 }); const r = applyOnBus({ repo: "a/b", id: "h1", to: "confirmed", reason: "ok", env, run: f.run }); return r.status === "ok" && f.stored.state === "confirmed" && f.calls.join() === "show,write"; })()],
		["tags: every write carries the machine tag, the skill label, and the new status", (() => {
			const f = fakeLorekit({ stored: rec("deployed"), version: 3 });
			applyOnBus({ repo: "a/b", id: "h1", to: "confirmed", env, run: f.run });
			return f.lastWrite[f.lastWrite.indexOf("--tags") + 1] === "loop::improve-hypotheses,skill::improve,status::confirmed";
		})()],
		["io: a conflict re-reads and retries once", (() => { const f = fakeLorekit({ stored: rec("deployed"), version: 3, conflicts: 1 }); const r = applyOnBus({ repo: "a/b", id: "h1", to: "confirmed", env, run: f.run }); return r.status === "ok" && r.retried && f.calls.join() === "show,write,show,write"; })()],
		["io: a conflict re-checks the transition: two verify runs cannot both move a record", (() => {
			const f = fakeLorekit({ stored: rec("deployed"), version: 3, conflicts: 1, conflictState: "confirmed" }); // the other run already judged it
			return throws(() => applyOnBus({ repo: "a/b", id: "h1", to: "neutral", env, run: f.run })) && f.stored.state === "confirmed";
		})()],
		["io: a second conflict is Degraded", (() => { const f = fakeLorekit({ stored: rec("deployed"), version: 3, conflicts: 2 }); const r = applyOnBus({ repo: "a/b", id: "h1", to: "confirmed", env, run: f.run }); return r.status === "degraded" && /conflicted twice/.test(r.line); })()],
		["io: a missing record is Degraded, not created", (() => { const f = fakeLorekit(); const r = applyOnBus({ repo: "a/b", id: "h1", to: "validated", env, run: f.run }); return r.status === "degraded" && !f.calls.includes("write"); })()],
		["io: an env with no token still tries the CLI, and an unreachable remote is Degraded without a write", (() => { const f = fakeLorekit({ available: false }); const r = applyOnBus({ repo: "a/b", id: "h1", to: "validated", env: lorekitEnv({}), run: f.run }); return r.status === "degraded" && /network down/.test(r.line) && f.calls.join() === "show"; })()],
		["env: no token leaves the CLI's own credentials alone; a token pins the endpoint", (() => { const a = lorekitEnv({}); const b = lorekitEnv({ LOREKIT_API_KEY: "k" }); return a.LOREKIT_TOKEN === undefined && a.LOREKIT_MCP_URL === undefined && b.LOREKIT_TOKEN === "k" && b.LOREKIT_MCP_URL === LOREKIT_DEFAULT_ENDPOINT && a.LOREKIT_TELEMETRY === "0"; })()],
		["io: put expects version 0 and reports an existing key", (() => { const f = fakeLorekit({ stored: rec("proposed"), version: 1 }); return putRecord({ repo: "a/b", record: rec("proposed"), env, run: f.run }).status === "exists"; })()],
		["io: unreachable store lists as Degraded", (() => { const r = listRecords({ repo: "a/b", env, run: () => { throw new Error("spawnSync npx ETIMEDOUT"); } }); return r.status === "degraded" && /^Degraded:/.test(r.line); })()],
		["io: list filters by state", (() => {
			const list = { remote: { available: true, groups: [{ entries: [
				{ key: "improve-hypotheses::h1", value: JSON.stringify(rec("deployed")), version: 1 },
				{ key: "improve-hypotheses::h2", value: JSON.stringify(rec("proposed", { id: "h2" })), version: 1 }] }] } };
			const f = fakeLorekit({ list });
			const r = listRecords({ repo: "a/b", state: "deployed", env, run: f.run });
			return r.records.length === 1 && r.records[0].id === "h1";
		})()],
	];
	let failed = 0;
	for (const [name, ok] of checks) {
		if (!ok) failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
	}
	console.log(failed ? `${failed}/${checks.length} failed` : `${checks.length}/${checks.length} passed`);
	process.exit(failed ? 1 : 0);
}

// ─────────────────────────────── cli ──────────────────────────────

function flags(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith("--")) out[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
	}
	return out;
}

function emit(result) {
	if (result.status === "degraded") console.log(result.line);
	else console.log(JSON.stringify(result.records ?? result.record ?? result));
	process.exit(0); // a bus that could not be reached never fails the caller
}

function main() {
	const argv = process.argv.slice(2);
	if (argv[0] === "--self-test") return selfTest();
	const f = flags(argv);
	try {
		if (argv[0] === "--check") {
			const [from, to] = [argv[1], argv[2]];
			const r = canTransition(from, to, Number(f.attempt) || 1);
			console.log(r.ok ? "ok" : r.reason);
			process.exit(r.ok ? 0 : 1);
		}
		const need = (k) => { if (!f[k] || f[k] === true) throw new Error(`--${k} is required`); return f[k]; };
		const at = typeof f.at === "string" ? f.at : new Date().toISOString();
		const patch = typeof f.patch === "string" ? JSON.parse(f.patch) : {};
		if (f.list) return emit(listRecords({ repo: need("repo"), state: typeof f.state === "string" ? f.state : undefined }));
		if (f.streak) {
			const l = listRecords({ repo: need("repo") });
			return l.status === "ok" ? (console.log(streakFor(l.records, need("risk-class"))), process.exit(0)) : emit(l);
		}
		if (f.get) return emit(getRecord({ repo: need("repo"), id: need("id") }));
		if (f.put) return emit(putRecord({ repo: need("repo"), record: JSON.parse(readFileSync(need("record"), "utf8")) }));
		if (f.apply) return emit(applyOnBus({ repo: need("repo"), id: need("id"), to: need("to"), reason: typeof f.reason === "string" ? f.reason : "", at, patch }));
		if (f.revise) {
			return emit(reviseOnBus({ repo: need("repo"), id: need("id"), newId: need("new-id"), at, patch }));
		}
		console.error("bus.mjs: one of --check --list --get --put --apply --revise --self-test");
		process.exit(2);
	} catch (error) {
		console.error(`bus.mjs: ${error.message}`);
		process.exit(1); // an illegal transition or bad input is the caller's bug, not a degraded store
	}
}

const self = (() => {
	try {
		return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
	} catch {
		return false;
	}
})();
if (self) main();
