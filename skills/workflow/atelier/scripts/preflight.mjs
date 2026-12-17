#!/usr/bin/env node
// preflight.mjs — what this repo lets an atelier run prove, checked before Build (SKILL.md Step 0).
//
//   node preflight.mjs [--repo <dir>] [--json] [--pr <url>] [--model <id>] [--ticket <id|url>] [--task "<title>"]
//        prints a capability table, then `PREFLIGHT: ok|limited — <n> gaps (<names>)`; begins the run's telemetry
//        (telemetry.mjs) — `--pr` marks a resumed run, `--model` names the model on the trace, `--ticket` and
//        `--task` name the work; with no `--pr`, the branch's open PR (gh, best effort) is recorded
//   node preflight.mjs --setup [--json] [--repo <dir>]
//        the same table, then one `SETUP: Skill(…) — fixes <gaps>` or `MANUAL: <check> — <fix>` line per step; no trace
//   node preflight.mjs --compare <before.json> [--repo <dir>]
//        `--setup --json`'s checks against a fresh read: a Before/After table, the PREFLIGHT line, `SETUP: <n> fixed, <m> remaining`
//   node preflight.mjs --self-test
// Reads only committed config: .agents/aw/release.yml (through deployment-verify's loadConfig), telemetry.yml,
// environments.yml (through deployment-verify's YAML subset reader, else a line scan for the keys it needs),
// and .github/workflows/*.yml (as text). A file neither can read is `unknown`, never a gap.
// Whether the telemetry MCP tool answers is the agent's check, not this script's: it cannot call a tool.
// It never blocks: exit 0 with any number of gaps, 2 on an error.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { atelierConfig, flagsEnabled } from "./config.mjs";
import { journalPath, markHandedIn, resetJournal } from "./journal.mjs";
import { COMPANION_SKILLS, isMain, makeTester, parseArgs, skillDir, unresolvedCompanions } from "./lib.mjs";
import { markPreflight, reportTelemetry } from "./telemetry.mjs";

function deploymentVerifyModule(file) {
	return import(pathToFileURL(join(skillDir("deployment-verify", "testing", "DEPLOYMENT_VERIFY_DIR"), "scripts", file)).href);
}

// Each check returns { name, ok, value, cannot }: `cannot` is what this run cannot prove when the check is a gap.

// `providers: []` is an answer someone gave (the repo has no flag system), not missing setup.
export const DECLARED_NONE = "none (release.yml declares no provider)";
const isDecided = (c) => c?.name === "flag-provider" && c.value === DECLARED_NONE;

export function flagCheck({ present, config = null, error = null }) {
	const name = "flag-provider";
	if (!present) return { name, ok: false, value: "none (no .agents/aw/release.yml)", cannot: "a human flips the flag; post-merge rollout not testable" };
	// A flag contract with no `env` loads `production` (merge-gate.mjs, tick.mjs): without it, the merge gate refuses every flagged change.
	if (/no environment "production"/.test(error ?? "")) {
		return { name, ok: false, value: "release.yml has no production environment", cannot: "the merge gate refuses every flag contract until release.yml has production (deploy: { detect: manual } when nothing is hosted)" };
	}
	if (error) return { name, ok: false, value: `release.yml does not load: ${error}`, cannot: "post-merge rollout not testable until release.yml loads" };
	const providers = (config?.flags?.providers || []).map((p) => p?.name).filter(Boolean);
	// Only an explicit `providers: []` is a decision; a release.yml with no flags block was never asked.
	const declared = Array.isArray(config?.flags?.providers);
	if (!providers.length) return { name, ok: false, value: declared ? DECLARED_NONE : "none (release.yml has no flags.providers)", cannot: "a human flips the flag; post-merge rollout not testable" };
	return { name, ok: true, value: providers.join(", "), cannot: "" };
}

// `.agents/aw/merge.yml` → `protection: "<why this repo has no merge queue or required checks>"`. A decision someone made
// (a user-owned repo cannot have a merge queue; a required-checks rule would block the release job's own push), so it is
// never a gap: the row shows it on every run, and setup prints it as DECIDED so nobody re-proposes the queue.
export function mergeProtectionCheck(config) {
	const name = "merge-protection";
	if (!config) return { name, ok: true, value: "not declared (no .agents/aw/merge.yml)", cannot: "" };
	if (config.unknown) return { name, ok: true, value: `unknown (could not parse merge.yml: ${config.unknown})`, cannot: "" };
	const why = typeof config.protection === "string" ? config.protection.trim() : "";
	if (!why) return { name, ok: true, value: "not declared (merge.yml has no protection:)", cannot: "" };
	return { name, ok: true, value: `declared: ${why}`, cannot: "", decided: `${why} (declared in .agents/aw/merge.yml; do not propose a merge queue or required checks unless it changes)` };
}

export function telemetryCheck(config) {
	const name = "telemetry";
	if (!config) return { name, ok: false, value: "none (no .agents/aw/verify/telemetry/verify.yml)", cannot: "telemetry: criteria are unprovable" };
	if (config.unknown) return { name, ok: true, value: `unknown (could not parse the telemetry witness config: ${config.unknown})`, cannot: "" };
	if (config.error) return { name, ok: false, value: `the telemetry witness config does not parse: ${config.error}`, cannot: "telemetry: criteria are unprovable" };
	if (!config.backend || config.backend === "none") return { name, ok: false, backend: "none", value: "backend: none", cannot: "telemetry: criteria are unprovable" };
	const tool = config.mcp_server ? `${config.backend} (${config.mcp_server})` : config.backend;
	return { name, ok: true, backend: config.backend, value: `${tool} — the agent confirms its tool is callable`, cannot: "" };
}

// A sign-in strategy per environment; `none` is a valid answer (no login needed), a missing one is not.
export function signInCheck(config, envs = ["local", "preview"]) {
	const name = "sign-in";
	if (!config) return { name, ok: false, value: "none (no .agents/aw/environments.yml)", cannot: "signed-in UI criteria are unprovable — run /aw-verify setup" };
	if (config.unknown) return { name, ok: true, value: `unknown (could not parse environments.yml: ${config.unknown})`, cannot: "" };
	if (config.error) return { name, ok: false, value: `environments.yml does not parse: ${config.error}`, cannot: "signed-in UI criteria are unprovable" };
	const found = envs.map((e) => [e, config.environments?.[e]?.auth?.strategy]);
	const missing = found.filter(([e, s]) => config.environments?.[e] && !s).map(([e]) => e);
	const have = found.filter(([, s]) => s).map(([e, s]) => `${e}: ${s}`);
	if (!have.length) return { name, ok: false, value: "no auth.strategy for local or preview", cannot: "signed-in UI criteria are unprovable" };
	if (missing.length) return { name, ok: false, value: `${have.join(", ")}; ${missing.join(", ")}: no auth.strategy`, cannot: `signed-in UI criteria are unprovable on ${missing.join(", ")}` };
	return { name, ok: true, value: have.join(", "), cannot: "" };
}

