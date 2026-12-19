#!/usr/bin/env node
// telemetry.mjs — one atelier.run span per attempt (rules/telemetry.md).
//
// A run is not one process: preflight.mjs, state.mjs, merge-gate.mjs, and prove.mjs are short commands
// with hours of `aw`, CI, and human time between them. Each of them appends to one ledger,
// `<run-dir>/telemetry.jsonl`; the record that ends the run reads it back and exports its spans:
//
//   atelier.run                         root: outcome, stage reached, PR, active vs waiting time, memory
//   ├─ atelier.stage preflight          preflight.mjs itself; its gaps
//   ├─ atelier.stage build              aw, from preflight's end to the companions check (or Build's record)
//   ├─ atelier.stage companions         the after-Build checklist: companions, sentinel, early gate
//   ├─ atelier.stage ready              draft review, undraft, CI, prepare, CI evidence
//   │  └─ atelier.wait ci               a command run through `telemetry.mjs wait ci -- <cmd>`
//   │  └─ atelier.proof AC-n            one per criterion at its last prove --check: method, status, failed before passing
//   └─ atelier.stage merge              gate, prepare --merge
//
// The agent marks nothing by hand except a wait: every stage boundary rides on a command atelier already runs.
// Export is opt-in and never fails the command it rides on; the summary file is written either way.
// The OTLP encoder is pr-reviewer's `otlp.mjs`, imported by path (lib.mjs agentScript), never copied.
//
//   node telemetry.mjs wait <ci|review|human|other> [--run-dir d] -- <cmd …>   runs cmd, records the wait, exits with cmd's code
//   node telemetry.mjs finish [--stage s --decision d --reason r | --outcome stopped --reason r] [--pr url] [--run-dir d]
//   node telemetry.mjs summary [--run-dir d]
//   node telemetry.mjs smoke                    exports one synthetic run and outcome marked atelier.smoke=true
// A run is also marked smoke when ATELIER_SMOKE=1|true is set (tests) or the repo has no `origin` remote (a scratch repo).
//   node telemetry.mjs --self-test
// Explicit run directories win. Otherwise use the shared Git directory or a clone-specific temporary directory.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, appendFileSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { observe } from "./friction.mjs";
import { collectUsage } from "./usage.mjs";
import { agentScript, fingerprint, isMain, makeTester, needsYou as needsYouOf, parseArgs } from "./lib.mjs";

// The repo-local `.agents/aw/.env` layer is pr-reviewer's `export-env.mjs`, loaded once by path (never copied). An
// ATELIER_EXPORT_ENV_MJS naming a missing file, or a checkout without the module, leaves the settings to process env alone.
const exportEnv = await (async () => {
	try {
		const override = process.env.ATELIER_EXPORT_ENV_MJS;
		const file = override ? (existsSync(override) ? override : null) : agentScript("pr-reviewer", "export-env.mjs", "ATELIER_EXPORT_ENV_MJS");
		return file ? (await import(pathToFileURL(file).href)).exportEnv : (env) => env;
	} catch {
		return (env) => env;
	}
})();

export const LEDGER_FILE = "telemetry.jsonl";
export const SUMMARY_FILE = "telemetry-summary.json";
export const SERVICE = "atelier";
export const SCOPE_NAME = "agent-skills/atelier";
export const STAGES = Object.freeze(["preflight", "setup", "build", "companions", "ready", "merge"]);
export const DECISIONS = Object.freeze(["proceed", "skipped", "refuse", "hold", "failed", "ask"]);
// `awaiting_go`: the gate and the approval passed and the run stopped before the merge because the repo or the
// run asked it to (Merge `ask`); kept apart from `held`, since nothing is wrong and nothing is waited out.
export const OUTCOMES = Object.freeze(["merged", "held", "refused", "failed", "stopped", "abandoned", "awaiting_go"]);
export const WAIT_KINDS = Object.freeze(["ci", "review", "human", "other"]);
export const RUN_STATES = Object.freeze(["active", ...WAIT_KINDS.map((k) => `waiting_${k}`), ...OUTCOMES]);
export const STATE_GAUGE = "atelier.run.state";
export const RUN_COUNTER = "atelier.runs";
export const MERGED_COUNTER = "atelier.prs.merged";
export const LOOP_COUNTER = "atelier.loops";
export const TOKENS_COUNTER = "atelier.tokens";
export const COST_COUNTER = "atelier.cost.micro_usd";
const RUN_ENDING = new Set(["refuse", "hold", "failed", "ask"]);
const NEXT_STAGE = { build: "ready", ready: "merge" };
const COUNTER_STEP_NS = 30n * 1_000_000_000n;
const COUNTER_MAX_POINTS = 480;
const SECONDS_BOUNDS = [10, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 14400, 28800, 86400];
// An abandoned run active this long or less, with no decision, is `duplicate` (rules/telemetry.md § Abandoned runs).
export const DUPLICATE_MAX_ACTIVE_S = 20;
// lessons_used exports as atelier.memory.lessons_used; the fast-lane keys export unprefixed, as memory.<key>, the names every host shares.
const MEMORY_KEYS = { lessons_used: "int", arm: ["on", "off", "file"], loaded: "int", bytes: "int", ids: "list", applied: "list", applied_count: "int" };

const nowNs = () => BigInt(Date.now()) * 1_000_000n;
const warn = (msg) => process.stderr.write(`atelier-telemetry: ${msg}\n`);

// ───────────────────────────── where the ledger lives ─────────────────────────────