// Does CI run on a draft PR? A workflow triggered by pull_request(_target) that guards on the draft flag,
// or that only listens for ready_for_review, skips drafts. Read as text: workflows use YAML block scalars.
export function draftGuarded(text) {
	if (!/^\s*(on:|"on":|'on':)/m.test(text) || !/\bpull_request(_target)?\b/.test(text)) return null;
	const guard = /pull_request\.draft\s*(==\s*false|!=\s*true)|!\s*github\.event\.pull_request\.draft/.test(text);
	const types = text.match(/\bpull_request(?:_target)?\s*:\s*\n?\s*types\s*:\s*\[([^\]]*)\]/);
	const onlyReady = !!types && /ready_for_review/.test(types[1]) && !/\b(opened|synchronize|reopened)\b/.test(types[1]);
	return guard || onlyReady;
}

export function ciDraftCheck(workflows) {
	const name = "ci-on-draft";
	const pr = workflows.map((w) => ({ ...w, guarded: draftGuarded(w.text) })).filter((w) => w.guarded !== null);
	if (!pr.length) return { name, ok: true, value: "unknown (no pull_request workflow)", cannot: "" };
	const skip = pr.filter((w) => w.guarded).map((w) => w.file);
	if (!skip.length) return { name, ok: true, value: `yes (${pr.length} pull_request workflow${pr.length === 1 ? "" : "s"})`, cannot: "" };
	return {
		name,
		ok: false,
		value: `no — ${skip.length} of ${pr.length} skip drafts (${skip.join(", ")})`,
		cannot: "CI evidence on a draft; Ready must undraft (notifies reviewers), or hold under --keep-draft",
	};
}

// Does any workflow run CI on a PR's commits? A trigger on pull_request(_target), push, or merge_group counts;
// a repo with none (a Homebrew tap, a docs repo) reports no checks on every PR, and that is not a CI failure.
export const CI_EVENTS = new Set(["pull_request", "pull_request_target", "push", "merge_group"]);

// The events a workflow's top-level `on:` names: inline (`on: push`, `on: [push, pull_request]`, `on: {push: …}`)
// or as the block's first-level keys. Never the rest of the file, where a step's `git push` or a
// `docker/build-push-action` would read as a trigger.
export function workflowTriggers(text) {
	const lines = String(text).split(/\r?\n/);
	const at = lines.findIndex((l) => /^(on|"on"|'on')\s*:/.test(l));
	if (at < 0) return [];
	const inline = lines[at].replace(/^(on|"on"|'on')\s*:/, "").replace(/#.*$/, "").trim();
	const words = (t) => t.replace(/^-\s*/, "").replace(/\s*:.*$/, "").replace(/^["']|["']$/g, "");
	if (inline) {
		const top = inline.startsWith("{") ? inline.slice(1).replace(/\{[^{}]*\}|\[[^[\]]*\]/g, "") : inline;
		return top.replace(/[[\]{}]/g, " ").split(/,/).map((w) => words(w.trim())).filter(Boolean);
	}
	const block = [];
	for (const l of lines.slice(at + 1)) {
		if (!l.trim() || l.trim().startsWith("#")) continue;
		if (/^\S/.test(l)) break;
		block.push(l);
	}
	if (!block.length) return [];
	const indent = Math.min(...block.map((l) => l.match(/^\s*/)[0].length));
	return block.filter((l) => l.match(/^\s*/)[0].length === indent).map((l) => words(l.trim()));
}

export function ciCheck(workflows) {
	const name = "ci";
	const ci = workflows.filter((w) => workflowTriggers(w.text).some((e) => CI_EVENTS.has(e))).map((w) => w.file);
	if (ci.length) return { name, ok: true, value: `yes (${ci.length} workflow${ci.length === 1 ? "" : "s"} on pull_request or push)`, cannot: "" };
	return { name, ok: false, value: "none (no workflow runs on pull_request or push)", cannot: "CI evidence: Ready and the merge gate take \"no checks reported\" as no CI instead of holding" };
}

export function readWorkflows(repo) {
	const wfDir = join(repo, ".github", "workflows");
	return existsSync(wfDir)
		? readdirSync(wfDir)
				.filter((f) => /\.ya?ml$/.test(f))
				.map((f) => ({ file: f, text: readFileSync(join(wfDir, f), "utf8") }))
		: [];
}

/** True when the repo at `repo` has a workflow that runs CI on a PR; state.mjs and merge-gate.mjs read it before taking "no checks reported" as no CI. */
export const repoHasCi = (repo) => ciCheck(readWorkflows(repo)).ok;

// Is `dir` a clone of the PR's repository? A no-CI verdict read from any other directory says nothing about the PR's repo.
export function repoMatchesPr(dir, prUrl) {
	const pr = String(prUrl ?? "").match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\//);
	if (!pr) return false;
	let origin = "";
	try {
		origin = execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return false;
	}
	const o = origin.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(\.git)?\/?$/);
	return !!o && o[1].toLowerCase() === pr[1].toLowerCase() && o[2].toLowerCase() === pr[2].toLowerCase();
}

// `.agents/aw/preflight.yml` → `accept: { <check>: "<why the repo lives without it>" }`. Only a known check with a
// non-empty reason is accepted; anything else is ignored, so a typo never hides a gap.
export const PREFLIGHT_FILE = join(".agents", "aw", "preflight.yml");
export const CHECK_NAMES = ["flag-provider", "telemetry", "sign-in", "ci-on-draft", "ci"];

export function acceptedGaps(config) {
	const out = {};
	for (const [k, v] of Object.entries(config?.accept ?? {})) {
		const why = typeof v === "string" ? v.trim() : "";
		if (CHECK_NAMES.includes(k) && why) out[k] = why;
	}
	return out;
}

// A gap the repo accepted is not counted, but it is named on the line, so an agent still sees it and its table row.
export function summarize(checks, accepted = {}) {
	const missing = checks.filter((c) => !c.ok).map((c) => c.name);
	const gaps = missing.filter((n) => !accepted[n]);
	const took = missing.filter((n) => accepted[n]);
	let line = gaps.length ? `PREFLIGHT: limited — ${gaps.length} gap${gaps.length === 1 ? "" : "s"} (${gaps.join(", ")})` : "PREFLIGHT: ok — 0 gaps";
	if (took.length) line += `; ${took.length} accepted (${took.join(", ")})`;
	return { gaps, accepted: took, line };
}

export function table(checks, accepted = {}) {
	const status = (c) => (c.ok ? "ok" : accepted[c.name] ? "accepted" : "gap");
	const value = (c) => (!c.ok && accepted[c.name] ? `${c.value} — accepted: ${accepted[c.name]}` : c.value);
	return [
		"| Capability | Status | Value | This run cannot prove |",
		"| --- | --- | --- | --- |",
		...checks.map((c) => `| ${c.name} | ${status(c)} | ${value(c).replace(/\|/g, "\\|")} | ${c.cannot || "—"} |`),
	].join("\n");
}

// `/atelier setup` (SKILL.md § `setup`): which skill fixes each gap. The agent makes the calls; this only decides them.
// aw-verify runs first: deployment-verify's setup reads the telemetry.yml it writes.
export const PROFILE = join(".agents", "aw", "observability-profile.md");
// Where measurable's setup wrote the profile before it moved beside the other .agents/aw files; still counts as present.
export const LEGACY_PROFILE = join("memory", "observability-profile", "INDEX.md");
export const hasProfile = (repo) => existsSync(join(repo, PROFILE)) || existsSync(join(repo, LEGACY_PROFILE));

// `pipeline: false` = release.yml has no `pipeline:` block (absent file included); Deliver reads that block.
export const TRACKER = join(".agents", "aw", "tracker.yml");

// An observability profile maps traces and metrics; a repo whose telemetry.yml reads process logs (or none) has neither,
// so measurable's setup is not offered until it emits OpenTelemetry. No telemetry.yml yet: aw-verify setup decides first.
const NO_OTEL = new Set(["logs", "none"]);
export const noOtel = (checks) => NO_OTEL.has(checks.find((c) => c.name === "telemetry")?.backend);

// Does the repo's default branch require an approving review before a merge? A person's job when it does: atelier never
// approves a PR, and never merges around the rule. `required` is true | false | null (could not read: say nothing).
export function reviewRequirement(protection, rules) {
	const counts = [];
	const prot = protection?.required_pull_request_reviews;
	if (prot) counts.push(Number(prot.required_approving_review_count ?? 0));
	for (const r of Array.isArray(rules) ? rules : []) if (r?.type === "pull_request") counts.push(Number(r.parameters?.required_approving_review_count ?? 0));
	if (counts.length) return { required: counts.some((n) => n > 0), count: Math.max(...counts) };
	return protection === null && rules === null ? { required: null, count: 0 } : { required: false, count: 0 };
}

// The merge step of `/atelier setup`: it only reports, and writes nothing. No required review → atelier merges itself once the
// merge gate passes and Build's review held; a required one is the only routine reason a person is needed.
export function mergeStep(req) {
	if (!req || req.required === null) return null;
	if (req.required) return { kind: "manual", name: "merge", fix: `the default branch requires ${req.count} approving review(s): atelier holds the merge for a person (it never approves or bypasses); add an auto-approval check under approval.wait_for in .agents/aw/merge.yml to let it wait for one` };
	return { kind: "decided", name: "merge", note: "no review is required on the default branch: atelier merges by itself once the merge gate passes (green CI, proof, contract) and Build's review converged; it holds only for a person where SKILL.md § When a person is needed says so" };
}

// Reads the default branch's protection and rulesets through gh; any failure is null (unknown), never a guess.
export function readProtection(repo) {
	const run = (args) => {
		try {
			return JSON.parse(execFileSync("gh", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }));
		} catch {
			return null;
		}
	};
	const branch = run(["repo", "view", "--json", "defaultBranchRef,nameWithOwner"]);
	if (!branch?.nameWithOwner || !branch.defaultBranchRef?.name) return null;
	const base = `repos/${branch.nameWithOwner}`;
	return { protection: run(["api", `${base}/branches/${branch.defaultBranchRef.name}/protection`]), rules: run(["api", `${base}/rules/branches/${branch.defaultBranchRef.name}`]) };
}

export function readReviewRequirement(repo) {
	const p = readProtection(repo);
	return p ? reviewRequirement(p.protection, p.rules) : { required: null, count: 0 };
}

export function setupPlan(checks, { profile = true, pipeline = true, tracker = true, accepted = {}, review = null } = {}) {
	// An accepted gap is the repo's answer, like providers: []; setup never re-asks it.
	const gap = new Set(checks.filter((c) => !c.ok && !isDecided(c) && !accepted[c.name]).map((c) => c.name));
	const steps = checks.filter(isDecided).map(() => ({
		kind: "decided",
		name: "flag-provider",
		note: "release.yml declares providers: [], so a human flips flags; add a provider there to let /deployment-verify step them",
	}));
	for (const c of checks) if (c.decided) steps.push({ kind: "decided", name: c.name, note: c.decided });
	const awVerifyFixes = ["sign-in", "telemetry"].filter((n) => gap.has(n));
	if (awVerifyFixes.length) steps.push({ kind: "skill", call: 'Skill("aw-verify", "setup")', fixes: awVerifyFixes });
	const deployFixes = [...(gap.has("flag-provider") ? ["flag-provider"] : []), ...(pipeline ? [] : ["pipeline (no release.yml pipeline:)"])];
	if (deployFixes.length) steps.push({ kind: "skill", call: 'Skill("deployment-verify", "setup")', fixes: deployFixes });
	if (!profile && noOtel(checks)) {
		const backend = checks.find((c) => c.name === "telemetry").backend;
		steps.push({ kind: "decided", name: "observability-profile", note: `telemetry witness backend: ${backend} — no OpenTelemetry to profile; run /measurable setup once the app emits traces or metrics` });
	} else if (!profile) steps.push({ kind: "skill", call: 'Skill("measurable", "setup")', fixes: [`observability-profile (no ${PROFILE})`] });
	if (!tracker) steps.push({ kind: "skill", call: 'Skill("ticket", "setup")', fixes: [`tracker (no ${TRACKER})`] });
	if (gap.has("ci")) {
		steps.push({ kind: "manual", name: "ci", fix: `no workflow runs on pull_request or push — add one, or accept it in ${PREFLIGHT_FILE} (accept: { ci: "<why>" })` });
	}
	const ci = checks.find((c) => c.name === "ci-on-draft" && !c.ok && !accepted[c.name]);
	if (ci) {
		steps.push({
			kind: "manual",
			name: "ci-on-draft",
			fix: `${ci.value} — remove the draft guard, or list opened, synchronize, reopened in the pull_request types; until then Ready undrafts to get CI`,
		});
	}
	const merge = mergeStep(review);
	if (merge) steps.push(merge);
	return steps;
}

export function planLines(steps) {
	const line = { skill: (s) => `SETUP: ${s.call} — fixes ${s.fixes.join(", ")}`, manual: (s) => `MANUAL: ${s.name} — ${s.fix}`, decided: (s) => `DECIDED: ${s.name} — ${s.note}` };
	const lines = steps.map((s) => line[s.kind](s));
	return steps.some((s) => s.kind !== "decided") ? lines : ["SETUP: nothing to delegate", ...lines];
}

// A release.yml the reader cannot parse is not judged here: the flag-provider row already reports it.
// release.json wins when present, as in deployment-verify's loadConfig.
async function hasPipeline(repo) {
	const json = join(repo, ".agents", "aw", "release.json");
	if (existsSync(json)) {
		try {
			return !!JSON.parse(readFileSync(json, "utf8")).pipeline;
		} catch {
			return true;
		}
	}
	const release = await readYaml(join(repo, ".agents", "aw", "release.yml"));
	return !!release?.unknown || !!release?.pipeline;
}

export const PIPELINE_MANUAL = "MANUAL: pipeline — release.yml has no pipeline: block, so Deliver cannot read main's CI; re-run /deployment-verify setup and name the workflow";

// Before/after of the preflight checks only: the profile is reported by measurable's own setup, and a missing
// pipeline: block by the PIPELINE_MANUAL line, so neither is counted here.
// What setup writes that no preflight row reads: shown as rows and named after the count, never counted in it.
const SETUP_FILES = { pipeline: "release.yml pipeline:", profile: "observability profile", tracker: "tracker.yml" };

export async function setupState(repo) {
	return { pipeline: await hasPipeline(repo), profile: hasProfile(repo), tracker: existsSync(join(repo, TRACKER)) };
}

export function compareTable(before, after, { was: wasFiles = null, now: nowFiles = null } = {}) {
	const was = Object.fromEntries(before.map((c) => [c.name, c]));
	const now = Object.fromEntries(after.map((c) => [c.name, c]));
	const names = [...new Set([...before.map((c) => c.name), ...after.map((c) => c.name)])];
	const cell = (c) => (!c ? "—" : c.ok ? "ok" : "gap");
	const rows = names.map((n) => `| ${n} | ${cell(was[n])} | ${cell(now[n])} | ${(now[n]?.value ?? "").replace(/\|/g, "\\|")} |`);
	const fixed = names.filter((n) => was[n] && !was[n].ok && now[n]?.ok);
	const remaining = names.filter((n) => now[n] && !now[n].ok).map((n) => (isDecided(now[n]) ? `${n}: declared none` : n));
	let line = `SETUP: ${fixed.length} fixed, ${remaining.length} remaining${remaining.length ? ` (${remaining.join(", ")})` : ""}`;
	if (nowFiles) {
		const has = (v) => (v === undefined || v === null ? "—" : v ? "present" : "missing");
		const moot = noOtel(after) && nowFiles.profile === false;
		const files = Object.entries(SETUP_FILES)
			.filter(([k]) => k in nowFiles && !(k === "profile" && moot))
			.map(([k, label]) => ({ label, was: wasFiles?.[k], now: nowFiles[k] }));
		rows.push(...files.map((f) => `| ${f.label} | ${has(f.was)} | ${has(f.now)} | — |`));
		const notes = files.map((f) => (f.now ? (f.was === false ? `${f.label} added` : null) : `${f.label} missing`)).filter(Boolean);
		if (notes.length) line += `; ${notes.join(", ")}`;
	}
	return { text: ["| Capability | Before | After | Value now |", "| --- | --- | --- | --- |", ...rows].join("\n"), line };
}

const scalar = (v) => String(v ?? "").replace(/\s+#.*$/, "").trim().replace(/^(['"])(.*)\1$/, "$2");

// The keys preflight needs, read line by line from valid YAML the subset parser rejects (escaped strings,
// block scalars): top-level `backend:` / `mcp_server:` (and the same two under `config:` of a verify/<name>/verify.yml
// manifest, returned as `config`), and `environments.<env>.auth.strategy`.
export function scanYaml(text) {
	const out = {};
	let inConfig = false;
	let configIndent = -1;
	let envIndent = -1;
	let inEnvs = false;
	let env = null;
	let authIndent = -1;
	let authChild = -1;
	let blockIndent = -1;
	for (const raw of String(text).split("\n")) {
		if (!raw.trim() || /^\s*#/.test(raw)) continue;
		const indent = raw.length - raw.trimStart().length;
		if (blockIndent >= 0 && indent > blockIndent) continue; // inside a `|` or `>` block scalar
		blockIndent = /:\s*[|>][-+0-9]*\s*(#.*)?$/.test(raw) ? indent : -1;
		const m = raw.trim().match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
		if (!m) continue;
		const [, key, rest] = m;
		if (indent === 0) {
			inEnvs = key === "environments";
			inConfig = key === "config";
			configIndent = -1;
			env = null;
			if (key === "backend" || key === "mcp_server") out[key] = scalar(rest);
			continue;
		}
		if (inConfig) {
			if (configIndent < 0) configIndent = indent;
			if (indent === configIndent && (key === "backend" || key === "mcp_server")) (out.config ??= {})[key] = scalar(rest);
			continue;
		}
		if (!inEnvs) continue;
		if (envIndent < 0) envIndent = indent;
		if (indent === envIndent) {
			env = key;
			authIndent = -1;
			out.environments ??= {};
			out.environments[env] = {};
			continue;
		}
		if (!env) continue;
		if (authIndent >= 0 && indent <= authIndent) authIndent = -1;
		if (key === "auth") {
			const flow = rest.match(/strategy:\s*([^,}\s]+)/);
			out.environments[env].auth = flow ? { strategy: scalar(flow[1]) } : {};
			if (!flow) authIndent = indent;
			authChild = -1;
		} else if (authIndent >= 0 && key === "strategy" && out.environments[env].auth && !("strategy" in out.environments[env].auth)) {
			// Only auth's own first-level strategy: a deeper `strategy:` (e.g. under refresh) is not the sign-in strategy.
			if (indent === authChild || authChild < 0) out.environments[env].auth.strategy = scalar(rest);
		}
		if (authIndent >= 0 && indent > authIndent && authChild < 0) authChild = indent;
	}
	return out;
}

async function readYaml(path) {
	if (!existsSync(path)) return null;
	const text = readFileSync(path, "utf8");
	const { parseYaml } = await deploymentVerifyModule("yaml-lite.mjs");
	try {
		return parseYaml(text) || {};
	} catch (e) {
		// A subset-parser miss on valid YAML is not a gap: scan for the keys, else report unknown.
		const scanned = scanYaml(text);
		return Object.keys(scanned).length ? scanned : { unknown: String(e.message).slice(0, 160) };
	}
}

// A built-in witness's settings: `telemetry.yml`, or `config` of verify/telemetry/verify.yml once the repo moved it there
// (aw-verify's rules/custom-verify.md § Built-in drivers and aliases). The verify/ file wins when both exist.
async function readWitnessConfig(aw, name) {
	for (const p of [join(aw, "verify", name, "verify.yml"), join(aw, "verify", `${name}.yml`)]) {
		if (!existsSync(p)) continue;
		const doc = await readYaml(p);
		return doc?.unknown ? doc : (doc?.config ?? {});
	}
	return readYaml(join(aw, `${name}.yml`));
}

export async function gather(repo) {
	const aw = join(repo, ".agents", "aw");
	const present = existsSync(join(aw, "release.yml")) || existsSync(join(aw, "release.json"));
	let flag = { present };
	if (present) {
		const { loadConfig } = await deploymentVerifyModule("tick.mjs");
		try {
			flag = { present, config: loadConfig("production", { cwd: repo }) };
		} catch (e) {
			flag = { present, error: e.message };
		}
	}
	const workflows = readWorkflows(repo);
	// A repo without feature flags (stages.merge.flags: false) has no flag provider to miss.
	const flags = await flagsEnabled(repo).catch(() => true);
	return [...(flags ? [flagCheck(flag)] : []), telemetryCheck(await readWitnessConfig(aw, "telemetry")), signInCheck(await readYaml(join(aw, "environments.yml"))), ciDraftCheck(workflows), ciCheck(workflows), mergeProtectionCheck(await readYaml(join(aw, "merge.yml")))];
}

// `.agents/aw/atelier.yml` `preflight.accept` when that file exists, else the legacy preflight.yml.
export async function readAccepted(repo) {
	const cfg = await atelierConfig(repo);
	return acceptedGaps(cfg ? cfg.preflight : await readYaml(join(repo, PREFLIGHT_FILE)));
}

async function selfTest() {
	const { t, done } = makeTester("preflight");
	t("no release.yml → a gap that says a human flips the flag", !flagCheck({ present: false }).ok && /human flips/.test(flagCheck({ present: false }).cannot));
	t("providers: [] → a gap", !flagCheck({ present: true, config: { flags: { providers: [] } } }).ok);
	t("rollout: pr → ok: a follow-up PR flips the flag", flagCheck({ present: true, config: { flags: { providers: [{ name: "registry", rollout: "pr", flip: "src/flags.ts" }] } } }).ok);
	const noFlags = flagCheck({ present: true, config: { environments: { production: {} } } });
	t("✗ no flags block is not a declared none: setup delegates it", noFlags.value === "none (release.yml has no flags.providers)" && planLines(setupPlan([noFlags])).some((l) => /deployment-verify.*flag-provider/.test(l)), noFlags.value);
	t("a declared provider → ok", flagCheck({ present: true, config: { flags: { providers: [{ name: "launchdarkly" }] } } }).value === "launchdarkly");
	t("a release.yml that does not load → a gap naming the error", /does not load: boom/.test(flagCheck({ present: true, error: "boom" }).value));
	t("no telemetry witness config → a gap", !telemetryCheck(null).ok);
	t("backend none → a gap", !telemetryCheck({ backend: "none" }).ok);
	t("a dash0-mcp backend → ok, the tool check left to the agent", telemetryCheck({ backend: "dash0-mcp" }).ok && /agent confirms/.test(telemetryCheck({ backend: "dash0-mcp" }).value));
	t("no environments.yml → a gap", !signInCheck(null).ok);
	t("auth.strategy none counts as answered", signInCheck({ environments: { local: { auth: { strategy: "none" } } } }).ok);
	t("an environment with no strategy → a gap naming it", /preview: no auth\.strategy/.test(signInCheck({ environments: { local: { auth: { strategy: "storage-state" } }, preview: { url: "x" } } }).value));
	const wf = (body) => `name: ci\non:\n${body}\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          pnpm test\n`;
	t("✗ a plain pull_request workflow runs on drafts", draftGuarded(wf("  pull_request:")) === false);
	t("✓ an if: draft == false guard skips drafts", draftGuarded(`${wf("  pull_request:")}    if: github.event.pull_request.draft == false\n`) === true);
	t("✓ a !github.event.pull_request.draft guard skips drafts", draftGuarded(`${wf("  pull_request:")}    if: \${{ !github.event.pull_request.draft }}\n`) === true);
	t("a draft == true condition is not a skip-drafts guard", draftGuarded(`${wf("  pull_request:")}    if: github.event.pull_request.draft == true\n`) === false);
	t("✓ types: [ready_for_review] alone skips drafts", draftGuarded(wf("  pull_request:\n    types: [ready_for_review]")) === true);
	t("types with synchronize still runs on drafts", draftGuarded(wf("  pull_request:\n    types: [opened, synchronize, ready_for_review]")) === false);
	t("a push-only workflow is not a PR workflow", draftGuarded("on:\n  push:\n    branches: [main]\n") === null);
	const ci = ciDraftCheck([
		{ file: "ci.yml", text: `${wf("  pull_request:")}    if: github.event.pull_request.draft == false\n` },
		{ file: "lint.yml", text: wf("  pull_request:") },
	]);
	t("one guarded workflow of two → ci-on-draft gap naming it", !ci.ok && /1 of 2 skip drafts \(ci\.yml\)/.test(ci.value) && /undraft/.test(ci.cannot), ci.value);
	t("no workflows → not a gap", ciDraftCheck([]).ok);
	const all = [flagCheck({ present: false }), telemetryCheck({ backend: "dash0-mcp" }), signInCheck({ environments: { local: { auth: { strategy: "none" } } } }), ci];
	t("the summary line counts and names the gaps", summarize(all).line === "PREFLIGHT: limited — 2 gaps (flag-provider, ci-on-draft)", summarize(all).line);
	t("no gaps → ok", summarize([telemetryCheck({ backend: "logs" })]).line === "PREFLIGHT: ok — 0 gaps");
	const mp = mergeProtectionCheck({ protection: "user-owned repo: no merge queue; required checks would block the release push" });
	t("✓ a declared protection: is shown, never a gap", mp.ok && /^declared: user-owned repo/.test(mp.value) && summarize([mp]).line === "PREFLIGHT: ok — 0 gaps", mp.value);
	t("setup: a declared protection prints one DECIDED line and delegates nothing", planLines(setupPlan([mp])).join(" / ").startsWith("SETUP: nothing to delegate / DECIDED: merge-protection — user-owned repo") && !planLines(setupPlan([mp])).some((l) => /^SETUP: Skill/.test(l)), planLines(setupPlan([mp])).join(" / "));
	t("✗ no merge.yml, an empty or non-string protection: is not declared (and not a gap)", [null, {}, { protection: "  " }, { protection: true }].every((c) => { const k = mergeProtectionCheck(c); return k.ok && !k.decided && /^not declared/.test(k.value); }));
	t("an unparsable merge.yml is unknown, not a gap", mergeProtectionCheck({ unknown: "bad" }).ok && /^unknown/.test(mergeProtectionCheck({ unknown: "bad" }).value));
	// Constructs from a real repo's valid .agents/aw files that the yaml-lite subset parser rejects.
	const telemetryYml = [
		"version: 1", "backend: dash0-mcp  # the witness", "environments:", "  local: { namespace: lorekit }", "web:", "  event_patterns:",
		"    - \"track\\\\(\\\\{\\\\s*name:\\\\s*['\\\"]([^'\\\"]+)\"", "ingest_wait_seconds: 45",
	].join("\n");
	t("✓ an escaped regex in double quotes still yields the backend", telemetryCheck(scanYaml(telemetryYml)).ok && scanYaml(telemetryYml).backend === "dash0-mcp", JSON.stringify(scanYaml(telemetryYml)));
	const envYml = [
		"version: 1", "environments:", "  local:", "    url: http://localhost:3000", "    auth:", "      strategy: storage-state", "      refresh:",
		"        command: |", "          set -a", "          strategy: not-this-one", "        timeout_seconds: 120", "  preview:", "    url:", "      from: pr-deployment",
		"    auth:", "      # comment", "      refresh:", "        strategy: nested-not-this", "      strategy: 'storage-state'", "  ci:", "    auth: { strategy: none }",
	].join("\n");
	const sc = scanYaml(envYml);
	t("✓ a command: | block scalar does not hide auth.strategy", signInCheck(sc).ok && sc.environments.local.auth.strategy === "storage-state" && sc.environments.preview.auth.strategy === "storage-state"
		&& sc.environments.ci.auth.strategy === "none", JSON.stringify(sc));
	t("✗ an environment with no auth is still a gap after a scan", !signInCheck(scanYaml("environments:\n  local:\n    url: x\n  preview:\n    url: y")).ok);
	const tmp = mkdtempSync(join(tmpdir(), "atelier-preflight-"));
	try {
		mkdirSync(join(tmp, ".agents", "aw"), { recursive: true });
		writeFileSync(join(tmp, ".agents", "aw", "telemetry.yml"), telemetryYml);
		writeFileSync(join(tmp, ".agents", "aw", "environments.yml"), envYml);
		const got = await gather(tmp);
		const by = Object.fromEntries(got.map((c) => [c.name, c]));
		t("gather: files yaml-lite rejects are read by the scan, not reported as gaps", by.telemetry.ok && by["sign-in"].ok && summarize(got).gaps.join() === "flag-provider,ci", summarize(got).line);
		// The directory format: the same settings under config: of verify/telemetry/verify.yml answer the same, and win over a legacy file.
		rmSync(join(tmp, ".agents", "aw", "telemetry.yml"));
		mkdirSync(join(tmp, ".agents", "aw", "verify", "telemetry"), { recursive: true });
		writeFileSync(join(tmp, ".agents", "aw", "verify", "telemetry", "verify.yml"), "version: 1\ndriver: telemetry\nconfig:\n  backend: logs\n");
		const moved = Object.fromEntries((await gather(tmp)).map((c) => [c.name, c]));
		t("gather: a telemetry witness in verify/telemetry/verify.yml is read like telemetry.yml", moved.telemetry.ok && /logs/.test(moved.telemetry.value), JSON.stringify(moved.telemetry));
		writeFileSync(join(tmp, ".agents", "aw", "telemetry.yml"), "backend: none\n");
		t("gather: the verify/ file wins over a legacy telemetry.yml", (await gather(tmp)).find((c) => c.name === "telemetry").value === moved.telemetry.value);
		// A manifest yaml-lite rejects is scanned for config.backend, so `backend: none` is a gap there as it is in the legacy file.
		const rejected = (backend) => `version: 1\ndriver: telemetry\nconfig:\n  backend: ${backend}\n  event_patterns:\n    - "track\\\\(\\\\s*['\\"]([^'\\"]+)"\n`;
		writeFileSync(join(tmp, ".agents", "aw", "verify", "telemetry", "verify.yml"), rejected("none"));
		const scannedNone = (await gather(tmp)).find((c) => c.name === "telemetry");
		t("gather: backend: none in a manifest yaml-lite rejects is a gap, not unknown", !scannedNone.ok && scannedNone.backend === "none", JSON.stringify(scannedNone));
		writeFileSync(join(tmp, ".agents", "aw", "verify", "telemetry", "verify.yml"), rejected("dash0-mcp"));
		t("gather: a rejected manifest with a backend reads ok", (await gather(tmp)).find((c) => c.name === "telemetry").ok);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	t("✓ a pull_request or push workflow is CI", ciCheck([{ file: "ci.yml", text: wf("  pull_request:") }]).ok && ciCheck([{ file: "b.yml", text: "on: [push]\njobs: {}\n" }]).ok);
	const noCi = ciCheck([{ file: "release.yml", text: "on:\n  workflow_dispatch:\njobs: {}\n" }]);
	const release = "on:\n  workflow_dispatch:\njobs:\n  r:\n    steps:\n      - run: git push origin HEAD\n      - uses: docker/build-push-action@v5\n";
	t("✓ a column-0 comment inside the on: block does not end it", ciCheck([{ file: "ci.yml", text: 'on:\n# PRs touching src\n  pull_request:\n    paths: ["src/**"]\n' }]).ok);
	t("✗ a manual workflow whose steps git push or build-push is not CI", !ciCheck([{ file: "release.yml", text: release }]).ok);
	t("✓ on: {push: …} inline and a quoted 'on' are CI; workflow_dispatch inline is not", ciCheck([{ file: "a.yml", text: "on: {push: {branches: [main]}}\n" }]).ok && ciCheck([{ file: "b.yml", text: '"on":\n  pull_request:\n' }]).ok && !ciCheck([{ file: "c.yml", text: "on: workflow_dispatch\n" }]).ok);
	const clone = mkdtempSync(join(tmpdir(), "pf-origin-"));
	execFileSync("git", ["init", "-q", clone]);
	execFileSync("git", ["-C", clone, "remote", "add", "origin", "git@github.com:Acme/Tap.git"]);
	t("repoMatchesPr: the clone's origin is the PR's repo (ssh, any case); another repo or no git is not", repoMatchesPr(clone, "https://github.com/acme/tap/pull/3") && !repoMatchesPr(clone, "https://github.com/acme/web/pull/3") && !repoMatchesPr(tmpdir(), "https://github.com/acme/tap/pull/3"));
	rmSync(clone, { recursive: true, force: true });
	t("✗ no workflow, or only a manual one, is a ci gap that says no checks is not a failure", !ciCheck([]).ok && !noCi.ok && /no checks reported/.test(noCi.cannot), noCi.value);
	const acc = acceptedGaps({ accept: { "flag-provider": "no flag system; a human flips flags", "sign-in": "  ", telemtry: "typo", ci: 3 } });
	t("accept: only a known check with a non-empty reason counts", JSON.stringify(Object.keys(acc)) === '["flag-provider"]', JSON.stringify(acc));
	const mixed = [flagCheck({ present: false }), telemetryCheck(null), ciCheck([])];
	const sm = summarize(mixed, acc);
	t("an accepted gap leaves the count and is named after it", sm.line === "PREFLIGHT: limited — 2 gaps (telemetry, ci); 1 accepted (flag-provider)" && sm.gaps.join() === "telemetry,ci" && sm.accepted.join() === "flag-provider", sm.line);
	t("every gap accepted reads ok", summarize([flagCheck({ present: false })], acc).line === "PREFLIGHT: ok — 0 gaps; 1 accepted (flag-provider)");
	t("the table marks an accepted row and shows its reason", table(mixed, acc).includes("| flag-provider | accepted | none (no .agents/aw/release.yml) — accepted: no flag system; a human flips flags |"));
	const accRepo = mkdtempSync(join(tmpdir(), "pf-accept-"));
	mkdirSync(join(accRepo, ".agents", "aw"), { recursive: true });
	writeFileSync(join(accRepo, PREFLIGHT_FILE), 'accept:\n  ci: "no CI here"\n');
	t("accept: the legacy preflight.yml is read when there is no atelier.yml", JSON.stringify(await readAccepted(accRepo)) === '{"ci":"no CI here"}');
	writeFileSync(join(accRepo, ".agents", "aw", "atelier.yml"), 'version: 1\npreflight:\n  accept:\n    flag-provider: "a person flips flags"\n');
	t("accept: atelier.yml preflight.accept wins over preflight.yml", JSON.stringify(await readAccepted(accRepo)) === '{"flag-provider":"a person flips flags"}');
	writeFileSync(join(accRepo, ".agents", "aw", "atelier.yml"), 'version: 1\npreflight:\n  accept:\n    telemtry: "typo"\n');
	let accThrew = "";
	try { await readAccepted(accRepo); } catch (e) { accThrew = e.message; }
	t("✗ accept: a typo in atelier.yml is an error, not an ignored key", /preflight\.accept\.telemtry/.test(accThrew), accThrew);
	rmSync(accRepo, { recursive: true, force: true });
	t("setup never re-asks an accepted gap", !planLines(setupPlan([flagCheck({ present: false })], { accepted: acc })).some((l) => /deployment-verify/.test(l)));
	t("a file nothing can read is unknown, not a gap", telemetryCheck({ unknown: "boom" }).ok && /unknown/.test(signInCheck({ unknown: "boom" }).value) && signInCheck({ unknown: "boom" }).ok);
	t("the table escapes pipes", table([{ name: "x", ok: false, value: "a|b", cannot: "c" }]).includes("a\\|b"));
	const bare = [flagCheck({ present: false }), telemetryCheck(null), signInCheck(null), ciDraftCheck([])];
	const plan = planLines(setupPlan(bare, { profile: false }));
	t("setup: sign-in and telemetry go to one aw-verify setup, before deployment-verify", plan[0] === 'SETUP: Skill("aw-verify", "setup") — fixes sign-in, telemetry' && /deployment-verify.*flag-provider/.test(plan[1]), plan.join(" / "));
	t("setup: a missing tracker.yml adds ticket setup, last", planLines(setupPlan(bare, { tracker: false })).at(-1) === 'SETUP: Skill("ticket", "setup") — fixes tracker (no .agents/aw/tracker.yml)');
	t("setup: a missing profile adds measurable setup; a present one does not", plan.some((l) => /measurable/.test(l)) && !planLines(setupPlan(bare)).some((l) => /measurable/.test(l)));
	const logs = [telemetryCheck({ backend: "logs" })];
	t("setup: a logs backend decides the profile instead of calling measurable", planLines(setupPlan(logs, { profile: false })).join() === "SETUP: nothing to delegate,DECIDED: observability-profile — telemetry witness backend: logs — no OpenTelemetry to profile; run /measurable setup once the app emits traces or metrics" && planLines(setupPlan([telemetryCheck({ backend: "dash0-mcp" })], { profile: false })).some((l) => /measurable/.test(l)));
	t("compare: a logs backend shows no missing profile", !/observability profile/.test(compareTable(logs, logs, { was: { profile: false }, now: { profile: false } }).text + compareTable(logs, logs, { was: { profile: false }, now: { profile: false } }).line));
	const manual = planLines(setupPlan([ci]));
	t("setup: ci-on-draft is one manual line naming the workflow", manual.length === 1 && /^MANUAL: ci-on-draft — no — 1 of 2 skip drafts \(ci\.yml\)/.test(manual[0]), manual.join(" / "));
	t("setup: a provider but no pipeline: block still calls deployment-verify setup", planLines(setupPlan([flagCheck({ present: true, config: { flags: { providers: [{ name: "posthog" }] } } })], { pipeline: false })).join() === 'SETUP: Skill("deployment-verify", "setup") — fixes pipeline (no release.yml pipeline:)');
	const noPipe = mkdtempSync(join(tmpdir(), "atelier-preflight-"));
	try {
		mkdirSync(join(noPipe, ".agents", "aw"), { recursive: true });
		writeFileSync(join(noPipe, ".agents", "aw", "release.yml"), "environments:\n  production:\n    url: x\n");
		const before = await hasPipeline(noPipe);
		writeFileSync(join(noPipe, ".agents", "aw", "release.yml"), "environments:\n  production:\n    url: x\npipeline:\n  workflow: CI\n");
		t("compare: a release.yml without pipeline: is reported, one with it is not", before === false && (await hasPipeline(noPipe)) === true && /^MANUAL: pipeline — /.test(PIPELINE_MANUAL));
		writeFileSync(join(noPipe, ".agents", "aw", "release.json"), JSON.stringify({ environments: {} }));
		t("a release.json wins over release.yml, as loadConfig reads it", (await hasPipeline(noPipe)) === false);
	} finally {
		rmSync(noPipe, { recursive: true, force: true });
	}
	const noRev = { required: false, count: 0 };
	t("merge: no protection and no rules → no review required", JSON.stringify(reviewRequirement({}, [])) === JSON.stringify(noRev));
	t("merge: branch protection with an approving review → required", reviewRequirement({ required_pull_request_reviews: { required_approving_review_count: 1 } }, []).required === true);
	t("merge: a ruleset's pull_request rule counts too", reviewRequirement(null, [{ type: "pull_request", parameters: { required_approving_review_count: 2 } }]).count === 2);
	t("merge: zero required approvals is not a required review", reviewRequirement({ required_pull_request_reviews: { required_approving_review_count: 0 } }, []).required === false);
	t("merge: unreadable (both null) is unknown, never a guess", reviewRequirement(null, null).required === null && mergeStep(reviewRequirement(null, null)) === null);
	t("merge: no required review is DECIDED auto-merge", /^DECIDED: merge — no review is required/.test(planLines(setupPlan([], { review: noRev })).at(-1)));
	const mergeManual = planLines(setupPlan([], { review: { required: true, count: 1 } })).at(-1);
	t("merge: a required review is one MANUAL line that never bypasses", /^MANUAL: merge — .*requires 1 approving review.*never approves or bypasses/.test(mergeManual), mergeManual);
	t("setup: no gaps and a profile → nothing to delegate", planLines(setupPlan([telemetryCheck({ backend: "logs" })])).join() === "SETUP: nothing to delegate");
	const declared = flagCheck({ present: true, config: { flags: { providers: [] } } });
	const decidedPlan = planLines(setupPlan([declared]));
	t("✗ providers: [] is not sent back to deployment-verify setup on every run", !decidedPlan.some((l) => /^SETUP: Skill/.test(l)) && decidedPlan[0] === "SETUP: nothing to delegate" && /^DECIDED: flag-provider — /.test(decidedPlan[1]), decidedPlan.join(" / "));
	const withFiles = compareTable([declared], [declared], { was: { pipeline: false, profile: false }, now: { pipeline: true, profile: false } });
	t("compare: setup files are rows and named after the count, not counted", withFiles.line === "SETUP: 0 fixed, 1 remaining (flag-provider: declared none); release.yml pipeline: added, observability profile missing" && withFiles.text.includes("| release.yml pipeline: | missing | present | — |"), withFiles.line);
	const profRepo = mkdtempSync(join(tmpdir(), "pf-profile-"));
	const noProfile = !hasProfile(profRepo);
	mkdirSync(join(profRepo, "memory", "observability-profile"), { recursive: true });
	writeFileSync(join(profRepo, LEGACY_PROFILE), "# Observability Profile\n");
	const legacyCounts = hasProfile(profRepo);
	rmSync(join(profRepo, "memory"), { recursive: true });
	mkdirSync(join(profRepo, ".agents", "aw"), { recursive: true });
	writeFileSync(join(profRepo, PROFILE), "# Observability Profile\n");
	t("profile: .agents/aw/observability-profile.md and the legacy memory/ path both count; neither is missing", noProfile && legacyCounts && hasProfile(profRepo));
	rmSync(profRepo, { recursive: true, force: true });
	t("compare: a declared-none provider is named as such", compareTable([flagCheck({ present: false })], [declared]).line === "SETUP: 0 fixed, 1 remaining (flag-provider: declared none)");
	const noProd = flagCheck({ present: true, error: 'release.yml has no environment "production"' });
	t("✓ a release.yml with no production environment names the merge-gate consequence", noProd.value === "release.yml has no production environment" && /merge gate refuses/.test(noProd.cannot) && planLines(setupPlan([noProd])).some((l) => /deployment-verify.*flag-provider/.test(l)), noProd.value);
	const cmp = compareTable(bare, [flagCheck({ present: false }), telemetryCheck({ backend: "logs" }), signInCheck(null), ciDraftCheck([])]);
	t("compare: counts fixed and names the remaining gaps", cmp.line === "SETUP: 1 fixed, 2 remaining (flag-provider, sign-in)", cmp.line);
	t("compare: one row per capability with before and after", cmp.text.includes("| telemetry | gap | ok |") && cmp.text.startsWith("| Capability | Before | After |"), cmp.text);

	// A companion skill this run cannot find (the actual MODULE_NOT_FOUND failure cause 6 names) blocks
	// loudly before any gap table or trace — never a silent soft gap an agent could shrug off as `Degraded:`.
	// An isolated copy with no `skills/` ancestor and no env override proves it: every candidate
	// `skillDir` tries (checkout-relative, ~/.claude/skills, ~/.agents/skills) genuinely misses.
	{
		const isolated = mkdtempSync(join(tmpdir(), "atelier-preflight-isolated-"));
		const targetRepo = mkdtempSync(join(tmpdir(), "atelier-preflight-target-"));
		try {
			const scriptsDir = join(isolated, "scripts");
			mkdirSync(scriptsDir, { recursive: true });
			for (const f of ["lib.mjs", "preflight.mjs", "telemetry.mjs", "friction.mjs", "journal.mjs", "config.mjs", "usage.mjs"]) {
				writeFileSync(join(scriptsDir, f), readFileSync(join(dirname(fileURLToPath(import.meta.url)), f)));
			}
			let threw = null;
			try {
				execFileSync(process.execPath, [join(scriptsDir, "preflight.mjs"), "--repo", targetRepo], {
					encoding: "utf8", env: { PATH: process.env.PATH, HOME: mkdtempSync(join(tmpdir(), "atelier-preflight-home-")) },
				});
			} catch (e) {
				threw = e;
			}
			t("✗ a copy with no skills/ siblings and no HOME install blocks before the gap table, naming every companion",
				threw?.status === 2 && new RegExp(`PREFLIGHT: blocked — cannot resolve ${Object.keys(COMPANION_SKILLS).length} companion skills`).test(threw.stderr) && /aw:/.test(threw.stderr) && /ticket:/.test(threw.stderr), threw?.stderr);
			t("✓ session preflight resolves companions and the CLI adopts its PR, binds the journal, and advances to Ready", (() => {
				try {
					const runDir = join(targetRepo, "run");
					const env = { ...process.env, ATELIER_RUN_DIR: runDir, ATELIER_TELEMETRY: "off", ATELIER_SMOKE: "1" };
					const out = execFileSync(process.execPath, ["preflight.mjs", "--repo", targetRepo, "--from-session"], {
						encoding: "utf8", cwd: dirname(fileURLToPath(import.meta.url)),
						env,
					});
					const driver = join(dirname(fileURLToPath(import.meta.url)), "atelier.mjs");
					const pr = "https://github.com/acme/ui/pull/42";
					const opts = { encoding: "utf8", cwd: targetRepo, env: { ...env, PATH: "" } };
					const adopted = execFileSync(process.execPath, [driver, "state", "--record", "--stage", "build", "--decision", "skipped", "--from-session", "--pr", pr, "--head", "a1"], { ...opts, input: "" });
					const stateFile = join(targetRepo, "state.md");
					writeFileSync(stateFile, adopted);
					const next = execFileSync(process.execPath, [driver, "next", "--head", "a1", "--body-file", stateFile], opts);
					const journal = JSON.parse(readFileSync(journalPath(runDir), "utf8"));
					return /^PREFLIGHT: (ok|limited)/m.test(out) && journal.fromSession === true && journal.handedIn === pr && /adopted from session/.test(adopted) && /^NEXT: ready/m.test(next);
				} catch (e) {
					console.error(e.stderr || e.message);
					return false;
				}
			})());
		} finally {
			rmSync(isolated, { recursive: true, force: true });
			rmSync(targetRepo, { recursive: true, force: true });
		}
	}
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	const startNs = BigInt(Date.now()) * 1_000_000n;
	try {
		// Fails loudly, before any gap table or trace: a run that cannot find `aw`, `ticket`,
		// `create-pr`, `prepare`, `review-loop`, `aw-verify`, or `deployment-verify` has nothing to
		// delegate to, so every stage after this one would either crash on MODULE_NOT_FOUND or —
		// the actual failure this guards (cause 6, adherence fix plan) — tempt the agent into
		// improvising a raw call instead. `--setup` and `--compare` skip this: setup's own job is
		// fixing exactly this kind of gap, and compare only reads an earlier run's saved checks.
		if (!a.setup && typeof a.compare !== "string") {
			const missing = unresolvedCompanions();
			if (missing.length) {
				console.error(`PREFLIGHT: blocked — cannot resolve ${missing.length} companion skill${missing.length === 1 ? "" : "s"} atelier delegates to: ${missing.map((m) => m.name).join(", ")}`);
				for (const m of missing) console.error(`  ${m.name}: ${m.error}`);
				console.error("Fix the install (the skill is missing, or set its *_DIR env var) before running /atelier again; nothing was recorded.");
				process.exit(2);
			}
		}
		const repo = typeof a.repo === "string" ? a.repo : process.cwd();
		const checks = await gather(repo);
		const accepted = await readAccepted(repo);
		const { gaps, accepted: took, line } = summarize(checks, accepted);
		// Setup modes start no trace: they are not a run.
		if (a.setup) {
			const files = await setupState(repo);
			const steps = setupPlan(checks, { ...files, accepted, review: readReviewRequirement(repo) });
			if (a.json) console.log(JSON.stringify({ checks, gaps, steps, files }, null, 2));
			else console.log([table(checks, accepted), line, ...planLines(steps)].join("\n"));
			return;
		}
		if (typeof a.compare === "string") {
			const before = JSON.parse(readFileSync(a.compare, "utf8"));
			const files = await setupState(repo);
			const { text, line: setupLine } = compareTable(before.checks, checks, { was: before.files, now: files });
			console.log([text, line, setupLine, ...(files.pipeline ? [] : [PIPELINE_MANUAL])].join("\n"));
			return;
		}
		reportTelemetry();
		if (a.json) console.log(JSON.stringify({ checks, gaps, accepted }, null, 2));
		else console.log(table(checks, accepted));
		console.log(line);
		// `--pr` (`/atelier <pr-url>`) keeps the journal a resume after compaction depends on and records the
		// PR as handed in, so its existing-PR skip is flagged, not refused; no `--pr` is a new run, so reset
		// it, or startedAt and builtPrs stay pinned to the first run a long-lived checkout ever did.
		if (typeof a.pr === "string" && a.pr) markHandedIn(journalPath(), a.pr);
		else resetJournal(journalPath(), { fromSession: !!a["from-session"] });
		await markPreflight({
			startNs, status: gaps.length ? "limited" : "ok", gaps, accepted: took,
			pr: typeof a.pr === "string" ? a.pr : null, model: typeof a.model === "string" ? a.model : null,
			ticket: typeof a.ticket === "string" ? a.ticket : null, task: typeof a.task === "string" ? a.task : null, lookupPr: true, cwd: repo,
		});
	} catch (e) {
		console.error(`preflight: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