// The git common dir is shared by every worktree of a clone, so Build's worktree and the main checkout
// write one ledger; ATELIER_RUN_DIR separates two concurrent runs in one clone.
function checkRunDir(dir) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	accessSync(dir, constants.W_OK | constants.X_OK);
	for (const file of [LEDGER_FILE, SUMMARY_FILE, "run.json"]) {
		try {
			accessSync(join(dir, file), constants.W_OK);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
}

export function resolveRunDir({ dir, cwd = process.cwd(), env = process.env } = {}) {
	if (typeof dir === "string" && dir) return dir;
	if (env.ATELIER_RUN_DIR) return env.ATELIER_RUN_DIR;
	const git = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
	const common = git.status === 0 && git.stdout.trim();
	if (!common) return join(tmpdir(), "atelier-telemetry", createHash("sha256").update(cwd).digest("hex").slice(0, 12));
	const preferred = join(common, "atelier-telemetry");
	const clone = createHash("sha256").update(common).digest("hex").slice(0, 16);
	const uid = process.getuid?.();
	const fallback = join(tmpdir(), `atelier-telemetry-${uid ?? "user"}-${clone}`);
	// A Codex run can start elevated and resume inside the sandbox. Both steps need the same journal.
	if (!env.CODEX_THREAD_ID && !existsSync(fallback)) {
		try {
			checkRunDir(preferred);
			return preferred;
		} catch (error) {
			if (!["EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
		}
	}
	mkdirSync(fallback, { recursive: true, mode: 0o700 });
	const stat = lstatSync(fallback);
	if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
		throw new Error(`expected a private run directory at ${fallback}`);
	}
	checkRunDir(fallback);
	return fallback;
}

export function readLedger(runDir) {
	const p = join(runDir, LEDGER_FILE);
	if (!existsSync(p)) return [];
	const out = [];
	for (const line of readFileSync(p, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const r = JSON.parse(line);
			if (r && typeof r.t === "string" && /^\d+$/.test(String(r.ns))) out.push(r);
		} catch {} // a torn line from a crash is skipped
	}
	return out;
}

export function appendRecord(runDir, rec) {
	mkdirSync(runDir, { recursive: true });
	const { ns, ...rest } = rec;
	appendFileSync(join(runDir, LEDGER_FILE), `${JSON.stringify({ ns: String(ns ?? nowNs()), ...rest })}\n`, "utf8");
}

const hasRun = (records) => records.some((r) => r.t === "run");
const isFinished = (records) => records.some((r) => r.t === "finish");

// ───────────────────────────── facts and buckets ─────────────────────────────

export function detectHarness(env = process.env, exists = existsSync) {
	if (env.ATELIER_HARNESS) return env.ATELIER_HARNESS;
	if (env.CLAUDECODE === "1") return "claude-code";
	if (exists("/tmp/workspace/agent-skills/env.sh")) return "agent0";
	if (env.AGENT === "amp" || env.AMP_CURRENT_THREAD_ID) return "amp";
	if (env.CODEX_THREAD_ID) return "codex";
	if (env.AMP_THREAD_ID) return "amp";
	return null;
}

// A PR URL, or a bare number (`--pr 41`) resolved against the run's repo.
export function prFacts(pr, repo = null) {
	const m = String(pr ?? "").match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/);
	if (m) return { repo: `${m[1]}/${m[2]}`, pr_number: Number(m[3]), pr_url: `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` };
	const n = String(pr ?? "").trim().match(/^#?(\d+)$/);
	return n && repo ? { pr_number: Number(n[1]), pr_url: `https://github.com/${repo}/pull/${n[1]}` } : {};
}

// `--ticket`: a Linear id or URL, a GitHub issue URL or `#n`, or any short id; `--task`: a one-line title.
export function workFacts({ ticket = null, task = null, repo = null } = {}) {
	const out = {};
	const tk = String(ticket ?? "").trim();
	if (tk) {
		const linear = tk.match(/linear\.app\/[^/\s]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)/);
		const gh = tk.match(/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)/);
		const hash = tk.match(/^#(\d+)$/);
		if (/^https?:\/\//.test(tk)) out.ticket_url = tk.slice(0, 300);
		if (linear) out.ticket_id = linear[1].toUpperCase();
		else if (gh) out.ticket_id = `${gh[1]}/${gh[2]}#${gh[3]}`;
		else if (hash && repo) Object.assign(out, { ticket_id: `${repo}#${hash[1]}`, ticket_url: `https://github.com/${repo}/issues/${hash[1]}` });
		else if (/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(tk)) out.ticket_id = tk.toUpperCase();
		else if (!out.ticket_url) out.ticket_id = tk.replace(/\s+/g, " ").slice(0, 80);
	}
	const title = String(task ?? "").replace(/\s+/g, " ").trim();
	if (title) out.task_title = title.length > 120 ? `${title.slice(0, 119)}…` : title;
	return out;
}

// The one always-filled column a dashboard table shows: PR › ticket › repo@branch › unknown.
export function workRef(f = {}) {
	if (f.pr_url) return f.pr_url;
	if (f.ticket_url) return f.ticket_url;
	if (f.ticket_id) return f.ticket_id;
	if (f.repo) return f.branch ? `${f.repo}@${f.branch}` : f.repo;
	return "unknown";
}

export const smokeEnv = (env = process.env) => /^(1|true)$/i.test(String(env.ATELIER_SMOKE ?? "").trim());

// Test and scratch runs stay off the dashboards: ATELIER_SMOKE wins, then a repo with no `origin` remote.
export function smokeFacts(env = process.env, repo = null) {
	if (smokeEnv(env)) return { smoke: true, smoke_reason: "env" };
	if (!repo) return { smoke: true, smoke_reason: "no-remote" };
	return {};
}

function originRepo(cwd = process.cwd()) {
	try {
		const url = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		const slug = url.replace(/\.git$/, "").split(/[/:]/).slice(-2).join("/");
		return /^[^/]+\/[^/]+$/.test(slug) ? slug : null;
	} catch {
		return null;
	}
}

function currentBranch(cwd = process.cwd()) {
	try {
		const b = execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		return b && b !== "HEAD" ? b : null;
	} catch {
		return null;
	}
}

// Best effort, never blocking: the open PR for the current branch, or null on any failure.
export function openPrUrl(cwd = process.cwd()) {
	try {
		const r = spawnSync("gh", ["pr", "view", "--json", "url,state", "-q", 'select(.state == "OPEN") | .url'], { cwd, encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
		const url = r.status === 0 ? String(r.stdout || "").trim() : "";
		return /\/pull\/\d+$/.test(url) ? url : null;
	} catch {
		return null;
	}
}

function operatorLogin(env, cwd) {
	if (env.ATELIER_SMOKE === "1") return null;
	try {
		return execFileSync("gh", ["api", "graphql", "-f", "query={viewer{login}}", "--jq", ".data.viewer.login // empty"], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
	} catch { return null; }
}

export function hostFacts(env = process.env, cwd = process.cwd()) {
	const out = { operator: operatorLogin(env, cwd) };
	const harness = detectHarness(env);
	if (harness) out.harness = harness;
	if (env.ATELIER_MODEL) out.model = env.ATELIER_MODEL;
	// Links this run's trace to the harness's own spans for the same conversation (Amp's plugin spans carry it).
	const conversation = env.AMP_CURRENT_THREAD_ID || env.AMP_THREAD_ID || env.CODEX_THREAD_ID;
	if (conversation) out.conversation = conversation;
	// Claude Code's session id names the transcripts the usage is read from. It is kept apart from `conversation` so the trace link and the resume correlation stay as they were.
	if (harness === "claude-code" && env.CLAUDE_CODE_SESSION_ID) out.usage_session = env.CLAUDE_CODE_SESSION_ID;
	const repo = originRepo(cwd);
	if (repo) out.repo = repo;
	const branch = currentBranch(cwd);
	if (branch) out.branch = branch;
	try {
		const here = dirname(fileURLToPath(import.meta.url));
		const v = execFileSync("git", ["-C", here, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		if (v) out.version = v;
	} catch {}
	return out;
}

// A stage reason is free text; metrics and dashboards group by this bounded enum instead.
export const REASON_BUCKETS = Object.freeze([
	"none", "merged", "superseded", "duplicate", "existing_pr", "accepted_skip", "companions_skipped", "ci_not_run_draft", "ci_not_run", "ci_pending",
	"ci_red", "gate_contract", "gate_ci", "gate_proof", "proof_missing", "proof_incomplete", "automerge_neutral", "automerge_protected", "human_hold",
	"approval_wait", "checks_failed", "no_handback", "prepare_blocked", "preflight_gap", "other", "awaiting_go", "escalated",
]);

export function reasonBucket(reason) {
	const r = String(reason ?? "").trim();
	if (!r) return "none";
	// approval-wait.mjs's own `ask` line (the repo's `autonomy: ask`, or `--stop-before merge`), and state.mjs's
	// `escalated` stop: both are exact script lines, read first so no broader pattern below claims them.
	if (/^APPROVAL_WAIT: ask\b/.test(r)) return "awaiting_go";
	if (/^escalated:/.test(r)) return "escalated";
	if (/^merged\b/i.test(r)) return "merged";
	if (/^superseded\b/i.test(r)) return "superseded";
	if (/existing PR/i.test(r)) return "existing_pr";
	if (/^accepted skip/i.test(r)) return "accepted_skip";
	if (/^skipped:/i.test(r)) return "companions_skipped";
	if (/MERGE_GATE/.test(r)) return /no proof the criteria hold/.test(r) ? "gate_proof" : /contract|flag|deployment-verify/i.test(r) ? "gate_contract" : "gate_ci";
	// Ready's own "proof: <first problem>" (rules/ready.md § Proof): an entirely missing intent region or
	// report stays proof_missing — nothing ran yet; every other problem (open or failed criteria, a bad
	// verdict, a stale screenshot, a missing spec block) means a report exists but is not yet complete.
	// Covers both producers of this text: verify-comment.mjs's PR-comment mode ("no intent region"/"no
	// aggregate region") and its local/browser modes ("no intent.md"/"no report.md"/"no browser report").
	if (/^proof:/i.test(r)) return /no (?:intent|aggregate) region|no (?:intent|report)\.md|no browser report/i.test(r) ? "proof_missing" : "proof_incomplete";
	// An external score-based AutoMerge bot (Darkplane, or any repo's `.agents/aw/merge-gate-bot.yml` bot):
	// a "neutral" verdict is the bot declining to decide at all, read before the generic `approval_wait`
	// text ("…so it did not approve: a person has to review") it is usually paired with, so it is not lost
	// to the broader bucket; a decline naming a protected path is the bot's own policy sending a specific
	// file or area to a human, not an ordinary unapproved review.
	if (/(?:automerge|auto-merge|auto-approval|darkplane|merge-gate bot)[^.]*\bneutral\b|\bneutral\b[^.]*(?:automerge|auto-merge|auto-approval|darkplane|merge-gate bot)/i.test(r)) return "automerge_neutral";
	if (/protected path/i.test(r) && /automerge|auto-merge|auto-approval|darkplane|merge-gate bot/i.test(r)) return "automerge_protected";
	// A person explicitly asked atelier to hold a PR whose gate already passed (rules/merge.md), never a
	// mechanical block: "withheld"/"standing instruction" is the tell, read before `approval_wait` below so
	// a passing-gate hold is not read as a pending review.
	if (/withheld|standing instruction|asked (?:not )?to (?:hold|merge)|holding for (?:a )?human/i.test(r)) return "human_hold";
	// approval-wait.mjs's own "manual" outcomes (a required review, a declined or missing auto-approval
	// check, a manual-merge path, or a stale reviewDecision) — every one ends "a person has to review".
	if (/a person has to review|manual-merge|review is required|review decision is still|changes? (?:were|was) requested/i.test(r)) return "approval_wait";
	if (/CI not run: draft/i.test(r)) return "ci_not_run_draft";
	if (/CI not run|not-run/i.test(r)) return "ci_not_run";
	if (/CI: pending|\bpending\b/i.test(r)) return "ci_pending";
	if (/CI: red|\bred\b/i.test(r)) return "ci_red";
	if (/CHECKS \d+\/\d+ FAIL/.test(r)) return "checks_failed";
	if (/AW RUN COMPLETE/.test(r)) return "no_handback";
	if (/preflight|--accept-gaps|\bgaps?\b/i.test(r)) return "preflight_gap";
	if (/prepare|blocked|conflict/i.test(r)) return "prepare_blocked";
	return "other";
}

// `--memory "lessons_used=2"`: only these keys, only these value shapes.
export function parseMemory(s) {
	const out = {};
	for (const pair of String(s ?? "").split(",")) {
		const [k, v] = pair.split("=").map((x) => x?.trim());
		const shape = MEMORY_KEYS[k];
		if (!shape || v === undefined) continue;
		if (shape === "int" && /^\d+$/.test(v)) out[k] = Number(v);
		else if (Array.isArray(shape) && shape.includes(v)) out[k] = v;
		else if (shape === "list" && /^[\w:@/*.|-]*$/.test(v)) out[k] = v.split("|").filter(Boolean).join(",");
	}
	return out;
}

export function outcomeOf(decision) {
	if (!decision) return "stopped";
	if (decision.stage === "merge" && decision.decision === "proceed") return "merged";
	return { refuse: "refused", hold: "held", failed: "failed", ask: "awaiting_go" }[decision.decision] ?? "stopped";
}

// ───────────────────────────── the run ─────────────────────────────

// Pure: a ledger → the run's spans. A run with no finish is closed at `now` (for `summary`).
export function buildRun(records, now = nowNs()) {
	const sorted = records.map((r, i) => ({ r, i, ns: BigInt(r.ns) })).sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.i - b.i));
	const runRec = sorted.find((x) => x.r.t === "run");
	if (!runRec) return null;
	const run = {
		runId: String(runRec.r.run_id), facts: { ...(runRec.r.facts || {}) }, startNs: runRec.ns, endNs: now,
		stages: [], waits: [], loops: [], attrs: {}, memory: {}, decisions: [], finish: null, proof: new Map(),
	};
	let open = null;
	let boundary = runRec.ns;
	const close = (at, extra = {}) => {
		if (!open) return null;
		open.endNs = at;
		Object.assign(open, extra);
		run.stages.push(open);
		const closed = open;
		open = null;
		boundary = at;
		return closed;
	};
	const start = (name, at, attrs = {}) => {
		close(at);
		open = { name, startNs: at, endNs: null, attrs: { ...attrs }, decision: null, reason: "" };
	};
	for (const { r, ns } of sorted) {
		if (ns < run.startNs || run.finish) continue;
		if (r.t === "facts") {
			Object.assign(run.facts, r.facts || {});
			if (r.pr) Object.assign(run.facts, prFacts(r.pr, run.facts.repo));
		}
		// A stage already open stays open: `--record build skipped` opens ready, then `--next` names ready again.
		else if (r.t === "stage") {
			if (open?.name !== r.name) {
				start(r.name, ns, r.attrs);
				open.implicit = r.implicit === true;
			}
		}
		else if (r.t === "attr") {
			if (r.target === "stage" && open) Object.assign(open.attrs, r.attrs || {});
			else Object.assign(run.attrs, r.attrs || {});
		} else if (r.t === "memory") {
			for (const [k, v] of Object.entries(r.memory || {})) {
				run.memory[k] = typeof v === "number" ? (run.memory[k] ?? 0) + v : v;
			}
		} else if (r.t === "loop") {
			run.loops.push({ edge: r.edge, to: r.to, iteration: r.iteration, max: r.max, result: r.result, stop: r.stop || null, fingerprint: r.fingerprint || null, ns, stage: open?.name ?? null });
		} else if (r.t === "proof") {
			// The last check decides each criterion's status; a fail on any earlier check marks it recovered once it passes.
			for (const c of r.criteria || []) {
				const prev = run.proof.get(c.id);
				run.proof.set(c.id, { method: c.method, status: c.status, checks: (prev?.checks ?? 0) + 1, failed: !!prev?.failed || c.status === "fail", ns });
			}
			// Comma lists, so a dashboard groups runs by the profiles that shaped their criteria.
			if (r.profiles) Object.assign(run.attrs, { "intent.profiles": (r.profiles.all ?? []).join(",") || null, "intent.profiles.repo": (r.profiles.repo ?? []).join(",") || null });
		} else if (r.t === "wait") {
			if (r.phase === "start") run.waits.push({ kind: r.kind, startNs: ns, endNs: null, attrs: {}, stage: open?.name ?? null });
			else {
				const w = [...run.waits].reverse().find((x) => x.endNs === null && x.kind === r.kind);
				if (w) Object.assign(w, { endNs: ns, attrs: { ...w.attrs, ...(r.attrs || {}) } });
			}
		} else if (r.t === "decision") {
			// A decision closes the open span; with none open (a resume with no --next) it spans from the last boundary.
			if (!open) open = { name: r.stage, startNs: boundary, endNs: null, attrs: {}, decision: null, reason: "" };
			const extra = { decision: r.decision, reason: r.reason || "", recordedAs: r.stage, sha: r.sha || null, holdKind: r.kind || null, holdRepeat: r.repeat || null };
			if (r.sha && r.sha === run.facts.head_sha) extra.contributor = run.facts.contributor;
			if (open.name === "companions" && r.stage === "build") {
				const build = [...run.stages].reverse().find((s) => s.name === "build");
				if (build && !build.decision) Object.assign(build, extra); // r.stage is "build" here, so the hold kind and its repeat ride along too
			}
			close(ns, extra);
			if (r.pr) Object.assign(run.facts, prFacts(r.pr, run.facts.repo));
			if (r.sha) run.facts.head_sha = r.sha;
			run.decisions.push({ stage: r.stage, decision: r.decision, reason: r.reason || "", kind: r.kind || null, repeat: r.repeat || null, ns });
			if (!RUN_ENDING.has(r.decision) && !(r.stage === "merge" && r.decision === "proceed") && NEXT_STAGE[r.stage]) start(NEXT_STAGE[r.stage], ns);
		} else if (r.t === "finish") {
			run.finish = { ...r, ns };
			run.outcome0 = r.outcome;
			run.endNs = ns;
		}
	}
	// A preflight stop never ran the stage preflight opened on spec: drop it, so the run reached preflight.
	if (open?.implicit && run.outcome0 === "stopped") open = null;
	close(run.endNs);
	for (const w of run.waits) if (w.endNs === null) Object.assign(w, { endNs: run.endNs, open: true });
	const last = run.decisions.at(-1) ?? null;
	run.outcome = run.finish?.outcome && OUTCOMES.includes(run.finish.outcome) ? run.finish.outcome : outcomeOf(last);
	run.stageReached = [...run.stages].reverse().find((s) => s.name !== "setup")?.name ?? "preflight";
	run.lastDecision = last;
	// What a held run waits on: the closing hold's kind, or the one `--next` refused to repeat (markEscalated).
	run.holdKind = (last?.decision === "hold" ? last.kind : null) ?? run.attrs["run.hold_kind"] ?? null;
	run.holdRepeat = (last?.decision === "hold" ? last.repeat : null) ?? run.attrs["run.hold_repeat"] ?? null;
	const total = Number(run.endNs - run.startNs) / 1e9;
	const waitS = run.waits.reduce((a, w) => a + Number(w.endNs - w.startNs) / 1e9, 0);
	run.totalS = total;
	run.waitS = Math.min(waitS, total);
	run.loopEnd = run.loops.findLast((l) => l.result === "stop")?.stop ?? null;
	run.needsYou = run.loopEnd ? "decide" : (run.holdKind ? needsYouOf(run.holdKind) : (run.outcome === "awaiting_go" ? "approve" : null));
	// A run that decided nothing and was active for seconds is a double invocation or a dropped start, not lost work.
	run.duplicate = run.outcome === "abandoned" && run.decisions.length === 0 && run.totalS - run.waitS <= DUPLICATE_MAX_ACTIVE_S;
	if (run.proof.size) {
		const all = [...run.proof.values()];
		const count = (f) => all.filter(f).length;
		Object.assign(run.attrs, {
			"proof.criteria": all.length,
			"proof.passed": count((c) => c.status === "pass"),
			"proof.failed": count((c) => c.status === "fail") || null,
			"proof.missing": count((c) => c.status === "missing"),
			"proof.human": count((c) => c.status === "human") || null,
			"proof.recovered": count((c) => c.failed && c.status === "pass") || null,
		});
	}
	return run;
}

// Where a run is right now: its outcome once finished, else waiting on a CI/review/human wait that is still open, else active.
export function stateOf(run) {
	if (run.finish) return run.outcome;
	const open = [...run.waits].reverse().find((w) => w.open);
	return open ? `waiting_${open.kind}` : "active";
}

// One gauge point per transition: the value is the transition's epoch seconds, so `topk by (run) (1, …)` reads a run's current state.
export function addStateGauge(ex, run, atNs) {
	const [, name] = String(run.facts.repo || "").split("/");
	const terminal = Boolean(run.finish);
	const bucket = terminal ? (run.duplicate ? "duplicate" : reasonBucket(run.finish?.reason ?? run.lastDecision?.reason ?? "")) : null;
	ex.gauge(STATE_GAUGE, Number(atNs) / 1e9, {
		"atelier.run.id": run.runId,
		"atelier.work.ref": workRef(run.facts),
		"vcs.repository.name": name || null,
		"atelier.stage.name": run.stageReached,
		"atelier.run.state": stateOf(run),
		"atelier.reason_bucket": bucket,
		"atelier.hold_kind": terminal ? run.holdKind : null,
		...people(run.facts),
		...(run.facts.smoke === true ? { "atelier.smoke": true } : {}),
	}, "s");
}

const spanId = (runId, key) => createHash("sha256").update(`atelier:${runId}:${key}`).digest("hex").slice(0, 16);
export const traceIdFor = (runId) => createHash("sha256").update(`atelier:${runId}`).digest("hex").slice(0, 32);

// The PR may first appear on the final decision. Resolve against the completed facts, not preflight alone.
function continuationPath(dir, { conversation, pr_url, smoke }) {
	if (!conversation || !pr_url || smoke) return null;
	const key = createHash("sha256").update(JSON.stringify([conversation, pr_url.toLowerCase()])).digest("hex");
	return join(dir, `continuation-${key}.json`);
}

function correlate(dir, run, saved) {
	const file = continuationPath(dir, run.facts);
	if (!file) return;
	try {
		const { workflow, traceId, spanId, end } = saved ?? JSON.parse(readFileSync(file, "utf8"));
		if (!/^[a-f0-9]{16}$/.test(workflow) || !/^[a-f0-9]{32}$/.test(traceId) || !/^[a-f0-9]{16}$/.test(spanId)) return;
		const gap = run.startNs - BigInt(end);
		if (gap < 0n) return;
		run.workflow = workflow;
		if (gap <= 1800_000_000_000n) {
			run.traceId = traceId;
			run.parent = { parentSpanId: spanId };
		} else run.parent = { links: [{ traceId, spanId }] };
		return { workflow, traceId, spanId, end };
	} catch { /* Missing or torn context starts an independent workflow. */ }
}

function prefixed(bag) {
	const out = {};
	for (const [k, v] of Object.entries(bag || {})) {
		if (v === undefined || v === null || v === "") continue;
		out[k.startsWith("atelier.") ? k : `atelier.${k}`] = v;
	}
	return out;
}

function people(f) {
	return {
		...(f.operator ? { "atelier.run.operator": f.operator } : {}),
		...(f.author ? { "atelier.pr.author": f.author } : {}),
		...(f.contributor ? { "atelier.commit.author": f.contributor } : {}),
	};
}

export function identity(run) {
	const f = run.facts;
	const [owner, name] = String(f.repo || "").split("/");
	return {
		"vcs.repository.name": name || null,
		"vcs.owner.name": owner || null,
		"vcs.repository.url.full": owner && name ? `https://github.com/${owner}/${name}` : null,
		"vcs.change.id": f.pr_number ? String(f.pr_number) : null,
		"vcs.ref.head.revision": f.head_sha || null,
		"vcs.ref.head.name": f.branch || null,
		"atelier.pr.url": f.pr_url || null,
		...people(f),
		"atelier.ticket.id": f.ticket_id || null,
		"atelier.ticket.url": f.ticket_url || null,
		"atelier.task.title": f.task_title || null,
		"atelier.work.ref": workRef(f),
		"atelier.run.id": run.runId,
		"atelier.workflow.id": run.workflow ?? run.runId,
		"atelier.harness": f.harness || null,
		"gen_ai.request.model": f.model || null,
		"gen_ai.conversation.id": f.conversation || null,
		"atelier.smoke": f.smoke === true ? true : null,
		"atelier.smoke_reason": f.smoke === true ? f.smoke_reason || null : null,
	};
}

// Points for a CUMULATIVE counter with one series per run: a 0 on every label set from just after the start and
// every 30 s, then the final point (pr-reviewer references/run-counter.md holds why).
export function counterPoints(startNs, endNs, labelSets, finalValue) {
	const first = startNs + 1_000_000n;
	const last = endNs > first ? endNs : first + 1_000_000n;
	const steps = Number((last - 1n - first) / COUNTER_STEP_NS) + 1;
	const skip = Math.max(0, steps - (COUNTER_MAX_POINTS - 2));
	const zeros = [first];
	for (let k = Math.max(1, skip); k < steps; k++) zeros.push(first + BigInt(k) * COUNTER_STEP_NS);
	return labelSets.flatMap((labels) => [
		...zeros.map((timeNs) => ({ attributes: labels, timeNs, value: 0 })),
		{ attributes: labels, timeNs: last, value: finalValue(labels) },
	]);
}

// Match dash0-agent-plugin's config.Load/PluginOption/authToken contract. A project file replaces the
// user file; generic DASH0_* never supplies authentication. Fixtures read no host files or keychain.
function ampPluginTarget(env, { cwd, home, keychain }) {
	const config = {};
	if (home !== null) {
		let root = cwd;
		try { root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || cwd; } catch {}
		for (const file of [join(root, ".amp/dash0-agent-plugin.local.md"), join(home, ".amp/dash0-agent-plugin.local.md")]) {
			let text;
			try { text = readFileSync(file, "utf8"); } catch { continue; }
			let frontmatter = false;
			for (const line of text.replace(/^\ufeff/, "").split(/\r?\n/)) {
				if (line.trim() === "---") { if (frontmatter) break; frontmatter = true; continue; }
				if (!frontmatter) continue;
				const colon = line.indexOf(":");
				if (colon < 1) continue;
				const key = line.slice(0, colon).trim();
				if (!key || Object.hasOwn(config, key)) continue;
				config[key] = line.slice(colon + 1).trim().replace(/^"(.*)"$/, "$1");
			}
			break;
		}
	}
	if (config.enabled === "false") return { endpoint: "", headers: {}, source: "AMP_PLUGIN_DISABLED" };
	const option = (key) => env[`AMP_PLUGIN_OPTION_${key}`] || config[key.toLowerCase()] || env[`DASH0_${key}`] || "";
	let token = "";
	const service = option("AUTH_TOKEN_KEYCHAIN_SERVICE");
	if (service) token = keychain(service, option("AUTH_TOKEN_KEYCHAIN_ACCOUNT"));
	token ||= env.AMP_PLUGIN_OPTION_AUTH_TOKEN || config.auth_token || "";
	let endpoint = option("OTLP_URL");
	if (!endpoint || !token) return { endpoint: "", headers: {}, source: "none" };
	if (!endpoint.includes("://")) endpoint = `https://${endpoint}`;
	try {
		const url = new URL(endpoint);
		if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return { endpoint: "", headers: {}, source: "none" };
	} catch { return { endpoint: "", headers: {}, source: "none" }; }
	const headers = { Authorization: `Bearer ${token}` };
	const dataset = option("DATASET");
	if (dataset) headers["Dash0-Dataset"] = dataset;
	return { endpoint, headers, source: "AMP_PLUGIN" };
}

function keychainToken(service, account) {
	if (process.platform !== "darwin") return "";
	try {
		return execFileSync("security", ["find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
	} catch { return ""; }
}

export function exportTarget(env = process.env, { cwd = process.cwd(), home = env === process.env ? homedir() : null, keychain = env === process.env ? keychainToken : () => "" } = {}) {
	env = exportEnv(env);
	const mode = String(env.ATELIER_TELEMETRY || "").toLowerCase();
	if (mode === "off") return { endpoint: "", headers: {}, source: "off" };
	if (env.ATELIER_OTLP_ENDPOINT) return { endpoint: env.ATELIER_OTLP_ENDPOINT, headers: parseHeaders(env.ATELIER_OTLP_HEADERS), source: "ATELIER_OTLP_*" };
	if (env.PR_REVIEWER_OTLP_ENDPOINT && String(env.PR_REVIEWER_TELEMETRY || "").toLowerCase() !== "off") {
		return { endpoint: env.PR_REVIEWER_OTLP_ENDPOINT, headers: parseHeaders(env.PR_REVIEWER_OTLP_HEADERS), source: "PR_REVIEWER_OTLP_*" };
	}
	if (mode === "on" && env.OTEL_EXPORTER_OTLP_ENDPOINT) {
		return { endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT, headers: parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS), source: "OTEL_EXPORTER_OTLP_*" };
	}
	if (detectHarness(env) === "amp") return ampPluginTarget(env, { cwd, home, keychain });
	return { endpoint: "", headers: {}, source: "none" };
}

export function parseHeaders(s) {
	const out = {};
	for (const pair of String(s || "").split(",")) {
		const i = pair.indexOf("=");
		if (i <= 0) continue;
		let v = pair.slice(i + 1).trim();
		try {
			v = decodeURIComponent(v);
		} catch {}
		out[pair.slice(0, i).trim()] = v;
	}
	return out;
}

async function loadOtlp(env = process.env) {
	return import(pathToFileURL(agentScript("pr-reviewer", "otlp.mjs", "ATELIER_OTLP_MJS", env)).href);
}

function resource(f, traceId) {
	return {
		"service.name": SERVICE,
		"service.namespace": "agent-skills",
		"service.version": f.version || null,
		// One instance per run: the counters' series are per run, so a run's 1 always has its own 0 baseline.
		"service.instance.id": traceId,
	};
}

// What one window spent, as span attributes. Absent when the harness could not report usage: unknown is never 0.
// `gen_ai.usage.input_tokens` counts cache reads, as Amp's report does; the cost is an estimate from the price table.
export function usageAttrs(u) {
	if (!u) return {};
	return {
		"gen_ai.usage.input_tokens": u.input,
		"gen_ai.usage.output_tokens": u.output,
		"gen_ai.usage.cache_read.input_tokens": u.cache_read,
		"atelier.usage.requests": u.requests,
		"atelier.usage.models": u.models.map((m) => m.model).join(","),
		"atelier.usage.by_model": JSON.stringify(u.models.map((m) => ({ model: m.model, requests: m.requests, input: m.input, output: m.output, cache_read: m.cache_read, ...(m.usd === null ? {} : { usd: Math.round(m.usd * 1e6) / 1e6 }) }))),
		"atelier.cost.usd": u.usd === null ? null : Math.round(u.usd * 1e6) / 1e6,
	};
}

// The two usage counters, one series per (model, stage, …) of this run, shaped like the run counters: a 0 every 30 s from
// the start, then the total (counterPoints). The windows are summed per stage name, and a model without a price adds tokens but no cost.
function addUsageCounters(ex, run, smoke) {
	const tokens = new Map();
	const cost = new Map();
	const bump = (map, labels, value) => {
		const key = JSON.stringify(labels);
		map.set(key, { labels, value: (map.get(key)?.value ?? 0) + value });
	};
	run.stages.forEach((s, i) => {
		for (const r of run.usage?.stages?.[i]?.models ?? []) {
			const base = { "atelier.usage.model": r.model, "atelier.stage.name": s.name, ...smoke };
			for (const [type, value] of [["input", r.input - r.cache_read], ["output", r.output], ["cache_read", r.cache_read]]) bump(tokens, { ...base, "gen_ai.token.type": type }, Math.max(0, value));
			if (r.usd !== null) bump(cost, { ...base, "atelier.run.outcome": run.outcome, ...(run.loopEnd ? { "atelier.run.loop_end": run.loopEnd } : {}) }, Math.round(r.usd * 1e6));
		}
	});
	for (const [name, unit, map] of [[TOKENS_COUNTER, "{token}", tokens], [COST_COUNTER, "{micro_usd}", cost]]) {
		if (!map.size) continue;
		const total = (labels) => map.get(JSON.stringify(labels)).value;
		ex.cumulativeSum(name, { unit, startNs: run.startNs, points: counterPoints(run.startNs, run.endNs, [...map.values()].map((e) => e.labels), total) });
	}
}

// The exporter for a built run: the trace, the stage and wait histograms, and the two counters. Unflushed.
export function toExporter(run, env, otlp) {
	const { endpoint, headers } = exportTarget(env);
	const traceId = run.traceId ?? traceIdFor(run.runId);
	const id = identity(run);
	const stageIdentity = (stage) => stage?.sha ? {
		...id, "vcs.ref.head.revision": stage.sha, "atelier.commit.author": stage.contributor || null,
	} : id;
	const ex = new otlp.OtlpExporter({
		endpoint, headers, scopeName: SCOPE_NAME, scopeVersion: run.facts.version || "1",
		histBounds: { "atelier.stage.duration": SECONDS_BOUNDS, "atelier.wait.duration": SECONDS_BOUNDS },
		resource: resource(run.facts, traceIdFor(run.runId)),
	});
	ex.traceId = traceId;
	const rootId = spanId(run.runId, "root");
	// Every metric carries atelier.smoke, so a dashboard's atelier_smoke="" filter drops test runs from each panel.
	const smoke = run.facts.smoke === true ? { "atelier.smoke": true } : {};
	const failed = run.outcome === "failed";
	const lastReason = run.finish?.reason ?? run.lastDecision?.reason ?? "";
	const runLabels = { ...smoke, ...(run.duplicate ? { "atelier.run.duplicate": true } : {}), ...people(run.facts) };
	ex.spans.push({
		traceId, spanId: rootId, ...run.parent, name: "atelier.run", kind: 1,
		startTimeUnixNano: String(run.startNs), endTimeUnixNano: String(run.endNs),
		attributes: otlp.attrs({
			...id,
			"atelier.run.outcome": run.outcome,
			"atelier.stage.reached": run.stageReached,
			"atelier.run.reason": String(lastReason).slice(0, 300) || null,
			"atelier.run.reason_bucket": run.duplicate ? "duplicate" : reasonBucket(lastReason),
			"atelier.run.duplicate": run.duplicate ? true : null,
			"atelier.run.hold_kind": run.holdKind,
			"atelier.run.hold_repeat": run.holdRepeat,
			"atelier.run.blocker": run.lastDecision?.decision === "hold" && run.holdKind ? fingerprint(run.holdKind, run.lastDecision.reason) : null,
			"atelier.run.duration_s": Math.round(run.totalS),
			"atelier.run.wait_s": Math.round(run.waitS),
			"atelier.run.active_s": Math.round(run.totalS - run.waitS),
			"atelier.run.decisions": run.decisions.length,
			"atelier.run.loops": run.loops.length || null,
			"atelier.run.loop_end": run.loopEnd,
			"atelier.run.needs_you": run.needsYou,
			...usageAttrs(run.usage?.root),
			...prefixed(run.attrs),
			...prefixed(run.memory.lessons_used === undefined ? {} : { "memory.lessons_used": run.memory.lessons_used }),
			...Object.fromEntries(Object.entries(run.memory).filter(([k, v]) => k !== "lessons_used" && v !== "").map(([k, v]) => [`memory.${k}`, v])),
			...(failed ? { "error.type": "atelier_failed" } : {}),
		}),
		status: failed ? { code: 2, message: String(lastReason || "atelier run failed").slice(0, 300) } : { code: 0 },
	});
	run.stages.forEach((s, i) => {
		const sid = spanId(run.runId, `stage:${i}:${s.name}`);
		const err = s.decision === "failed";
		const durS = Number(s.endNs - s.startNs) / 1e9;
		ex.spans.push({
			traceId, spanId: sid, parentSpanId: rootId, name: `atelier.stage ${s.name}`, kind: 1,
			startTimeUnixNano: String(s.startNs), endTimeUnixNano: String(s.endNs),
			attributes: otlp.attrs({
				...stageIdentity(s),
				"atelier.stage.name": s.name,
				"atelier.stage.decision": s.decision,
				"atelier.stage.reason": s.reason ? String(s.reason).slice(0, 300) : null,
				"atelier.stage.reason_bucket": s.decision ? reasonBucket(s.reason) : null,
				"atelier.stage.hold_kind": s.holdKind || null,
				"atelier.stage.hold_repeat": s.holdRepeat || null,
				"atelier.stage.recorded_as": s.recordedAs && s.recordedAs !== s.name ? s.recordedAs : null,
				...usageAttrs(run.usage?.stages?.[i]),
				...prefixed(s.attrs),
				...(err ? { "error.type": "stage_failed" } : {}),
			}),
			status: err ? { code: 2, message: String(s.reason || `${s.name} failed`).slice(0, 300) } : { code: 0 },
		});
		ex.histogram("atelier.stage.duration", durS, { "atelier.stage.name": s.name, "atelier.stage.decision": s.decision || "none", ...smoke }, "s");
		run.waits.forEach((w, j) => {
			if (w.startNs < s.startNs || w.startNs >= s.endNs) return;
			ex.spans.push({
				traceId, spanId: spanId(run.runId, `wait:${j}:${w.kind}`), parentSpanId: sid, name: `atelier.wait ${w.kind}`, kind: 1,
				startTimeUnixNano: String(w.startNs), endTimeUnixNano: String(w.endNs),
				attributes: otlp.attrs({ ...stageIdentity(s), "atelier.wait.kind": w.kind, "atelier.stage.name": s.name, ...prefixed(w.attrs) }),
				status: { code: 0 },
			});
		});
	});
	// A loop is an instant: the decision atelier.mjs next took, a child of the stage that failed.
	run.loops.forEach((l, k) => {
		const i = run.stages.findIndex((s) => l.ns >= s.startNs && l.ns <= s.endNs);
		const parent = i >= 0 ? spanId(run.runId, `stage:${i}:${run.stages[i].name}`) : rootId;
		ex.spans.push({
			traceId, spanId: spanId(run.runId, `loop:${k}:${l.edge}`), parentSpanId: parent, name: `atelier.loop ${l.edge}`, kind: 1,
			startTimeUnixNano: String(l.ns), endTimeUnixNano: String(l.ns + 1_000_000n),
			attributes: otlp.attrs({ ...stageIdentity(run.stages[i]), "atelier.loop.edge": l.edge, "atelier.loop.to": l.to, "atelier.loop.iteration": l.iteration, "atelier.loop.max": l.max, "atelier.loop.result": l.result, "atelier.loop.stop": l.stop, "atelier.loop.fingerprint": l.fingerprint }),
			status: { code: 0 },
		});
	});
	// A criterion is an instant at its last check, a child of the stage that ran it (Build's early gate, Ready, review).
	[...run.proof].forEach(([ac, c]) => {
		const i = run.stages.findIndex((s) => c.ns >= s.startNs && c.ns <= s.endNs);
		const parent = i >= 0 ? spanId(run.runId, `stage:${i}:${run.stages[i].name}`) : rootId;
		const failed = c.status === "fail";
		ex.spans.push({
			traceId, spanId: spanId(run.runId, `proof:${ac}`), parentSpanId: parent, name: `atelier.proof ${ac}`, kind: 1,
			startTimeUnixNano: String(c.ns), endTimeUnixNano: String(c.ns + 1_000_000n),
			attributes: otlp.attrs({ ...stageIdentity(run.stages[i]), "atelier.proof.ac": ac, "atelier.proof.method": c.method, "atelier.proof.status": c.status, "atelier.proof.checks": c.checks, "atelier.proof.recovered": c.failed && c.status === "pass" ? true : null, ...(failed ? { "error.type": "criterion_failed" } : {}) }),
			status: failed ? { code: 2, message: `${ac} failed` } : { code: 0 },
		});
	});
	for (const w of run.waits) ex.histogram("atelier.wait.duration", Number(w.endNs - w.startNs) / 1e9, { "atelier.wait.kind": w.kind, ...smoke }, "s");
	if (typeof run.attrs["resume.idle_s"] === "number") ex.histogram("atelier.wait.duration", run.attrs["resume.idle_s"], { "atelier.wait.kind": "human", ...smoke }, "s");
	if (run.finish) addStateGauge(ex, run, run.endNs);
	const outcomes = OUTCOMES.includes(run.outcome) ? OUTCOMES : [...OUTCOMES, run.outcome];
	ex.cumulativeSum(RUN_COUNTER, {
		unit: "{run}", startNs: run.startNs,
		points: counterPoints(run.startNs, run.endNs, outcomes.map((o) => ({ "atelier.run.outcome": o, ...runLabels })), (l) => (l["atelier.run.outcome"] === run.outcome ? 1 : 0)),
	});
	const loopSets = [...new Set(run.loops.map((l) => `${l.edge}|${l.result}|${l.stop ?? ""}`))].map((k) => { const [edge, result, stop] = k.split("|"); return { "atelier.loop.edge": edge, "atelier.loop.result": result, ...(stop ? { "atelier.loop.stop": stop } : {}), ...smoke }; });
	if (loopSets.length) ex.cumulativeSum(LOOP_COUNTER, {
		unit: "{loop}", startNs: run.startNs,
		points: counterPoints(run.startNs, run.endNs, loopSets, (lab) => run.loops.filter((l) => l.edge === lab["atelier.loop.edge"] && l.result === lab["atelier.loop.result"] && (l.stop ?? undefined) === lab["atelier.loop.stop"]).length),
	});
	ex.cumulativeSum(MERGED_COUNTER, {
		unit: "{pr}", startNs: run.startNs,
		points: counterPoints(run.startNs, run.endNs, [{ ...runLabels }], () => (run.outcome === "merged" ? 1 : 0)),
	});
	addUsageCounters(ex, run, smoke);
	return ex;
}

export function summarize(run) {
	const r1 = (n) => Math.round(n * 10) / 10;
	return {
		run_id: run.runId, trace_id: run.traceId ?? traceIdFor(run.runId), workflow_id: run.workflow ?? run.runId, outcome: run.outcome, stage_reached: run.stageReached,
		...(run.holdKind ? { hold_kind: run.holdKind, ...(run.holdRepeat > 1 ? { hold_repeat: run.holdRepeat } : {}) } : {}),
		pr: run.facts.pr_url ?? null, work_ref: workRef(run.facts), total_s: r1(run.totalS), wait_s: r1(run.waitS), active_s: r1(run.totalS - run.waitS),
		stages: run.stages.map((s) => ({
			name: s.name, duration_s: r1(Number(s.endNs - s.startNs) / 1e9), ...(s.decision ? { decision: s.decision, reason_bucket: reasonBucket(s.reason), ...(s.holdKind ? { hold_kind: s.holdKind } : {}) } : {}),
		})),
		waits: run.waits.map((w) => ({ kind: w.kind, duration_s: r1(Number(w.endNs - w.startNs) / 1e9) })),
		...(run.loops.length ? { loops: run.loops.map((l) => ({ edge: l.edge, iteration: l.iteration, max: l.max, result: l.result, ...(l.stop ? { stop: l.stop } : {}) })) } : {}),
		...(run.needsYou ? { needs_you: run.needsYou } : {}),
		memory: run.memory,
		...(run.usage?.root ? { usage: { input: run.usage.root.input, output: run.usage.root.output, cache_read: run.usage.root.cache_read, models: run.usage.root.models.map((m) => m.model), cost_usd: run.usage.root.usd === null ? null : Math.round(run.usage.root.usd * 1e6) / 1e6 } } : {}),
	};
}

export function renderSummary(s) {
	return [
		`atelier ${s.run_id} · ${s.work_ref ?? "unknown"} · ${s.outcome} at ${s.stage_reached} · ${s.total_s}s (${s.active_s}s active, ${s.wait_s}s waiting) · trace ${s.trace_id}`,
		...s.stages.map((x) => `  ${x.name.padEnd(11)} ${String(x.duration_s).padStart(9)}s${x.decision ? `  ${x.decision} (${x.reason_bucket})` : ""}`),
		...s.waits.map((w) => `    wait ${w.kind.padEnd(6)} ${String(w.duration_s).padStart(8)}s`),
	].join("\n");
}

// Close the run and export it; idempotent (a run already exported is not sent twice). Never throws.
export async function finishRun(runDir, opts = {}, env = process.env) {
	try {
		const summaryPath = join(runDir, SUMMARY_FILE);
		const records = readLedger(runDir);
		if (!hasRun(records)) return { exported: false, reason: `no run in ${runDir}` };
		const current = String(records.find((r) => r.t === "run").run_id);
		const prev = existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, "utf8")) : null;
		if (prev?.exported === true && prev.run_id === current) return { ...prev, skipped: "already exported" };
		if (!isFinished(records)) {
			appendRecord(runDir, { t: "finish", ...(opts.outcome ? { outcome: opts.outcome } : {}), ...(opts.reason ? { reason: opts.reason } : {}), ...(opts.ns ? { ns: opts.ns } : {}) });
		}
		const run = buildRun(readLedger(runDir));
		// Usage is read only when there is somewhere to export it; a failed read leaves the run exactly as it was.
		if (exportTarget(env).endpoint) run.usage = await collectUsage(run, { env });
		const continuation = correlate(runDir, run, prev?.run_id === current ? prev.continuation : undefined);
		const summary = summarize(run);
		let result;
		try {
			const otlp = await loadOtlp(env);
			result = await toExporter(run, env, otlp).flush();
		} catch (e) {
			result = { exported: false, reason: `otlp.mjs not loaded: ${String(e.message).slice(0, 160)}` };
		}
		const out = { ...summary, exported: result.exported, ...(result.responses ? { responses: result.responses } : {}), ...(result.reason && exportTarget(env).endpoint ? { reason: result.reason } : {}) };
		if (!result.exported && continuation) out.continuation = continuation;
		writeFileSync(summaryPath, `${JSON.stringify(out, null, 2)}\n`, "utf8");
		const file = continuationPath(runDir, run.facts);
		if (!file) return out;
		if (result.exported && ["held", "awaiting_go"].includes(run.outcome)) {
			writeFileSync(file, JSON.stringify({ workflow: summary.workflow_id, traceId: summary.trace_id, spanId: spanId(run.runId, "root"), end: String(run.endNs) }));
		} else rmSync(file, { force: true });
		return out;
	} catch (e) {
		return { exported: false, reason: `telemetry error: ${String(e?.message || e).slice(0, 200)}` };
	}
}

// What the abandoned run was last seen doing: its open stage, plus the checklist step or decision when the last record names one.
export function lastEvent(records, last) {
	if (last.t === "decision") return `decision ${last.stage} ${last.decision}`;
	const stage = [...records].reverse().find((r) => r.t === "stage")?.name ?? "preflight";
	const step = last.attrs?.["checklist.step"];
	if (step) return `stage ${stage} · checklist ${step}`;
	return last.t === "stage" ? `stage ${stage}` : `stage ${stage} · ${last.t}`;
}

// Did the next run pick up the same work? The strongest key both runs carry decides: the PR, else the ticket, else
// the repo and branch, so a run that opened a PR and a re-run from its ticket are the same work.
export function sameWork(a = {}, b = {}) {
	if (a.pr_url && b.pr_url) return a.pr_url === b.pr_url;
	if (a.ticket_id && b.ticket_id) return a.ticket_id === b.ticket_id;
	return !!a.repo && !!a.branch && a.repo === b.repo && a.branch === b.branch;
}

// Start a run. An unfinished run already in the ledger was abandoned (its session ended without a record that
// ends a run): it is finished as `abandoned` and exported first, so a run that stalled still shows where.
export async function beginRun(runDir, facts = {}, opts = {}, env = process.env) {
	const records = readLedger(runDir);
	if (hasRun(records)) {
		const prev = String(records.find((r) => r.t === "run").run_id);
		if (!isFinished(records)) {
			const last = records.reduce((a, r) => (BigInt(r.ns) >= BigInt(a.ns) ? r : a), records[0]);
			const lastNs = BigInt(last.ns);
			const nextNs = opts.ns ? BigInt(opts.ns) : nowNs();
			appendRecord(runDir, {
				t: "attr", target: "run", ns: lastNs,
				attrs: {
					"abandon.last_event": lastEvent(records, last),
					"abandon.idle_s": Math.max(0, Math.round(Number(nextNs - lastNs) / 1e9)),
					"abandon.same_work": sameWork(buildRun(records, lastNs)?.facts, facts),
				},
			});
			await finishRun(runDir, { outcome: "abandoned", reason: "superseded: a later run began", ns: lastNs }, env);
		}
		renameSync(join(runDir, LEDGER_FILE), join(runDir, `telemetry.${prev}.jsonl`));
		if (existsSync(join(runDir, SUMMARY_FILE))) renameSync(join(runDir, SUMMARY_FILE), join(runDir, `telemetry-summary.${prev}.json`));
	}
	const runId = randomBytes(8).toString("hex");
	const clean = Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined && v !== null && v !== ""));
	appendRecord(runDir, { t: "run", run_id: runId, facts: clean, ...(opts.ns ? { ns: opts.ns } : {}) });
	return runId;
}

// ───────────────────────────── hooks the other scripts call ─────────────────────────────
// Each is a no-op without a started run, and none throws: telemetry never fails the command it rides on.

function guarded(fn) {
	return async (...args) => {
		try {
			if (String(process.env.ATELIER_TELEMETRY || "").toLowerCase() === "off") return null;
			return await fn(...args);
		} catch (e) {
			warn(`not recorded — ${String(e?.message || e).slice(0, 200)}`);
			return null;
		}
	};
}

const activeRunDir = (opts = {}) => {
	const dir = resolveRunDir({ dir: opts.runDir });
	const recs = readLedger(dir);
	return hasRun(recs) && !isFinished(recs) ? dir : null;
};

/**
 * Live board: export the open run's current state as one gauge point, right now. A finished run exports it with its trace.
 * A no-op without an endpoint, without an open run, or when the run already ended; never throws.
 */
export async function emitState(dir, env = process.env) {
	try {
		const { endpoint, headers } = exportTarget(env);
		if (!endpoint || !dir) return null;
		const records = readLedger(dir);
		if (!hasRun(records) || isFinished(records)) return null;
		const run = buildRun(records);
		const lastNs = records.reduce((a, r) => (BigInt(r.ns) > a ? BigInt(r.ns) : a), 0n);
		const otlp = await loadOtlp(env);
		const ex = new otlp.OtlpExporter({ endpoint, headers, scopeName: SCOPE_NAME, scopeVersion: run.facts.version || "1", resource: resource(run.facts, traceIdFor(run.runId)) });
		addStateGauge(ex, run, lastNs);
		return await ex.flush();
	} catch (e) {
		warn(`state not exported — ${String(e?.message || e).slice(0, 200)}`);
		return null;
	}
}

/** preflight.mjs: begin the run, book preflight itself, open the next stage (`build` for a request, `setup` before --next on a PR). */
export const markPreflight = guarded(async ({ startNs, status, gaps = [], accepted = [], pr = null, model = null, ticket = null, task = null, lookupPr = false, cwd = process.cwd(), runDir } = {}) => {
	const dir = resolveRunDir({ dir: runDir });
	const host = hostFacts(process.env, cwd);
	// No --pr: the branch may already have one (a re-run after a hold); a scratch repo has no origin to ask.
	const found = !pr && lookupPr && host.repo ? openPrUrl(cwd) : null;
	// A PR URL names its repo: a real PR is never a scratch run because this cwd has no `origin`.
	const prf = prFacts(pr || found, host.repo);
	const repo = host.repo ?? prf.repo ?? null;
	const facts = {
		...host, ...(repo ? { repo } : {}), ...smokeFacts(process.env, repo), ...(model ? { model } : {}), ...workFacts({ ticket, task, repo }),
		...prf, ...(pr ? { resumed: true } : {}),
	};
	await beginRun(dir, facts, { ns: startNs });
	appendRecord(dir, { t: "stage", name: "preflight", ns: startNs });
	const g = [...gaps].sort();
	// `gaps` are the new ones only; the gaps the repo's preflight.yml accepted ride separately.
	const acc = [...accepted].sort();
	const bag = { "preflight.status": status, "preflight.gaps": g.join(",") || null, "preflight.gap_count": g.length, "preflight.accepted": acc.join(",") || null, "preflight.accepted_count": acc.length };
	appendRecord(dir, { t: "attr", target: "stage", attrs: bag });
	appendRecord(dir, { t: "attr", target: "run", attrs: { ...bag, ...(pr ? { "run.resumed": true } : {}) } });
	appendRecord(dir, { t: "stage", name: pr ? "setup" : "build", implicit: true });
	await emitState(dir);
	return dir;
});

function recordAuthors(dir, author, head, contributor) {
	if (!author && !head) return;
	const facts = buildRun(readLedger(dir)).facts;
	const operator = facts.operator || operatorLogin(process.env, process.cwd());
	// Clear the previous contributor even when lookup of the new head failed.
	appendRecord(dir, { t: "facts", facts: {
		...(operator ? { operator } : {}),
		...(author ? { author } : {}),
		...(head ? { head_sha: head, contributor: contributor || (head === facts.head_sha ? facts.contributor : null) } : {}),
	} });
}

/** state.mjs --next: the resumed run opens the stage it will run; the time since the last recorded decision was a human's. */
export const markNext = guarded(async ({ stage, state, pr = null, author, head, contributor, runDir } = {}) => {
	const dir = activeRunDir({ runDir });
	if (!dir) return null;
	const last = state?.stages?.[state.stage];
	const attrs = { "run.resumed": true };
	if (last?.at && RUN_ENDING.has(last.decision)) {
		const idle = Math.max(0, Math.round((Date.now() - Date.parse(last.at)) / 1000));
		if (Number.isFinite(idle)) Object.assign(attrs, { "resume.idle_s": idle, "resume.after": last.decision, "resume.after_bucket": reasonBucket(last.reason) });
	}
	if (pr || state?.pr) appendRecord(dir, { t: "facts", pr: pr || state.pr });
	recordAuthors(dir, author, head, contributor);
	appendRecord(dir, { t: "attr", target: "run", attrs });
	if (stage && stage !== "stop" && STAGES.includes(stage)) appendRecord(dir, { t: "stage", name: stage });
	await emitState(dir);
	return dir;
});

/** atelier.mjs next: the adapters the run resolved, and, on a failure line, the loop decision. */
export const markLoop = guarded(async ({ adapters = {}, loop = null, runDir } = {}) => {
	const dir = activeRunDir({ runDir });
	if (!dir) return null;
	const attrs = { "adapter.build": adapters.build ?? null, "adapter.verify": adapters.verify ?? null };
	appendRecord(dir, { t: "attr", target: "run", attrs: Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== null)) });
	if (loop?.edge) appendRecord(dir, { t: "loop", edge: loop.edge, to: loop.to, iteration: loop.iteration, max: loop.max, result: loop.go ? "loop" : "stop", stop: loop.stop ?? null, fingerprint: loop.fingerprint ?? null });
	await emitState(dir);
	return dir;
});

/** state.mjs --companions: Build's aw time ends; the after-Build checklist begins. */
export const markCompanions = guarded(async ({ decision, tier, skipped = [], accepted = [], pr = null, author, head, contributor, runDir } = {}) => {
	const dir = activeRunDir({ runDir });
	if (!dir) return null;
	if (pr) appendRecord(dir, { t: "facts", pr });
	recordAuthors(dir, author, head, contributor);
	appendRecord(dir, { t: "stage", name: "companions" });
	const bag = { "companions.decision": decision, "companions.skipped": [...skipped].sort().join(",") || null, "companions.accepted": [...accepted].sort().join(",") || null, tier: tier || null };
	appendRecord(dir, { t: "attr", target: "stage", attrs: bag });
	appendRecord(dir, { t: "attr", target: "run", attrs: bag });
	await emitState(dir);
	return dir;
});

/** state.mjs --checkpoint: the after-Build checklist step that just finished, on the open stage and the run. */
export const markCheckpoint = guarded(async ({ step, pr = null, runDir } = {}) => {
	const dir = activeRunDir({ runDir });
	if (!dir || !step) return null;
	if (pr) appendRecord(dir, { t: "facts", pr });
	appendRecord(dir, { t: "attr", target: "stage", attrs: { "checklist.step": step } });
	appendRecord(dir, { t: "attr", target: "run", attrs: { "checklist.step": step } });
	return dir;
});

export const markProofReadiness = guarded(async ({ state, required, missing, runDir }) => {
	const dir = activeRunDir({ runDir });
	if (dir) appendRecord(dir, { t: "attr", target: "run", attrs: { "proof.readiness": state, "proof.required_probes": required, "proof.unmet_probes": missing } });
});

/** prove.mjs --check: each criterion's method and status (pass, fail, human, missing) on this check. */
/** `profiles`: the task profiles the sealed region covers, and the repo-defined ones among them. */
export const markProof = guarded(async ({ criteria = [], profiles = null, pr = null, runDir } = {}) => {
	const dir = activeRunDir({ runDir });
	if (!dir || !criteria.length) return null;
	if (pr) appendRecord(dir, { t: "facts", pr });
	appendRecord(dir, { t: "proof", criteria: criteria.map(({ id, method, status }) => ({ id, method, status })), ...(profiles ? { profiles } : {}) });
	return dir;
});

// Wakes arrive after the held run was exported. Don't reopen it or count a new run.
export const markWake = guarded(async ({ pr, head, action, event, entry }, env = process.env) => {
	const { endpoint, headers } = exportTarget(env);
	if (!endpoint) return;
	const otlp = await loadOtlp(env);
	const traceId = randomBytes(16).toString("hex");
	const facts = prFacts(pr);
	const ex = new otlp.OtlpExporter({ endpoint, headers, scopeName: SCOPE_NAME, resource: resource({}, traceId) });
	const ns = nowNs();
	ex.spans.push({ traceId, spanId: randomBytes(8).toString("hex"), name: "atelier.wake", kind: 1,
		startTimeUnixNano: String(ns), endTimeUnixNano: String(ns + 1n), attributes: otlp.attrs({
			"atelier.pr.url": facts.pr_url, "vcs.ref.head.revision": head,
			"atelier.wake.action": action, "atelier.wake.event": ["ci", "review", "queue", "proof"].includes(event) ? event : null,
			"atelier.wake.blocker": entry?.kind && entry.decision === "hold" ? fingerprint(entry.kind, entry.reason) : null,
			"atelier.smoke": smokeFacts(env, facts.repo).smoke || null,
		}) });
	await ex.flush();
});

// Friction evidence is diagnostic only. Failure here cannot change a gate or stop.
export const markFriction = guarded(async ({ pr, runDir, ...observation }, env = process.env) => {
	const dir = activeRunDir({ runDir });
	if (!dir || !pr) return;
	const run = buildRun(readLedger(dir));
	const url = prFacts(pr, run.facts.repo).pr_url;
	if (!url) return;
	if (!run.facts.pr_url) {
		appendRecord(dir, { t: "facts", pr: url });
		Object.assign(run.facts, prFacts(url));
	}
	const { action, open, closed, event, outcome } = observe(dir, url, { ...observation, run: run.runId });
	if (!action && !open) return;
	const episode = open || closed;
	const attrs = { "friction.action": action, "friction.cause": episode?.cause, "friction.impediment": episode?.impediment, "friction.outcome": outcome, "friction.mismatch": event.code };
	if (action) appendRecord(dir, { t: "friction", attrs });
	const { endpoint, headers } = exportTarget(env);
	if (!endpoint) return;
	const otlp = await loadOtlp(env);
	correlate(dir, run);
	const traceId = run.traceId ?? traceIdFor(run.runId);
	const ex = new otlp.OtlpExporter({ endpoint, headers, scopeName: SCOPE_NAME, resource: resource({}, action === "mismatch" ? traceIdFor(run.runId) : episode.id) });
	const labels = { "atelier.work.ref": url, "atelier.friction.episode": episode?.id, "atelier.friction.cause": episode?.cause, ...(run.facts.smoke ? { "atelier.smoke": true } : {}) };
	const ns = BigInt(event.time) * 1000000n;
	if (action) ex.spans.push({ traceId, spanId: spanId(run.runId, event.id), parentSpanId: spanId(run.runId, "root"), name: "atelier.build.friction", kind: 1,
		startTimeUnixNano: String(ns), endTimeUnixNano: String(ns + 1n), attributes: otlp.attrs({ ...identity(run), ...labels, ...prefixed(attrs), "atelier.pr.url": url }) });
	if (action === "mismatch") {
		const count = readLedger(dir).filter((r) => r.t === "friction" && r.attrs["friction.mismatch"] === event.code).length;
		ex.gauge("atelier.friction.mismatch", count, { "atelier.friction.mismatch": event.code, "atelier.run.id": run.runId, "atelier.smoke": run.facts.smoke || null });
	}
	else {
		ex.gauge("atelier.friction.started_at", episode.start / 1000, labels, "s");
		if (action === "recovered") ex.gauge("atelier.friction.recovery", Math.max(0, event.time - episode.start) / 1000, { ...labels, "atelier.friction.outcome": outcome }, "s");
		if (action === "handoff") ex.gauge("atelier.friction.handoff", 1, { ...labels, "atelier.friction.impediment": episode.impediment });
	}
	await ex.flush();
});

/** merge-gate.mjs: what the gate saw, on the open stage and the run. */
export const markGate = guarded(async ({ result, contractOnly, early = false, pr = null, runDir } = {}) => {
	const dir = activeRunDir({ runDir });
	if (!dir || !result) return null;
	if (pr) appendRecord(dir, { t: "facts", pr });
	if (early && result.decision === "pass") await markFriction({ pr, runDir: dir, kind: "passed" });
	if (early && result.decision === "refuse") await markFriction({ pr, runDir: dir, kind: "blocked", cause: result.blocker_code || result.refused_by });
	const bag = {
		"gate.decision": result.decision, "gate.refused_by": result.refused_by || null, "gate.contract_only": !!contractOnly, "gate.early": early ? true : null,
		"gate.no_ci": result.ci?.no_ci === true ? true : null,
		user_visible: typeof result.user_visible === "boolean" ? result.user_visible : null,
		has_flag_contract: typeof result.has_flag_contract === "boolean" ? result.has_flag_contract : null,
		// Two warnings exist; the attribute name says which, so a no-flag pass in an unhosted repo is not read as a no-provider flag pass.
		"gate.no_provider_warning": /no provider/.test(result.warning || "") ? true : null,
		"gate.no_deploy_verify_warning": /no deploy verify/.test(result.warning || "") ? true : null,
		// The class the no-flag marker let through, and how many hard triggers hit (a count: the trigger text names files).
		"gate.no_flag_class": typeof result.no_flag_class === "string" ? result.no_flag_class : null,
		// The kind of change that let the PR merge without sealed proof (merge-gate.mjs proofExemptKind), e.g. "docs".
		"gate.proof_exempt": typeof result.proof_exempt === "string" ? result.proof_exempt : null,
		"gate.flag_triggers": Array.isArray(result.flag_triggers) && result.flag_triggers.length ? result.flag_triggers.length : null,
		// Which flag_policy rules fired, e.g. "route" — deduped, in first-hit order — so a hold
		// reads as which check stopped it, not just how many triggers it tripped.
		"gate.trigger_kinds": typeof result.trigger_kinds === "string" ? result.trigger_kinds : null,
		// Advisory counts for the production UI and its stories.
		"gate.ui_lines": typeof result.ui_lines === "number" ? result.ui_lines : null,
		"gate.new_ui_files": result.new_ui_files ?? null,
		"gate.story_lines": typeof result.story_lines === "number" ? result.story_lines : null,
		// Whether a recorded human-verified signal (rules/flag-policy.md § Human-verified) was still live at this head.
		"gate.human_verified": result.human_verified ? (result.human_verified.valid ? "valid" : "stale") : null,
	};
	appendRecord(dir, { t: "attr", target: "stage", attrs: bag });
	appendRecord(dir, { t: "attr", target: "run", attrs: bag });
	await emitState(dir);
	return dir;
});

/** state.mjs --record: close the open stage with the decision; a decision that ends the run finishes and exports it. */
export const markDecision = guarded(async ({ stage, decision, reason = "", head = null, pr = null, author, contributor, memory = null, kind = null, repeat = null, cwd = process.cwd(), runDir } = {}, env = process.env) => {
	let dir = activeRunDir({ runDir });
	if (!dir) {
		// A record with no run (preflight skipped, or ATELIER_RUN_DIR unset in this shell) starts one here.
		dir = resolveRunDir({ dir: runDir });
		const host = hostFacts(process.env, cwd);
		// The PR URL names its repo: a real PR recorded from a cwd with no `origin` is not a scratch run.
		const prf = prFacts(pr, host.repo);
		const repo = host.repo ?? prf.repo ?? null;
		await beginRun(dir, { ...host, ...(repo ? { repo } : {}), ...smokeFacts(env, repo), ...prf }, {}, env);
	}
	recordAuthors(dir, author, head, contributor);
	if (stage === "build" && decision === "hold") {
		await markFriction({ pr, runDir: dir, kind: "handoff", cause: kind || "build_hold", impediment: kind || "build_hold" }, env);
	} else if (stage === "build" && decision === "proceed") await markFriction({ pr, runDir: dir, kind: "passed" }, env);
	if (memory && Object.keys(memory).length) appendRecord(dir, { t: "memory", memory });
	appendRecord(dir, { t: "decision", stage, decision, reason, sha: head, pr, ...(kind ? { kind } : {}), ...(repeat > 1 ? { repeat } : {}) });
	if (RUN_ENDING.has(decision) || (stage === "merge" && decision === "proceed")) return finishRun(dir, {}, env);
	await emitState(dir, env);
	return null;
});

/** state.mjs --next printed `escalated`: no stage runs, so the run ends here as held, naming the hold it would have repeated. */
export const markEscalated = guarded(async ({ stage, kind, repeat = null, runDir } = {}, env = process.env) => {
	const dir = activeRunDir({ runDir });
	if (!dir) return null;
	// The held stage is where the run stopped, though it did not run again: without it the run would read as ending at preflight.
	if (STAGES.includes(stage)) appendRecord(dir, { t: "stage", name: stage });
	appendRecord(dir, { t: "attr", target: "run", attrs: { "run.hold_kind": kind, "run.hold_repeat": repeat, "hold.escalated": true } });
	return finishRun(dir, { outcome: "held", reason: `escalated: the same ${kind} hold at ${stage} was recorded ${repeat ?? "several"} times on this head` }, env);
});

// ───────────────────────────── CLI ─────────────────────────────

async function runWait(kind, cmd, runDir) {
	const dir = (() => {
		try {
			return activeRunDir({ runDir });
		} catch {
			return null;
		}
	})();
	const k = WAIT_KINDS.includes(kind) ? kind : "other";
	try {
		if (dir) {
			appendRecord(dir, { t: "wait", phase: "start", kind: k });
			await emitState(dir);
		}
	} catch {}
	const res = cmd.length ? spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" }) : { status: 0 };
	const code = res.status ?? (res.error ? 127 : 1);
	try {
		if (dir) {
			appendRecord(dir, { t: "wait", phase: "end", kind: k, attrs: { "wait.exit_code": code } });
			await emitState(dir);
		}
	} catch {}
	if (res.error) process.stderr.write(`atelier-telemetry: ${cmd[0]}: ${res.error.message}\n`);
	return code;
}

async function smoke(env = process.env) {
	const dir = mkdtempSync(join(tmpdir(), "atelier-smoke-"));
	const s = BigInt(Date.now() - 600_000) * 1_000_000n;
	const at = (sec) => s + BigInt(sec) * 1_000_000_000n;
	const pr = "https://github.com/mthines/agent-skills/pull/0";
	await beginRun(dir, {
		...hostFacts(env), harness: "local-smoke", smoke: true, smoke_reason: "smoke-command", model: env.ATELIER_MODEL || "smoke",
		...workFacts({ ticket: "SMOKE-1", task: "atelier telemetry smoke run" }),
	}, { ns: s }, env);
	appendRecord(dir, { t: "stage", name: "preflight", ns: s });
	appendRecord(dir, { t: "attr", target: "run", attrs: { "preflight.status": "limited", "preflight.gaps": "flag-provider", "preflight.gap_count": 1 }, ns: at(2) });
	appendRecord(dir, { t: "stage", name: "build", ns: at(3) });
	appendRecord(dir, { t: "stage", name: "companions", ns: at(300) });
	appendRecord(dir, { t: "attr", target: "run", attrs: { tier: "Lite", "companions.decision": "proceed" }, ns: at(301) });
	appendRecord(dir, { t: "memory", memory: { lessons_used: 2 }, ns: at(320) });
	appendRecord(dir, { t: "decision", stage: "build", decision: "proceed", reason: "", sha: "0000000", pr, ns: at(320) });
	appendRecord(dir, { t: "wait", phase: "start", kind: "ci", ns: at(330) });
	appendRecord(dir, { t: "wait", phase: "end", kind: "ci", ns: at(480) });
	appendRecord(dir, { t: "decision", stage: "ready", decision: "proceed", reason: "", sha: "0000000", pr, ns: at(500) });
	appendRecord(dir, { t: "attr", target: "stage", attrs: { "gate.decision": "pass", user_visible: false, has_flag_contract: false }, ns: at(510) });
	appendRecord(dir, { t: "decision", stage: "merge", decision: "proceed", reason: "merged 0000000", sha: "0000000", pr, ns: at(540) });
	const out = await finishRun(dir, {}, env);
	rmSync(dir, { recursive: true, force: true });
	return { run: out };
}

export function reportTelemetry(options, print = console.error) {
	print(`Harness: ${detectHarness() ?? "unknown"}`);
	print(`Export configuration: ${exportTarget().source}`);
	let dir;
	try {
		dir = resolveRunDir(options);
		checkRunDir(dir);
		print(`Ledger (writable): ${join(dir, LEDGER_FILE)}`);
		return dir;
	} catch (error) {
		print(`Ledger (unavailable): ${dir ?? error.path ?? "unresolved"} (${error.code ?? error.message})`);
		return null;
	}
}

async function main(argv) {
	const dash = argv.indexOf("--");
	const cmd = dash >= 0 ? argv.slice(dash + 1) : [];
	const a = parseArgs(dash >= 0 ? argv.slice(0, dash) : argv);
	if (a["self-test"]) process.exit(await selfTest());
	const verb = a._[0];
	const runDir = typeof a["run-dir"] === "string" ? a["run-dir"] : undefined;
	if (verb === "wait") process.exit(await runWait(a._[1], cmd, runDir));
	try {
		if (verb === "diagnose") {
			if (!reportTelemetry({ dir: runDir }, console.log)) process.exitCode = 1;
		} else if (verb === "finish") {
			const dir = activeRunDir({ runDir });
			if (!dir) return warn("finish: no open run — a recorded hold, refuse, failed, or ask decision already closed and exported it; finish is only for a run that recorded no stage");
			let out;
			if (typeof a.stage === "string" && typeof a.decision === "string") {
				appendRecord(dir, { t: "decision", stage: a.stage, decision: a.decision, reason: typeof a.reason === "string" ? a.reason : "", pr: typeof a.pr === "string" ? a.pr : null });
				out = await finishRun(dir);
			} else out = await finishRun(dir, { outcome: OUTCOMES.includes(a.outcome) ? a.outcome : "stopped", reason: typeof a.reason === "string" ? a.reason : "" });
			if (out?.stages) process.stderr.write(`${renderSummary(out)}\n`);
			process.stderr.write(`atelier-telemetry: ${out?.skipped ? "already exported" : out?.exported ? "exported" : `not exported (${out?.reason || "no endpoint"})`}\n`);
		} else if (verb === "summary") {
			const dir = resolveRunDir({ dir: runDir });
			const run = buildRun(readLedger(dir));
			if (run?.finish && existsSync(join(dir, SUMMARY_FILE))) console.log(renderSummary(JSON.parse(readFileSync(join(dir, SUMMARY_FILE), "utf8"))));
			else if (run) {
				correlate(dir, run);
				console.log(renderSummary(summarize(run)));
			} else console.log("no run");
		} else if (verb === "smoke") {
			const t = exportTarget();
			if (!t.endpoint) return warn("smoke: no export endpoint set (ATELIER_OTLP_ENDPOINT or PR_REVIEWER_OTLP_ENDPOINT)");
			const r = await smoke();
			// Dash0 routes by `Dash0-Dataset`; any other key is ignored and the data lands in the token's default dataset.
			// HTTP header names are case-insensitive, so `dash0-dataset=…` routes the same way.
			const dataset = Object.entries(t.headers).find(([k]) => k.toLowerCase() === "dash0-dataset")?.[1] ?? null;
			if (!dataset) warn(`smoke: no Dash0-Dataset header (keys: ${Object.keys(t.headers).join(",") || "none"}) — the token's org's default dataset receives the data`);
			console.log(JSON.stringify({ exported: r.run.exported, trace_id: r.run.trace_id, run_id: r.run.run_id, via: t.source, endpoint: t.endpoint, dataset, responses: r.run.responses ?? [] }));
			if (!r.run.exported) process.exit(1);
		} else warn("pass one of diagnose, wait, finish, summary, smoke, --self-test");
	} catch (e) {
		warn(String(e?.message || e).slice(0, 200));
	}
}

// ───────────────────────────── self-test ─────────────────────────────

async function selfTest() {
	process.env.AW_ENV_FILE = "off"; // a developer's real .agents/aw/.env must not change a self-test
	const { t, done } = makeTester("telemetry");
	const noMarker = () => false;
	t("Codex and Amp identify themselves per invocation", detectHarness({ CODEX_THREAD_ID: "c" }, noMarker) === "codex"
		&& detectHarness({ AGENT: "amp", CODEX_THREAD_ID: "inherited" }, noMarker) === "amp"
		&& detectHarness({ AMP_CURRENT_THREAD_ID: "a" }, noMarker) === "amp"
		&& detectHarness({ AMP_THREAD_ID: "a" }, noMarker) === "amp" && detectHarness({}, noMarker) === null);
	t("explicit and established harness labels keep precedence", detectHarness({ ATELIER_HARNESS: "custom", CODEX_THREAD_ID: "c" }, noMarker) === "custom"
		&& detectHarness({ CLAUDECODE: "1", AMP_THREAD_ID: "a" }, noMarker) === "claude-code"
		&& detectHarness({ AMP_THREAD_ID: "a" }, () => true) === "agent0");
	const repo = mkdtempSync(join(tmpdir(), "atelier-ledger-test-"));
	let fallback;
	try {
		execFileSync("git", ["init", "-q", repo]);
		const preferred = resolveRunDir({ cwd: repo, env: {} });
		t("a writable clone keeps its Git ledger", preferred.endsWith(join(".git", "atelier-telemetry")));
		if (process.getuid?.() > 0) {
			fallback = resolveRunDir({ cwd: repo, env: { CODEX_THREAD_ID: "c" } });
			t("an elevated Codex preflight starts in its sandbox-safe ledger", fallback !== preferred);
			appendRecord(fallback, { t: "probe" });
			chmodSync(preferred, 0o500);
			t("a sandboxed Codex stage reads the elevated preflight ledger", readLedger(resolveRunDir({ cwd: repo, env: { CODEX_THREAD_ID: "c" } }))[0]?.t === "probe");
			rmSync(fallback, { recursive: true });
			const nested = join(repo, "nested");
			mkdirSync(nested);
			fallback = resolveRunDir({ cwd: nested, env: {} });
			t("a protected ledger falls back by clone, independent of cwd", fallback !== preferred && fallback === resolveRunDir({ cwd: repo, env: {} }));
			chmodSync(preferred, 0o700);
			t("an elevated stage reuses the sandbox ledger", resolveRunDir({ cwd: repo, env: {} }) === fallback);
			appendRecord(fallback, { t: "probe" });
			t("the selected fallback records events", readLedger(fallback)[0]?.t === "probe");
		}
	} finally {
		const gitLedger = join(repo, ".git", "atelier-telemetry");
		if (existsSync(gitLedger)) chmodSync(gitLedger, 0o700);
		rmSync(repo, { recursive: true, force: true });
		if (fallback && dirname(fallback) === dirname(repo)) rmSync(fallback, { recursive: true, force: true });
	}
	const S = 1_000_000_000_000_000_000n;
	const at = (sec) => S + BigInt(sec) * 1_000_000_000n;
	const rec = (r, sec) => ({ ...r, ns: String(at(sec)) });
	const pr = "https://github.com/acme/web/pull/41";
	const ledger = [
		rec({ t: "run", run_id: "r1", facts: { repo: "acme/web", model: "claude-opus-5-5", harness: "claude-code" } }, 0),
		rec({ t: "stage", name: "preflight" }, 0),
		rec({ t: "attr", target: "stage", attrs: { "preflight.status": "limited", "preflight.gaps": "flag-provider" } }, 1),
		rec({ t: "stage", name: "build" }, 2),
		rec({ t: "stage", name: "companions" }, 1000),
		rec({ t: "attr", target: "stage", attrs: { "companions.skipped": "review-loop" } }, 1001),
		rec({ t: "memory", memory: { lessons_used: 2, arm: "file", loaded: 1, applied: "ci::docs-lint:MD040", applied_count: 1 } }, 1100),
		rec({ t: "decision", stage: "build", decision: "proceed", reason: "", sha: "abc1234", pr }, 1100),
		rec({ t: "wait", phase: "start", kind: "ci" }, 1200),
		rec({ t: "wait", phase: "end", kind: "ci", attrs: { "wait.exit_code": 0 } }, 1500),
		rec({ t: "decision", stage: "ready", decision: "hold", reason: "CI not run: draft — every required check skipped (4)", sha: "abc1234", pr }, 1600),
		rec({ t: "finish" }, 1600),
	];
	const run = buildRun(ledger);
	t("stages are contiguous: preflight, build, companions, ready", run.stages.map((s) => s.name).join() === "preflight,build,companions,ready", run.stages.map((s) => s.name).join());
	t("Build's decision lands on build and on companions", run.stages[1].decision === "proceed" && run.stages[2].decision === "proceed" && run.stages[2].recordedAs === "build");
	{
		const held = buildRun([
			rec({ t: "run", run_id: "r-hold", facts: { repo: "acme/web" } }, 0),
			rec({ t: "stage", name: "build" }, 2),
			rec({ t: "stage", name: "companions" }, 1000),
			rec({ t: "decision", stage: "build", decision: "hold", reason: "skipped: review-loop", kind: "needs-decision", repeat: 2, sha: "abc1234", pr }, 1100),
		]);
		const [b, c] = held.stages;
		t("a Build hold recorded during companions carries its kind and repeat on both spans", b.name === "build" && b.holdKind === "needs-decision" && b.holdRepeat === 2 && c.name === "companions" && c.holdKind === "needs-decision" && c.holdRepeat === 2, held.stages.map((x) => `${x.name}:${x.holdKind}:${x.holdRepeat}`).join());
	}
	t("a hold ends the run as held at ready", run.outcome === "held" && run.stageReached === "ready");
	t("the wait is booked to ready, and active + wait = total", run.waitS === 300 && run.totalS === 1600);
	t("PR facts come from the decision's URL", run.facts.pr_number === 41 && run.facts.pr_url === pr && run.facts.head_sha === "abc1234");
	t("reason buckets are bounded", ["CI not run: draft — x", "skipped: review-loop", "MERGE_GATE: refuse — user-visible diff without a deployment-verify:v1 contract", "MERGE_GATE: refuse — CI not green", "merged abc", "", "lunch"]
		.map(reasonBucket).join() === "ci_not_run_draft,companions_skipped,gate_contract,gate_ci,merged,none,other");
	t("a proof report that ran, but is not yet complete, buckets apart from one that never ran", reasonBucket("proof: criteria still ⬜ after the run: AC-2 (set them with --marks)") === "proof_incomplete" && reasonBucket("proof: criteria failed their proof: AC-3") === "proof_incomplete" && reasonBucket("proof: no intent region") === "proof_missing" && reasonBucket("proof: no aggregate region: post the report (report.md)") === "proof_missing");
	t("proof_missing also covers verify-comment.mjs's local and browser-mode wording for the same 'nothing ran yet' case", reasonBucket("proof: no intent.md in the run directory: write it first (intent.md)") === "proof_missing" && reasonBucket("proof: no report.md in the run directory: render it (report.md)") === "proof_missing" && reasonBucket("proof: no browser report: run aw-verify run preview <pr-url>") === "proof_missing");
	t("AutoMerge's own neutral and protected-path declines bucket apart from an ordinary pending review", reasonBucket("merge: hold — Darkplane auto-approval finished neutral: a person has to review") === "automerge_neutral" && reasonBucket("merge: hold — Darkplane AutoMerge declined: touches notifications.yml, a protected path — a person has to review") === "automerge_protected" && reasonBucket("Darkplane auto-approval finished failure, so it did not approve: a person has to review") === "approval_wait");
	t("a person's standing instruction to hold a passing gate buckets apart from a mechanical approval wait", reasonBucket("merge hold: gate pass; Darkplane AutoMerge approved (score 82/100); withheld per the user's standing instruction not to merge unless asked") === "human_hold" && reasonBucket("changes were requested: a person has to review") === "approval_wait" && reasonBucket("the PR changes paths marked manual-merge (ops/**), which atelier never merges: a person has to review and merge") === "approval_wait");
	t("a proof refusal buckets as proof, at Merge and at Ready", reasonBucket("MERGE_GATE: refuse — no proof the criteria hold: criteria still ⬜ after the run: AC-2 (set them with --marks)") === "gate_proof" && reasonBucket("proof: no intent region") === "proof_missing");
	t("every bucket is in the enum", ["x", "CHECKS 3/5 FAIL: AC-1", "no AW RUN COMPLETE block", "prepare blocked"].every((r) => REASON_BUCKETS.includes(reasonBucket(r))));
	t("--memory keeps only known keys and shapes", JSON.stringify(parseMemory("lorekit=ok,lessons_used=3,bus_failed=x,secret=1")) === '{"lessons_used":3}');
	t("--memory takes the fast-lane keys: the arm enum, ints, and |-separated key lists", JSON.stringify(parseMemory("arm=file,loaded=1,ids=ci::docs-lint:MD040|reviewer::a:b@x/**,applied=,applied_count=0,arm=bogus")) === '{"arm":"file","loaded":1,"ids":"ci::docs-lint:MD040,reviewer::a:b@x/**","applied":"","applied_count":0}');
	t("outcomes: merge proceed → merged, refuse → refused, none → stopped", outcomeOf({ stage: "merge", decision: "proceed" }) === "merged" && outcomeOf({ stage: "merge", decision: "refuse" }) === "refused" && outcomeOf(null) === "stopped");
	const skippedBuild = buildRun([rec({ t: "run", run_id: "r4", facts: {} }, 0), rec({ t: "stage", name: "setup" }, 1), rec({ t: "decision", stage: "build", decision: "skipped", reason: "existing PR" }, 2),
		rec({ t: "stage", name: "ready" }, 3), rec({ t: "decision", stage: "ready", decision: "hold", reason: "CI: pending" }, 9), rec({ t: "finish" }, 9)]);
	t("a stage named again while open stays one span", skippedBuild.stages.map((s) => `${s.name}:${s.decision}`).join() === "setup:skipped,ready:hold", skippedBuild.stages.map((s) => `${s.name}:${s.decision}`).join());
	const stopped = buildRun([rec({ t: "run", run_id: "r5", facts: {} }, 0), rec({ t: "stage", name: "preflight" }, 0), rec({ t: "stage", name: "build", implicit: true }, 1),
		rec({ t: "finish", outcome: "stopped", reason: "telemetry gap" }, 5)]);
	t("a preflight stop reaches preflight, with no empty build span", stopped.stageReached === "preflight" && stopped.stages.map((s) => s.name).join() === "preflight" && stopped.outcome === "stopped");
	const resumed = buildRun([rec({ t: "run", run_id: "r2", facts: {} }, 0), rec({ t: "decision", stage: "merge", decision: "proceed", reason: "merged ff", pr }, 50), rec({ t: "finish" }, 50)]);
	t("a decision with no open stage spans from the last boundary", resumed.stages.length === 1 && resumed.stages[0].name === "merge" && resumed.outcome === "merged");
	const late = buildRun([rec({ t: "run", run_id: "r6", facts: { repo: "acme/web", branch: "feat/x", ticket_id: "AI-3112" } }, 0), rec({ t: "stage", name: "build" }, 1),
		rec({ t: "facts", pr: "41" }, 5), rec({ t: "decision", stage: "build", decision: "hold", reason: "skipped: review-loop" }, 6), rec({ t: "finish" }, 6)]);
	t("a PR known only after build (a bare --pr number) reaches the run's facts", late.facts.pr_url === pr && identity(late)["atelier.work.ref"] === pr && identity(late)["vcs.change.id"] === "41");
	t("✗ no PR: work.ref falls back to the ticket URL, then its id", workRef({ ticket_url: "https://linear.app/acme/issue/AI-1/x", ticket_id: "AI-1", repo: "a/b" }) === "https://linear.app/acme/issue/AI-1/x"
		&& workRef({ ticket_id: "AI-1", repo: "a/b", branch: "m" }) === "AI-1");
	t("✓ no PR, no ticket: work.ref is repo@branch, then unknown", workRef({ repo: "acme/web", branch: "feat/x" }) === "acme/web@feat/x" && workRef({}) === "unknown");
	const lin = workFacts({ ticket: "https://linear.app/acme/issue/ai-3112/fix-the-thing", task: `  ${"t".repeat(200)} ` });
	t("a Linear URL gives id and URL; the task title is cut to 120 chars", lin.ticket_id === "AI-3112" && lin.ticket_url.startsWith("https://linear.app/") && lin.task_title.length === 120);
	t("a GitHub issue URL, #n with a repo, and a bare id each give a ticket id", workFacts({ ticket: "https://github.com/acme/web/issues/7" }).ticket_id === "acme/web#7"
		&& workFacts({ ticket: "#7", repo: "acme/web" }).ticket_url === "https://github.com/acme/web/issues/7" && workFacts({ ticket: "ai-12" }).ticket_id === "AI-12" && JSON.stringify(workFacts({})) === "{}");
	t("smoke: ATELIER_SMOKE wins, then no origin remote, else not smoke", smokeFacts({ ATELIER_SMOKE: "1" }, "a/b").smoke_reason === "env" && smokeFacts({ ATELIER_SMOKE: "TRUE" }, "a/b").smoke === true
		&& smokeFacts({}, null).smoke_reason === "no-remote" && JSON.stringify(smokeFacts({ ATELIER_SMOKE: "0" }, "a/b")) === "{}");
	const failedRun = buildRun([rec({ t: "run", run_id: "r3", facts: {} }, 0), rec({ t: "stage", name: "build" }, 1), rec({ t: "decision", stage: "build", decision: "failed", reason: "CHECKS 3/5 FAIL: AC-1" }, 9), rec({ t: "finish" }, 9)]);
	t("export targets: off wins, ATELIER first, PR_REVIEWER reused, host OTEL only with on", exportTarget({ ATELIER_TELEMETRY: "off", ATELIER_OTLP_ENDPOINT: "x" }).endpoint === ""
		&& exportTarget({ ATELIER_OTLP_ENDPOINT: "a", PR_REVIEWER_OTLP_ENDPOINT: "b" }).endpoint === "a"
		&& exportTarget({ PR_REVIEWER_OTLP_ENDPOINT: "b" }).endpoint === "b"
		&& exportTarget({ PR_REVIEWER_OTLP_ENDPOINT: "b", PR_REVIEWER_TELEMETRY: "off" }).endpoint === ""
		&& exportTarget({ OTEL_EXPORTER_OTLP_ENDPOINT: "h" }).endpoint === ""
		&& exportTarget({ ATELIER_TELEMETRY: "on", OTEL_EXPORTER_OTLP_ENDPOINT: "h" }).endpoint === "h");
	const pluginTmp = mkdtempSync(join(tmpdir(), "atelier-amp-config-"));
	try {
		const home = join(pluginTmp, "home"), cwd = join(pluginTmp, "project");
		mkdirSync(join(home, ".amp"), { recursive: true });
		mkdirSync(join(cwd, ".amp"), { recursive: true });
		const globalFile = join(home, ".amp/dash0-agent-plugin.local.md"), projectFile = join(cwd, ".amp/dash0-agent-plugin.local.md");
		writeFileSync(globalFile, '\ufeff---\r\notlp_url: "ingress.prod.example"\r\nauth_token: "global-token"\r\ndataset: "amp-prod"\r\n---\r\nauth_token: ignored-body\r\n');
		const opts = { home, cwd, keychain: () => "" };
		const amp = { AMP_CURRENT_THREAD_ID: "T-local" };
		let target = exportTarget(amp, opts);
		t("local Amp reuses the plugin endpoint, token, and dataset", target.source === "AMP_PLUGIN" && target.endpoint === "https://ingress.prod.example"
			&& target.headers.Authorization === "Bearer global-token" && target.headers["Dash0-Dataset"] === "amp-prod");
		t("injected fixtures and other harnesses never read host plugin files", exportTarget(amp).endpoint === "" && exportTarget({ ATELIER_HARNESS: "claude-code" }, opts).endpoint === "");
		t("explicit exporters and opt-outs win over the plugin fallback", exportTarget({ ...amp, ATELIER_TELEMETRY: "off" }, opts).source === "off"
			&& exportTarget({ ...amp, ATELIER_OTLP_ENDPOINT: "https://explicit.example" }, opts).endpoint === "https://explicit.example"
			&& exportTarget({ ...amp, PR_REVIEWER_OTLP_ENDPOINT: "https://reviewer.example" }, opts).endpoint === "https://reviewer.example"
			&& exportTarget({ ...amp, ATELIER_TELEMETRY: "on", OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example" }, opts).endpoint === "https://otel.example");
		writeFileSync(projectFile, '---\nenabled: false\n---\n');
		t("a project plugin opt-out wins over global configuration", exportTarget(amp, opts).endpoint === "" && exportTarget(amp, opts).source === "AMP_PLUGIN_DISABLED");
		writeFileSync(projectFile, '---\notlp_url: https://project.example\n---\n');
		t("project configuration replaces rather than merges global credentials", exportTarget(amp, opts).endpoint === "");
		const envPlugin = { ...amp, AMP_PLUGIN_OPTION_OTLP_URL: "https://override.example", AMP_PLUGIN_OPTION_AUTH_TOKEN: "env-token", AMP_PLUGIN_OPTION_DATASET: "env-dataset" };
		t("plugin environment options override the selected file", exportTarget(envPlugin, opts).endpoint === "https://override.example"
			&& exportTarget(envPlugin, opts).headers.Authorization === "Bearer env-token" && exportTarget(envPlugin, opts).headers["Dash0-Dataset"] === "env-dataset");
		t("a successful configured keychain lookup wins over file and env tokens", exportTarget({ ...envPlugin, AMP_PLUGIN_OPTION_AUTH_TOKEN_KEYCHAIN_SERVICE: "test-service" }, { ...opts, keychain: () => "keychain-token" }).headers.Authorization === "Bearer keychain-token");
		t("generic DASH0_AUTH_TOKEN is never used for authentication", exportTarget({ ...amp, DASH0_AUTH_TOKEN: "unrelated-secret" }, opts).endpoint === "");
		writeFileSync(projectFile, '---\notlp_url: https://project.example\nauth_token: project-token\notlp_url: https://ignored.example\n---\n');
		t("project credentials stay paired with their endpoint and first frontmatter key wins", exportTarget(amp, opts).endpoint === "https://project.example" && exportTarget(amp, opts).headers.Authorization === "Bearer project-token");
		execFileSync("git", ["init", "-q", cwd]);
		const nested = join(cwd, "nested", "deeper");
		mkdirSync(nested, { recursive: true });
		writeFileSync(projectFile, '---\nenabled: false\n---\n');
		target = exportTarget(amp, { ...opts, cwd: nested });
		t("a repository-root plugin opt-out wins over global configuration from a nested cwd", target.endpoint === "" && target.source === "AMP_PLUGIN_DISABLED");
		writeFileSync(projectFile, '---\notlp_url: https://project.example\nauth_token: project-token\n---\n');
		target = exportTarget(amp, { ...opts, cwd: nested });
		t("repository-root credentials stay paired with their endpoint from a nested cwd", target.endpoint === "https://project.example" && target.headers.Authorization === "Bearer project-token");
	} finally {
		rmSync(pluginTmp, { recursive: true, force: true });
	}
	t("headers parse with percent-decoding", parseHeaders("Authorization=Bearer%20tok,Dash0-Dataset=default").Authorization === "Bearer tok");
	let otlp = null;
	try {
		otlp = await loadOtlp({});
	} catch (e) {
		t("pr-reviewer's otlp.mjs resolves from this checkout", false, e.message);
	}
	if (otlp) {
		const env = { ATELIER_OTLP_ENDPOINT: "http://127.0.0.1:1" };
		const ex = toExporter(run, env, otlp);
		const spans = ex.tracePayload().resourceSpans[0].scopeSpans[0].spans;
		const get = (s, k) => {
			const v = s.attributes.find((x) => x.key === k)?.value;
			return v ? (v.stringValue ?? v.boolValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.doubleValue)) : undefined;
		};
		const root = spans[0];
		t("root is atelier.run with outcome, stage reached, and the bounded reason", root.name === "atelier.run" && get(root, "atelier.run.outcome") === "held"
			&& get(root, "atelier.stage.reached") === "ready" && get(root, "atelier.run.reason_bucket") === "ci_not_run_draft");
		t("root splits active and waiting time", get(root, "atelier.run.wait_s") === 300 && get(root, "atelier.run.active_s") === 1300);
		t("root carries VCS semconv and the PR", get(root, "vcs.repository.name") === "web" && get(root, "vcs.owner.name") === "acme" && get(root, "vcs.change.id") === "41" && get(root, "atelier.pr.url") === pr);
		t("no author leaves the attribute off entirely, never a placeholder", get(root, "atelier.pr.author") === undefined);
		const authored = toExporter({ ...run, facts: { ...run.facts, author: "octocat", operator: "operator", contributor: "writer" } }, env, otlp);
		const authoredRoot = authored.tracePayload().resourceSpans[0].scopeSpans[0].spans[0];
		t("an author on run.facts rides on the root span", get(authoredRoot, "atelier.pr.author") === "octocat");
		const authoredMetrics = authored.metricPayload().resourceMetrics[0].scopeMetrics[0].metrics;
		const authoredAttrs = (n) => authoredMetrics.find((m) => m.name === n).sum.dataPoints.flatMap((p) => p.attributes);
		const hasAuthor = (list) => Object.entries({ "atelier.pr.author": "octocat", "atelier.run.operator": "operator", "atelier.commit.author": "writer" }).every(([key, login]) => list.some((x) => x.key === key && x.value.stringValue === login));
		t("the author rides on both run counters and the state gauge", hasAuthor(authoredAttrs(RUN_COUNTER)) && hasAuthor(authoredAttrs(MERGED_COUNTER))
			&& hasAuthor(authoredMetrics.find((m) => m.name === STATE_GAUGE).gauge.dataPoints[0].attributes));
		t("root carries memory: lessons used, and no LoreKit or decision-event keys", get(root, "atelier.memory.lessons_used") === 2 && get(root, "memory.arm") === "file" && get(root, "memory.applied") === "ci::docs-lint:MD040" && get(root, "memory.applied_count") === 1 && get(root, "atelier.memory.arm") === undefined && get(root, "atelier.memory.lorekit") === undefined && get(root, "atelier.memory.decision_events") === undefined);
		t("a hold is not an error", root.status.code === 0 && spans.every((s) => s.status.code === 0));
		{
			const looped = buildRun([
				rec({ t: "run", run_id: "r-loop", facts: { repo: "acme/web" } }, 0),
				rec({ t: "attr", target: "run", attrs: { "adapter.build": "session", "adapter.verify": "aw-verify" } }, 1),
				rec({ t: "stage", name: "build" }, 1),
				rec({ t: "decision", stage: "build", decision: "proceed", reason: "", sha: "abc1234", pr }, 100),
				rec({ t: "loop", edge: "ready.ci-red", to: "ready", iteration: 1, max: 3, result: "loop", stop: null, fingerprint: "f1" }, 200),
				rec({ t: "loop", edge: "ready.ci-red", to: "ready", iteration: 1, max: 3, result: "stop", stop: "no-progress", fingerprint: "f1" }, 300),
				rec({ t: "decision", stage: "ready", decision: "hold", kind: "needs-decision", reason: "loop ready.ci-red stopped: no progress", sha: "def5678", pr }, 301),
				rec({ t: "finish" }, 301),
			]);
			const lx = toExporter(looped, env, otlp);
			const ls = lx.tracePayload().resourceSpans[0].scopeSpans[0].spans;
			const lroot = ls.find((x) => x.name === "atelier.run");
			const ready = ls.find((x) => x.name === "atelier.stage ready");
			const loopSpans = ls.filter((x) => x.name === "atelier.loop ready.ci-red");
			t("each loop decision is a span under the stage that failed", loopSpans.length === 2 && loopSpans.every((x) => x.parentSpanId === ready.spanId), ls.map((x) => x.name).join());
			t("a loop span carries edge, iteration, max, result, and the stop reason", get(loopSpans[1], "atelier.loop.result") === "stop" && get(loopSpans[1], "atelier.loop.stop") === "no-progress" && get(loopSpans[0], "atelier.loop.max") === 3 && get(loopSpans[0], "atelier.loop.fingerprint") === "f1");
			t("root names the adapters, the loop end, and what the person must do", get(lroot, "atelier.adapter.build") === "session"
				&& get(lroot, "atelier.run.loops") === 2 && get(lroot, "atelier.run.loop_end") === "no-progress" && get(lroot, "atelier.run.needs_you") === "decide");
			const lm = lx.metricPayload().resourceMetrics[0].scopeMetrics[0].metrics;
			const final = (name, pick) => lm.find((m) => m.name === name)?.sum.dataPoints.filter(pick).map((p) => Number(p.asInt ?? p.asDouble)).at(-1);
			const has = (p, k, v) => p.attributes.some((x) => x.key === k && x.value.stringValue === v);
			t("the loop counter counts each edge's loops and stops apart", final(LOOP_COUNTER, (p) => has(p, "atelier.loop.result", "loop")) === 1 && final(LOOP_COUNTER, (p) => has(p, "atelier.loop.stop", "no-progress")) === 1);
			const proved = buildRun([
				rec({ t: "run", run_id: "r-proof", facts: { repo: "acme/web", conversation: "T-abc" } }, 0),
				rec({ t: "stage", name: "build" }, 1),
				rec({ t: "decision", stage: "build", decision: "proceed", reason: "", sha: "abc1234", pr }, 100),
				rec({ t: "proof", criteria: [{ id: "AC-1", method: "test", status: "fail" }, { id: "AC-2", method: "human", status: "human" }] }, 150),
				rec({ t: "proof", criteria: [{ id: "AC-1", method: "test", status: "pass" }, { id: "AC-2", method: "human", status: "human" }], profiles: { all: ["agent-tools", "ui-component"], repo: ["agent-tools"] } }, 250),
				rec({ t: "finish" }, 300),
			]);
			const ps = toExporter(proved, env, otlp).tracePayload().resourceSpans[0].scopeSpans[0].spans;
			const ac1 = ps.find((x) => x.name === "atelier.proof AC-1");
			const proot = ps.find((x) => x.name === "atelier.run");
			t("each criterion is one span at its last check, under the stage that checked it", ps.filter((x) => x.name.startsWith("atelier.proof")).length === 2
				&& ac1.parentSpanId === ps.find((x) => x.name === "atelier.stage ready").spanId && get(ac1, "atelier.proof.status") === "pass" && get(ac1, "atelier.proof.checks") === 2, ps.map((x) => x.name).join());
			t("✗ a criterion that failed and then passed is recovered, not an error", get(ac1, "atelier.proof.recovered") === true && ac1.status.code === 0);
			t("the root counts criteria, passes, human, and recovered, and carries the conversation id", get(proot, "atelier.proof.criteria") === 2 && get(proot, "atelier.proof.passed") === 1
				&& get(proot, "atelier.proof.human") === 1 && get(proot, "atelier.proof.recovered") === 1 && get(proot, "atelier.proof.failed") === undefined && get(proot, "gen_ai.conversation.id") === "T-abc");
			t("the root names the profiles the criteria cover, and which the repo defines", get(proot, "atelier.intent.profiles") === "agent-tools,ui-component" && get(proot, "atelier.intent.profiles.repo") === "agent-tools");
			t("✗ a run whose proof names no profile carries no profile attribute", toExporter(buildRun([rec({ t: "run", run_id: "r-np", facts: {} }, 0), rec({ t: "proof", criteria: [{ id: "AC-1", method: "test", status: "pass" }] }, 10), rec({ t: "finish" }, 20)]), env, otlp).tracePayload().resourceSpans[0].scopeSpans[0].spans.every((x) => get(x, "atelier.intent.profiles") === undefined));
			const clean = buildRun([
				rec({ t: "run", run_id: "r-clean", facts: { repo: "acme/web" } }, 0),
				rec({ t: "stage", name: "build" }, 1),
				rec({ t: "decision", stage: "build", decision: "proceed", reason: "", sha: "abc1234", pr }, 100),
				rec({ t: "decision", stage: "ready", decision: "proceed", reason: "", sha: "abc1234", pr }, 200),
				rec({ t: "decision", stage: "merge", decision: "proceed", reason: "merged abc1234", sha: "abc1234", pr }, 300),
				rec({ t: "finish" }, 300),
			]);
			const cm = toExporter(clean, env, otlp).metricPayload().resourceMetrics[0].scopeMetrics[0].metrics;
			t("a merged run with no loop has no loop counter and asks nobody", !cm.some((m) => m.name === LOOP_COUNTER) && clean.needsYou === null);
		}
		const names = spans.map((s) => s.name);
		t("the tree: four stage spans and one wait span under ready", names.join() === "atelier.run,atelier.stage preflight,atelier.stage build,atelier.stage companions,atelier.stage ready,atelier.wait ci", names.join());
		const ready = spans.find((s) => s.name === "atelier.stage ready");
		const wait = spans.find((s) => s.name === "atelier.wait ci");
		t("the wait is a child of its stage", wait.parentSpanId === ready.spanId && get(ready, "atelier.stage.decision") === "hold");
		t("stage attributes ride through", get(spans[1], "atelier.preflight.gaps") === "flag-provider" && get(spans[3], "atelier.companions.skipped") === "review-loop");
		const waitSpanS = spans.filter((s) => s.name.startsWith("atelier.wait ")).reduce((a, s) => a + Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e9, 0);
		t("a run's wait_s equals the sum of its wait spans", waitSpanS === 300 && get(root, "atelier.run.wait_s") === waitSpanS, `${waitSpanS}`);
		t("the trace id is stable per run", ex.traceId === traceIdFor("r1"));
		const mp = ex.metricPayload();
		const metrics = mp.resourceMetrics[0].scopeMetrics[0].metrics;
		const byName = (n) => metrics.filter((m) => m.name === n);
		const runs = byName(RUN_COUNTER)[0];
		t("atelier.runs is CUMULATIVE with a 0 baseline on every outcome and a final 1 on held", runs.sum.aggregationTemporality === 2
			&& OUTCOMES.every((o) => runs.sum.dataPoints.some((p) => p.asInt === "0" && p.attributes.some((x) => x.value.stringValue === o)))
			&& runs.sum.dataPoints.filter((p) => p.asInt === "1").length === 1);
		t("atelier.prs.merged stays 0 for a held run", byName(MERGED_COUNTER)[0].sum.dataPoints.every((p) => p.asInt === "0"));
		const smokeHist = toExporter({ ...run, facts: { ...run.facts, smoke: true } }, env, otlp).metricPayload().resourceMetrics[0].scopeMetrics[0].metrics
			.filter((m) => m.histogram).flatMap((m) => m.histogram.dataPoints);
		t("a smoke run's stage and wait histograms carry atelier.smoke", smokeHist.length >= 5 && smokeHist.every((p) => p.attributes.some((x) => x.key === "atelier.smoke")));
		t("stage and wait histograms are emitted", byName("atelier.stage.duration").length >= 4 && byName("atelier.wait.duration").length === 1);
		t("the resource is per run", mp.resourceMetrics[0].resource.attributes.find((x) => x.key === "service.instance.id").value.stringValue === traceIdFor("r1"));
		t("no metric attribute carries free text", metrics.every((m) => (m.sum?.dataPoints ?? m.histogram?.dataPoints ?? []).every((p) => p.attributes.every((x) => !/reason$|url|run\.id/.test(x.key)))));
		const fx = toExporter(failedRun, env, otlp).tracePayload().resourceSpans[0].scopeSpans[0].spans;
		t("a failed stage is ERROR on the stage and the root", fx[0].status.code === 2 && fx[1].status.code === 2 && get(fx[1], "error.type") === "stage_failed");
		const gv = (exr) => exr.metricPayload().resourceMetrics[0].scopeMetrics[0].metrics.filter((m) => m.name === STATE_GAUGE);
		const heldGauge = gv(ex)[0]?.gauge.dataPoints[0];
		const gAttr = (p, k) => p?.attributes.find((x) => x.key === k)?.value.stringValue;
		t("a finished run exports one state gauge: held at ready, bounded reason, value = its end in epoch seconds", gv(ex).length === 1 && gAttr(heldGauge, "atelier.run.state") === "held"
			&& gAttr(heldGauge, "atelier.stage.name") === "ready" && gAttr(heldGauge, "atelier.reason_bucket") === "ci_not_run_draft" && heldGauge.asDouble === Number(run.endNs) / 1e9);
		const waiting = buildRun([rec({ t: "run", run_id: "r7", facts: { repo: "acme/web" } }, 0), rec({ t: "stage", name: "ready" }, 1), rec({ t: "wait", phase: "start", kind: "ci" }, 2)]);
		t("an open CI wait is waiting_ci, a closed one is active, a finished run is its outcome", stateOf(waiting) === "waiting_ci"
			&& stateOf(buildRun(ledger.slice(0, 10))) === "active" && stateOf(run) === "held" && RUN_STATES.includes(stateOf(waiting)));
		const mid = new otlp.OtlpExporter({ endpoint: "http://127.0.0.1:1" });
		addStateGauge(mid, waiting, at(2));
		const midPoint = gv(mid)[0].gauge.dataPoints[0];
		t("a live point carries no terminal reason and the transition time", gAttr(midPoint, "atelier.run.state") === "waiting_ci" && gAttr(midPoint, "atelier.reason_bucket") === undefined
			&& midPoint.asDouble === Number(at(2)) / 1e9);
		const long = counterPoints(0n, 5n * 3600n * 1_000_000_000n, [{}], () => 1);
		t("a 5 h run keeps at most 480 counter points per series", long.length <= 480 && long.at(-1).value === 1);
	}
	// End to end through the ledger on disk and a real local OTLP receiver.
	const dir = mkdtempSync(join(tmpdir(), "atelier-telemetry-"));
	const received = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => {
			try {
				received.push({ path: String(req.url), body: JSON.parse(body) });
			} catch {
				received.push({ path: String(req.url), body: null });
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
		});
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
	const env = { ATELIER_OTLP_ENDPOINT: `http://127.0.0.1:${server.address().port}` };
	const saved = { ...process.env };
	try {
		process.env.ATELIER_RUN_DIR = dir;
		process.env.ATELIER_SMOKE = "1"; // every run this test exports is a test run
		process.env.ATELIER_HARNESS = "local-smoke"; // disable the Amp plugin fallback when explicit endpoints are absent
		delete process.env.ATELIER_TELEMETRY;
		for (const k of ["ATELIER_OTLP_ENDPOINT", "PR_REVIEWER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete process.env[k]; // a test never reaches the host's backend
		const first = await markPreflight({ startNs: nowNs(), status: "ok", gaps: [], model: "claude-opus-5-5", ticket: "AI-3112", task: "Fix the PR column" });
		t("preflight begins a run in ATELIER_RUN_DIR and opens build", first === dir && readLedger(dir).at(-1).name === "build");
		await markProofReadiness({ state: "pass", required: 2, missing: 0 });
		await markCompanions({ decision: "proceed", tier: "Lite", skipped: [], pr, author: "octocat" });
		t("the PR is on the run as soon as --companions names it", buildRun(readLedger(dir)).facts.pr_url === pr);
		t("markCompanions records the PR author too", buildRun(readLedger(dir)).facts.author === "octocat");
		const none = await markDecision({ stage: "build", decision: "proceed", head: "abc1234", pr }, env);
		t("a proceed does not end the run", none === null && !isFinished(readLedger(dir)));
		const gaugeOf = (r) => r.body?.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics?.find((m) => m.name === STATE_GAUGE)?.gauge?.dataPoints?.[0];
		const live = gaugeOf(received.at(-1) ?? {});
		const liveAttr = (k) => live?.attributes?.find((x) => x.key === k)?.value?.stringValue;
		t("a Build proceed exports the run at once: active at ready, work.ref = the PR, value = epoch seconds", live && liveAttr("atelier.run.state") === "active"
			&& liveAttr("atelier.work.ref") === pr && liveAttr("atelier.stage.name") === "ready" && live.asDouble > 1.7e9 && live.asDouble < 4e9, JSON.stringify(live));
		await markFriction({ pr, runDir: dir, kind: "blocked", cause: "missing_contract" }, env);
		await markFriction({ pr, runDir: dir, kind: "blocked", cause: "proof" }, env);
		const starts = received.flatMap(r => r.body?.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics ?? []).filter(m => m.name === "atelier.friction.started_at");
		t("rechecking a blocker refreshes its original start timestamp", starts.length === 2 && starts[0].gauge.dataPoints[0].asDouble === starts[1].gauge.dataPoints[0].asDouble);
		await markFriction({ pr, runDir: dir, kind: "handoff", impediment: "budget_exhausted" }, env);
		await markFriction({ pr, runDir: dir, kind: "mismatch", code: "wrong_category" }, env);
		await markFriction({ pr, runDir: dir, kind: "passed" }, env);
		const frictionMetrics = received.flatMap(r => r.body?.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics ?? []);
		for (const suffix of ["started_at", "handoff", "mismatch", "recovery"]) {
			t("receiver recorded friction " + suffix, frictionMetrics.some(m => m.name === "atelier.friction." + suffix));
		}
		const base = received.length;
		const code = await runWait("ci", [process.execPath, "-e", "process.exit(3)"]);
		t("wait runs the command and returns its exit code", code === 3 && readLedger(dir).filter((r) => r.t === "wait").length === 2);
		await markGate({ result: { decision: "pass", user_visible: true, has_flag_contract: false, no_flag_class: "copy", flag_triggers: [] }, contractOnly: false });
		const gateBag = readLedger(dir).filter((r) => r.t === "attr" && r.target === "stage" && r.attrs?.["gate.no_flag_class"]).at(-1)?.attrs;
		t("markGate records the no-flag class, and no trigger count when none hit", gateBag?.["gate.no_flag_class"] === "copy" && gateBag?.["gate.flag_triggers"] === null, JSON.stringify(gateBag));
		await markGate({ result: { decision: "refuse", user_visible: true, has_flag_contract: false, flag_triggers: ["new route src/app/search/page.tsx"], trigger_kinds: "route", ui_lines: 180, story_lines: 12 }, contractOnly: false });
		const kindsBag = readLedger(dir).filter((r) => r.t === "attr" && r.target === "stage" && r.attrs?.["gate.trigger_kinds"]).at(-1)?.attrs;
		t("markGate records which rules fired, and the UI/story line split, separately from the trigger count", kindsBag?.["gate.trigger_kinds"] === "route" && kindsBag?.["gate.ui_lines"] === 180 && kindsBag?.["gate.story_lines"] === 12 && kindsBag?.["gate.flag_triggers"] === 1, JSON.stringify(kindsBag));
		await markGate({ result: { decision: "pass", user_visible: false, has_flag_contract: false }, contractOnly: false });
		const noKindsBag = readLedger(dir).filter((r) => r.t === "attr" && r.target === "stage" && r.attrs?.["gate.decision"] === "pass" && r.attrs?.["gate.flag_triggers"] === null && !r.attrs?.["gate.trigger_kinds"]).at(-1)?.attrs;
		t("a diff with nothing to split records no trigger kinds and no line counts", noKindsBag && noKindsBag["gate.trigger_kinds"] === null && noKindsBag["gate.ui_lines"] === null && noKindsBag["gate.story_lines"] === null, JSON.stringify(noKindsBag));
		await markGate({ result: { decision: "pass", user_visible: true, has_flag_contract: false, no_flag_class: "bugfix", warning: "no deploy verify runs here: nothing watches this change after the merge" }, contractOnly: false });
		const warnBag = readLedger(dir).filter((r) => r.t === "attr" && r.target === "stage" && r.attrs?.["gate.no_flag_class"] === "bugfix").at(-1)?.attrs;
		t("a no-deploy-verify warning is its own attribute, not the no-provider one", warnBag?.["gate.no_deploy_verify_warning"] === true && warnBag?.["gate.no_provider_warning"] === null, JSON.stringify(warnBag));
		await markGate({ result: { decision: "pass", user_visible: true, has_flag_contract: false, human_verified: { by: "Mads", sha: "abc1234", note: "", valid: true } }, contractOnly: false });
		const hvBag = readLedger(dir).filter((r) => r.t === "attr" && r.target === "stage" && r.attrs?.["gate.human_verified"]).at(-1)?.attrs;
		t("markGate records a live human-verified signal", hvBag?.["gate.human_verified"] === "valid", JSON.stringify(hvBag));
		await markGate({ result: { decision: "refuse", user_visible: true, has_flag_contract: false, human_verified: { by: "Mads", sha: "abc1234", note: "", valid: false, stale: "the diff since `abc1234` touches a UI file" } }, contractOnly: false });
		const staleBag = readLedger(dir).filter((r) => r.t === "attr" && r.target === "stage" && r.attrs?.["gate.human_verified"] === "stale").at(-1)?.attrs;
		t("markGate tells a stale signal apart from a live one, and from none at all", staleBag?.["gate.human_verified"] === "stale" && gateBag?.["gate.human_verified"] === null, JSON.stringify(staleBag));
		const out = await markDecision({ stage: "merge", decision: "proceed", reason: "merged deadbee", head: "abc1234", pr }, env);
		t("a merge proceed finishes and exports traces then metrics", out?.exported === true && received.slice(base).map((r) => r.path).join() === "/v1/traces,/v1/metrics", JSON.stringify(out));
		const done0 = gaugeOf(received.at(-1) ?? {});
		t("the finished run's own export carries its terminal state: merged", done0?.attributes?.some((x) => x.key === "atelier.run.state" && x.value.stringValue === "merged")
			&& done0.attributes.some((x) => x.key === "atelier.reason_bucket" && x.value.stringValue === "merged"));
		const root = received[base]?.body?.resourceSpans?.[0]?.scopeSpans?.[0];
		t("the received scope is agent-skills/atelier and the root says merged", root?.scope?.name === SCOPE_NAME && root?.spans?.[0]?.attributes?.some((x) => x.key === "atelier.run.outcome" && x.value.stringValue === "merged"));
		const ra = (k) => root?.spans?.[0]?.attributes?.find((x) => x.key === k)?.value;
		t("readiness counts survive through export without probe output", ra("atelier.proof.readiness")?.stringValue === "pass" && Number(ra("atelier.proof.required_probes")?.intValue) === 2 && Number(ra("atelier.proof.unmet_probes")?.intValue) === 0);
		t("the root names the work: ticket, task, work.ref = the PR", ra("atelier.ticket.id")?.stringValue === "AI-3112" && ra("atelier.task.title")?.stringValue === "Fix the PR column"
			&& ra("atelier.work.ref")?.stringValue === pr);
		t("the author recorded at --companions rides to the merged run's own span", ra("atelier.pr.author")?.stringValue === "octocat");
		const metricsBody = received.slice(base).find((r) => r.path === "/v1/metrics")?.body;
		const metricAttrs = (name) => metricsBody?.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics?.find((m) => m.name === name)?.sum?.dataPoints?.flatMap((p) => p.attributes) ?? [];
		t("atelier.runs and atelier.prs.merged both carry the author as a label", [RUN_COUNTER, MERGED_COUNTER].every((name) =>
			metricAttrs(name).some((x) => x.key === "atelier.pr.author" && x.value.stringValue === "octocat")));
		t("ATELIER_SMOKE marks the exported run smoke, with its reason", ra("atelier.smoke")?.boolValue === true && ra("atelier.smoke_reason")?.stringValue === "env");
		t("the summary file is written", JSON.parse(readFileSync(join(dir, SUMMARY_FILE), "utf8")).outcome === "merged");
		const again = await finishRun(dir, {}, env);
		t("a second finish sends nothing", again.skipped === "already exported" && received.length === base + 2);
		await markWake({ pr, head: "abc1234", action: "merged", event: "ci", entry: { kind: "ci", decision: "hold", reason: "private job" } }, { ...env, ATELIER_SMOKE: "1" });
		const wakes = received.at(-1)?.body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans;
		const wakeAttr = (key) => wakes?.[0]?.attributes.find((a) => a.key === key)?.value;
		t("a wake after finish exports only a diagnostic span without the raw blocker", received.length === base + 3 && wakes?.length === 1
			&& wakes[0].name === "atelier.wake" && wakeAttr("atelier.wake.action")?.stringValue === "merged"
			&& wakeAttr("atelier.wake.blocker")?.stringValue === fingerprint("ci", "private job") && wakeAttr("atelier.smoke")?.boolValue
			&& !JSON.stringify(wakes).includes("private job") && !wakeAttr("atelier.run.outcome"));
		// A real PR recorded from a cwd with no `origin` is not a scratch run: its URL names the repo.
		const noOrigin = join(dir, "no-origin");
		await markDecision({ stage: "build", decision: "proceed", pr: "https://github.com/acme/web/pull/9", cwd: dir, runDir: noOrigin }, {});
		const nf = buildRun(readLedger(noOrigin)).facts;
		t("✓ a --record with a PR URL and no origin remote is a real run for the PR's repo", nf.smoke !== true && nf.repo === "acme/web" && nf.pr_number === 9, JSON.stringify(nf));
		await markDecision({ stage: "build", decision: "proceed", cwd: dir, runDir: join(dir, "no-origin-no-pr") }, {});
		t("✗ no origin and no PR stays a scratch run", buildRun(readLedger(join(dir, "no-origin-no-pr"))).facts.smoke_reason === "no-remote");
		// Hold kinds and the ask state: what a held run waits on is typed, and waiting for the user's go is not a hold.
		const prUrl = "https://github.com/acme/web/pull/9";
		const nh = received.length;
		const heldOut = await markDecision({ stage: "merge", decision: "hold", kind: "policy", repeat: 2, reason: "a flag is required: new route src/app/search/page.tsx", pr: prUrl, cwd: dir, runDir: join(dir, "held-policy") }, env);
		const heldRun = buildRun(readLedger(join(dir, "held-policy")));
		t("a hold's kind and repeat reach the run, its stage, and the summary", heldRun.outcome === "held" && heldRun.holdKind === "policy" && heldRun.holdRepeat === 2 && heldRun.stages.at(-1).holdKind === "policy"
			&& heldOut.hold_kind === "policy" && heldOut.hold_repeat === 2 && heldOut.stages.at(-1).hold_kind === "policy", JSON.stringify(heldOut));
		const heldSpans = received.slice(nh).find((r) => r.path === "/v1/traces")?.body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
		const sAttr = (span, k) => span?.attributes?.find((x) => x.key === k)?.value;
		const heldRoot = heldSpans.find((x) => x.name === "atelier.run");
		const heldStage = heldSpans.find((x) => x.name === "atelier.stage merge");
		t("a hold and its wake can join on the normalized blocker", sAttr(heldRoot, "atelier.run.blocker")?.stringValue === fingerprint("policy", heldRun.lastDecision.reason));
		t("the exported run and stage spans carry the hold kind, beside the unchanged reason bucket", sAttr(heldRoot, "atelier.run.hold_kind")?.stringValue === "policy" && Number(sAttr(heldRoot, "atelier.run.hold_repeat")?.intValue) === 2
			&& sAttr(heldStage, "atelier.stage.hold_kind")?.stringValue === "policy" && sAttr(heldRoot, "atelier.run.outcome")?.stringValue === "held" && typeof sAttr(heldRoot, "atelier.run.reason_bucket")?.stringValue === "string", JSON.stringify(heldRoot?.attributes));
		const heldGauge = received.slice(nh).filter((r) => r.path === "/v1/metrics").flatMap((r) => r.body?.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics ?? []).filter((m) => m.name === STATE_GAUGE).flatMap((m) => m.gauge.dataPoints).at(-1);
		t("the state gauge names the hold kind once the run has ended", heldGauge?.attributes?.find((x) => x.key === "atelier.hold_kind")?.value?.stringValue === "policy", JSON.stringify(heldGauge));
		const plainOut = await markDecision({ stage: "ready", decision: "hold", reason: "waiting for a look", pr: prUrl, cwd: dir, runDir: join(dir, "held-legacy") }, {});
		t("a hold recorded with no kind exports none", plainOut.outcome === "held" && !("hold_kind" in plainOut) && buildRun(readLedger(join(dir, "held-legacy"))).holdKind === null);
		const askOut = await markDecision({ stage: "merge", decision: "ask", reason: "APPROVAL_WAIT: ask — the review decision is APPROVED; autonomy: ask (.agents/aw/merge.yml): waiting for your go", pr: prUrl, cwd: dir, runDir: join(dir, "ask") }, {});
		t("Merge ask ends the run as awaiting_go, never held, with its own bounded reason", askOut.outcome === "awaiting_go" && !("hold_kind" in askOut) && askOut.stages.at(-1).reason_bucket === "awaiting_go"
			&& OUTCOMES.includes("awaiting_go") && RUN_STATES.includes("awaiting_go") && DECISIONS.includes("ask") && isFinished(readLedger(join(dir, "ask"))), JSON.stringify(askOut));
		t("the new reasons have their own buckets, both in the enum, and the older ones are unchanged", reasonBucket("escalated: the same needs-review hold at ready was recorded 2 times on this head") === "escalated"
			&& ["awaiting_go", "escalated"].every((b) => REASON_BUCKETS.includes(b)) && reasonBucket("APPROVAL_WAIT: manual — changes were requested: a person has to review") === "approval_wait" && reasonBucket("CI_WAIT: pending — l1") === "ci_pending");
		// `--next` printed escalated: no stage runs, and the run ends as held, naming the hold it would have repeated.
		await markPreflight({ startNs: nowNs(), status: "ok", pr });
		await markNext({ stage: "escalated", state: { pr, stage: "ready", stages: { ready: { decision: "hold", kind: "needs-review", repeat: 2, at: new Date().toISOString(), reason: "review: Stop reason: cap-reached" } } } });
		const escOut = await markEscalated({ stage: "ready", kind: "needs-review", repeat: 2 });
		const escRun = buildRun(readLedger(dir));
		t("an escalated --next ends the run as held at the held stage with the hold's kind, and no stage named escalated", escOut?.outcome === "held" && escOut.stage_reached === "ready" && escOut.hold_kind === "needs-review" && escOut.hold_repeat === 2 && !Object.keys(escRun.attrs).some((k) => /^hold\.(kind|repeat)$/.test(k))
			&& reasonBucket(escRun.finish.reason) === "escalated" && !escRun.stages.some((x) => x.name === "escalated"), JSON.stringify(escOut));
		// A run left open is exported as abandoned when the next one begins.
		await markPreflight({ startNs: nowNs(), status: "ok", pr });
		await markNext({ stage: "ready", state: { pr, stage: "ready", stages: { ready: { decision: "hold", at: new Date(Date.now() - 3600_000).toISOString(), reason: "CI not run: draft" } } } });
		const before = received.length;
		process.env.ATELIER_OTLP_ENDPOINT = env.ATELIER_OTLP_ENDPOINT;
		await markPreflight({ startNs: nowNs(), status: "ok" });
		const abandoned = received.slice(before).find((r) => r.path === "/v1/traces")?.body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0];
		const attr = (k) => abandoned?.attributes?.find((x) => x.key === k)?.value;
		t("an unfinished run is exported as abandoned when the next begins", attr("atelier.run.outcome")?.stringValue === "abandoned" && attr("atelier.stage.reached")?.stringValue === "ready");
		t("the resumed run recorded the human wait since the hold", Number(attr("atelier.resume.idle_s")?.intValue) >= 3599 && attr("atelier.resume.after_bucket")?.stringValue === "ci_not_run_draft");
		process.env.ATELIER_TELEMETRY = "off";
		t("ATELIER_TELEMETRY=off records nothing", (await markCompanions({ decision: "proceed" })) === null);
		delete process.env.ATELIER_OTLP_ENDPOINT;
		delete process.env.ATELIER_TELEMETRY;
		const dead = await finishRun(join(dir, "missing"), {}, {});
		// An abandoned run ends at its own last event, not when the next run began.
		const ab = join(dir, "abandon");
		appendRecord(ab, { t: "run", run_id: "ab1", facts: {}, ns: at(0) });
		appendRecord(ab, { t: "stage", name: "preflight", ns: at(0) });
		appendRecord(ab, { t: "stage", name: "build", implicit: true, ns: at(1) });
		appendRecord(ab, { t: "attr", target: "stage", attrs: { "gate.decision": "pass" }, ns: at(670) });
		await beginRun(ab, {}, {}, {});
		const abRun = buildRun(readFileSync(join(ab, "telemetry.ab1.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
		const abSum = JSON.parse(readFileSync(join(ab, "telemetry-summary.ab1.json"), "utf8"));
		t("an abandoned run's duration and active time run from its first to its last event", abSum.outcome === "abandoned" && abSum.total_s === 670 && abSum.active_s === 670 && abSum.stages.at(-1).duration_s === 669, JSON.stringify(abSum));
		t("an abandoned run's last stage span ends at its last event", abRun.stages.at(-1).name === "build" && abRun.stages.at(-1).endNs === at(670));
		t("an abandoned run says it was superseded, what it last did, and how long it sat idle", abRun.finish.reason === "superseded: a later run began" && reasonBucket(abRun.finish.reason) === "superseded"
			&& abRun.attrs["abandon.last_event"] === "stage build · attr" && abRun.attrs["abandon.idle_s"] > 0 && abRun.attrs["abandon.same_work"] === false && abRun.duplicate === false, JSON.stringify(abRun.attrs));
		const dup = join(dir, "dup");
		appendRecord(dup, { t: "run", run_id: "d1", facts: { repo: "acme/web", branch: "feat/x" }, ns: at(0) });
		appendRecord(dup, { t: "stage", name: "preflight", ns: at(0) });
		appendRecord(dup, { t: "stage", name: "build", implicit: true, ns: at(3) });
		await beginRun(dup, { repo: "acme/web", branch: "feat/x" }, { ns: at(60) }, {});
		const dupRun = buildRun(readFileSync(join(dup, "telemetry.d1.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
		t("✓ a 3 s abandoned run with no decision is a duplicate of the same work", dupRun.duplicate === true && dupRun.attrs["abandon.same_work"] === true && dupRun.attrs["abandon.idle_s"] === 57, JSON.stringify(dupRun.attrs));
		const decided = buildRun([rec({ t: "run", run_id: "d2", facts: {} }, 0), rec({ t: "stage", name: "build" }, 1), rec({ t: "decision", stage: "build", decision: "proceed", pr }, 5),
			rec({ t: "finish", outcome: "abandoned", reason: "superseded: a later run began" }, 6)]);
		t("✗ a short abandoned run that recorded a decision is not a duplicate", decided.duplicate === false);
		t("same work: the PR, else the ticket, else repo and branch", sameWork({ pr_url: pr }, { pr_url: pr }) && !sameWork({ pr_url: pr }, { repo: "acme/web" })
			&& sameWork({ ticket_id: "AI-1" }, { ticket_id: "AI-1" }) && !sameWork({ repo: "a/b", branch: "x" }, { repo: "a/b", branch: "y" }) && !sameWork({}, {})
			&& sameWork({ pr_url: pr, ticket_id: "AI-1" }, { ticket_id: "AI-1" }) && !sameWork({ pr_url: pr, ticket_id: "AI-1" }, { ticket_id: "AI-2" }));
		t("the last event names a checklist step or a decision", lastEvent([{ t: "stage", name: "companions" }], { t: "attr", attrs: { "checklist.step": "sentinel" } }) === "stage companions · checklist sentinel"
			&& lastEvent([], { t: "decision", stage: "build", decision: "hold" }) === "decision build hold");
		t("finish on an empty dir is a quiet no-op", dead.exported === false);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
		Object.assign(process.env, saved);
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
	return done();
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
