// core.mjs — the decisions behind atelier-guard, shared by the Claude Code hooks (guard.mjs) and
// the Amp plugin (../index.ts). Each host wraps these functions in its own event shapes (Claude's
// hookSpecificOutput, Amp's PluginAPI tool.call/agent.start/agent.end results); what a command
// does, whether to deny it, what context to inject, and when to block a stop live here once.
//
// Env: ATELIER_GUARD_THREADS_FIXTURE=open|clear|error   stub the thread lookup (tests, both hosts)
//      ATELIER_GUARD_CWD_REPO_FIXTURE=<owner/repo>|""   stub resolveCwdRepo (tests, both hosts; "" means unresolved)

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const WEEK_MS = 7 * 24 * 3600 * 1000;

export const RULE = "Atelier rule: Ready runs prepare, which applies and resolves review threads; never record Ready proceed with open threads — hold with Needs you: <thread links> for a thread only a human can answer. The merge gate refuses open threads too.";

// The merge-gate guard (dash0hq/dash0#31309: gh pr merge ran, enqueuing the PR, before merge-gate.mjs was
// ever invoked; a later refusal was then overridden on the agent's own authority because the user had said
// "ship it"). A merge is denied until a real (non-early, non-contract-only) merge-gate.mjs call has printed
// MERGE_GATE: pass in this session; "ship it" and similar never substitute for that, and a refusal is never
// a cue to merge anyway — it names what to run, which is never gh pr merge or the merge queue.
export const GATE_RULE = "Atelier rule: nothing merges or enters the merge queue until node merge-gate.mjs --pr <pr> has printed MERGE_GATE: pass in this session, on the live head. \"Ship it\" never skips or overrides this gate or a refused Verify stage — run the stages the gate's how-to names first (often /aw-verify), then merge once it passes. A gate refusal is reported as blocked with its reason, never worked around with a manual check or merged anyway.";

// The drift guard: a session that opens a PR and then stops (or keeps going on its own judgment)
// without ever recording a stage has left the PR with no atelier state — Build, Ready, and Merge
// are findable only in that recorded history, so a reviewer (or the next /atelier run) sees nothing.
export const DRIFT_RULE = "Atelier rule: every stage (Build, Ready, Merge) is recorded with state.mjs --record before the run moves on or stops; a run that opens a PR and then stops without recording anything has left the PR with no atelier state.";
export const DRIFT_MIN_TOOL_CALLS = 4;

// ─────────────── Session markers: one JSON file per session/thread id ───────────────

export const safeId = (id) => String(id || "").replace(/[^A-Za-z0-9_.-]/g, "_");
export const markerPath = (dir, id) => join(dir, `${safeId(id)}.json`);

export function readMarker(dir, id) {
	if (!id) return null;
	try {
		return JSON.parse(readFileSync(markerPath(dir, id), "utf8"));
	} catch {
		return null;
	}
}

export function writeMarker(dir, id, data) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(markerPath(dir, id), JSON.stringify(data));
	for (const f of readdirSync(dir)) {
		const p = join(dir, f);
		try {
			if (f.endsWith(".json") && Date.now() - statSync(p).mtimeMs > WEEK_MS) rmSync(p, { force: true });
		} catch {}
	}
}

// Start (or refresh) a session's marker: called once a prompt or a Skill call shows /atelier runs
// in this session/thread. Carries forward anything already recorded (a resumed thread). The stop-block count resets
// only on `resetStops` (a human prompt), never on the agent's own re-entry through the atelier skill.
export function startSession(dir, id, pr, { fromSession = false, review = false, noDeliver = false, resetStops = false } = {}) {
	const prev = readMarker(dir, id) ?? {};
	const marker = {
		...prev,
		fromSession,
		review,
		noDeliver,
		createPrDelegated: false,
		pr: pr ?? prev.pr ?? null,
		startedAt: prev.startedAt ?? new Date().toISOString(),
		proceeded: !!prev.proceeded,
		stopBlocked: false,
		recordedStages: prev.recordedStages ?? [],
		toolCalls: prev.toolCalls ?? 0,
		driftBlocked: prev.driftBlocked ?? false,
		gatePassedFor: prev.gatePassedFor ?? null,
		awDelegated: prev.awDelegated ?? false,
		escalatedAt: null,
		askPendingFor: prev.askPendingFor ?? null,
		stageBlocks: resetStops ? {} : (prev.stageBlocks ?? {}),
		stageCache: null,
	};
	writeMarker(dir, id, marker);
	return marker;
}

// A Skill tool call this session observed (Claude's PreToolUse on `Skill` only — Amp never fires
// this event for the Skill tool, so this is called from guard.mjs alone, never from index.ts).
// Once `aw` has run, Build has been delegated for the rest of the session; nothing clears the flag,
// since a Build that already delegated does not un-delegate because a later tool call happens.
export function noteSkillCall(marker, skillName) {
	if (/^(?:[\w-]+:)?create-pr$/.test(String(skillName || ""))) return { ...marker, createPrDelegated: true };
	if (!isAwSkill(skillName) || marker.awDelegated) return marker;
	return { ...marker, awDelegated: true };
}

// ─────────────── Reading a command / a prompt ───────────────

// The PR a text names: a pull URL, a REST `repos/o/r/pulls/n` path, or null. Deliberately strict (never a
// bare number): this also reads a `gh pr create` result's output and other free tool text, where a bare
// number is just as likely to be unrelated (a line count, an issue number in a message) as a PR.
export function prFrom(text) {
	const s = String(text || "");
	const url = s.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/);
	if (url) return url[0];
	const rest = s.match(/repos\/([\w.-]+)\/([\w.-]+)\/pulls\/(\d+)/);
	return rest ? `https://github.com/${rest[1]}/${rest[2]}/pull/${rest[3]}` : null;
}

// A bare PR number, matched only where a known command shape marks it as the PR argument — never from
// free text. This codebase's own documented commands take a bare number here just as often as a URL
// (SKILL.md's `<pr-url|#n>`, merge-gate.mjs's `--pr <n|url>`, `gh pr merge <n>`), and prepare's own
// ci-ran.mjs/threads.mjs already resolve a bare number against cwd's origin, so it is exactly as usable
// as a URL for this guard's own lookups, which already assume cwd is the right checkout.
function bareNumberFrom(text) {
	const s = String(text || "");
	let m = s.match(/--pr[\s=]+#?(\d+)\b/);
	if (m) return m[1];
	m = s.match(/\bgh\s+pr\s+(?:merge|view|ready|edit|close)\s+#?(\d+)\b/);
	if (m) return m[1];
	m = s.match(/(?:^|\s)#(\d+)\b/);
	return m ? m[1] : null;
}

// The PR a shell command targets: a full URL/REST path (`prFrom`) when it names one, else the bare number
// its own shape marks as the PR argument. Used wherever a command's own PR reference decides something —
// never for parsing a tool's free-text output (that stays `prFrom` alone, strict).
export function prTarget(text) {
	return prFrom(text) ?? bareNumberFrom(text);
}

// The PR an /atelier prompt (or a Skill tool call's own args, which carry no "/atelier" prefix) names:
// a full URL (`prFrom`), or a bare number only when it is the *whole* remaining text — `/atelier 42`,
// `/atelier #42`, or args of just `42` — the exact `<pr-url|#n>` form SKILL.md documents, never a number
// appearing anywhere inside a free-text request, which is not a PR reference at all.
export function prFromPrompt(text) {
	const s = String(text || "");
	const full = prFrom(s);
	if (full) return full;
	const m = s.match(/^\s*(?:\/atelier(?::atelier)?\s+)?#?(\d+)\s*$/);
	return m ? m[1] : null;
}

// The identity of either form `prTarget`/`gatePassedFor` can hold: a full URL carries its own owner/repo
// and number, a bare number carries only a number (it names no repo — the same thing already true of a
// bare `gh pr merge <n>` or `--pr <n>`, which only means something against the session's own checkout).
// `{ repo, number }`, `repo` null when the ref carried none; `number` null when the ref is unparseable.
function prIdentityOf(ref) {
	const s = String(ref || "");
	const url = s.match(/\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/);
	if (url) return { repo: url[1], number: url[2] };
	const bare = s.match(/^#?(\d+)$/);
	return { repo: null, number: bare ? bare[1] : null };
}

// Two PR references name the same PR: never on a differing number, and never when both carry a repo and
// the repos differ. A bare number on either side names no repo, so it is read as the session's own repo —
// the reviewer's finding was that comparing numbers alone let PR #41 in one repo pass for PR #41 in
// another; full URLs for two different repos must never be read as the same PR just because the numbers match.
function samePr(a, b) {
	const ia = prIdentityOf(a);
	const ib = prIdentityOf(b);
	if (!ia.number || !ib.number || ia.number !== ib.number) return false;
	if (ia.repo && ib.repo && ia.repo !== ib.repo) return false;
	return true;
}

// The repository this process's cwd is actually checked out from — the same source prepare's own
// ci-ran.mjs/threads.mjs already use (their prRef) to resolve a bare PR number against. Best-effort: no
// git, no origin, or a remote this doesn't parse as GitHub → null, which qualifyBareNumber below reads as
// "cannot resolve it" and falls back to `samePr`'s existing no-repo-known behavior (the same fails-open
// posture every other lookup in this guard already has).
export function resolveCwdRepo(run = (args) => execFileSync("git", args, { encoding: "utf8" })) {
	const fx = process.env.ATELIER_GUARD_CWD_REPO_FIXTURE;
	if (fx !== undefined) return fx || null;
	try {
		const url = run(["remote", "get-url", "origin"]).trim();
		const m = url.replace(/\.git$/, "").match(/[/:]([\w.-]+\/[\w.-]+)$/);
		return m ? m[1] : null;
	} catch {
		return null;
	}
}

// A bare PR number carries no repo of its own ([`prIdentityOf`](#) above), which let a gate pass recorded
// for one repo's PR #41 still match a merge of a *different* repo's PR #41 whenever either reference was
// bare — the review finding that followed the repo-aware `samePr` fix. This resolves the bare number
// against the repo this process's cwd is actually checked out from (`resolveCwdRepo`) and promotes it to
// the same full-URL shape a URL reference already carries, so `samePr` compares two real identities instead
// of falling back to its no-repo-known rule. A reference that is not a bare number, or whose repo cannot be
// resolved, is returned unchanged — the existing bare-number behavior, not a new gap.
function qualifyBareNumber(ref) {
	const s = String(ref || "");
	if (!/^#?\d+$/.test(s)) return ref;
	const repo = resolveCwdRepo();
	if (!repo) return ref;
	return `https://github.com/${repo}/pull/${s.replace(/^#/, "")}`;
}

// What a Bash/shell command does that the guard denies: "merge", "ready-proceed", or null.
// A Merge proceed record is written after the merge, so it is never classified.
export function classify(command) {
	const c = String(command || "");
	if (/\bgh\s+pr\s+merge\b/.test(c)) return "merge";
	if (/\bgh\s+api\b/.test(c) && /\/pulls\/\d+\/merge\b/.test(c) && /(-X|--method)[\s=]*PUT\b/i.test(c)) return "merge";
	if (/state\.mjs\b/.test(c) && /--record\b/.test(c) && /--stage[\s=]+["']?ready\b/.test(c) && /--decision[\s=]+["']?proceed\b/.test(c)) return "ready-proceed";
	if (/\bgit\b/.test(c) && (/--no-verify\b/.test(c) || /core\.hooksPath\s*=/.test(c))) return "hook-bypass";
	if (/intent\.mjs\b/.test(c) && /--reseal\b/.test(c)) return "reseal";
	return null;
}

// The sealed contract's lines between the region markers (a whole PR body or just the region), keyed so two
// versions can be compared: a criterion by its AC id, a labelled line (Done when, Door, Covers …) by its label.
// The seal and its Bound hash change on every reseal, so they are not content.
function contractLines(text) {
	const lines = String(text).split("\n");
	const open = lines.findIndex((l) => l.trim() === "<!-- intent:v1 -->");
	const close = lines.findIndex((l, i) => i > open && l.trim() === "<!-- /intent -->");
	const map = new Map();
	for (const raw of lines.slice(open + 1, close === -1 ? undefined : close)) {
		const line = raw.trim();
		if (!line || /^(?:Sealed|Bound):/i.test(line)) continue;
		let key = line.match(/^- (?:\[[ xX]\] )?(AC-\d+)\b/)?.[1] ?? line.match(/^([A-Za-z][\w -]*?):/)?.[1] ?? line;
		for (let n = 2; map.has(key); n++) key = `${key.replace(/#\d+$/, "")}#${n}`;
		map.set(key, line);
	}
	return map;
}

// The part of two long lines that differs, with a little context, so a reader does not diff 400 characters by eye.
function changedPart(was, now) {
	if (was.length + now.length <= 280) return { was, now };
	let a = 0;
	while (a < was.length && a < now.length && was[a] === now[a]) a++;
	let b = 0;
	while (b < was.length - a && b < now.length - a && was[was.length - 1 - b] === now[now.length - 1 - b]) b++;
	const from = Math.max(0, was.lastIndexOf(" ", Math.max(0, a - 30)) + 1);
	const to = (s) => { const e = Math.min(s.length, s.length - b + 30); const sp = s.indexOf(" ", e); return sp === -1 ? s.length : sp; };
	const cut = (s, end) => `${from > 0 ? "…" : ""}${s.slice(from, end)}${end < s.length ? "…" : ""}`;
	return { was: cut(was, to(was)), now: cut(now, to(now)) };
}

// What a reseal changes, in the order a person weighs it: removed, changed, added; unchanged lines are only counted.
export function contractChanges(wasText, nowText) {
	const was = contractLines(wasText);
	const now = contractLines(nowText);
	const removed = [...was].filter(([k]) => !now.has(k)).map(([key, line]) => ({ key, line }));
	const added = [...now].filter(([k]) => !was.has(k)).map(([key, line]) => ({ key, line }));
	const changed = [...now].filter(([k, l]) => was.has(k) && was.get(k) !== l).map(([key, line]) => ({ key, ...changedPart(was.get(key), line) }));
	const unchanged = [...now].filter(([k, l]) => /^AC-\d+$/.test(k) && was.get(k) === l).length;
	return { removed, changed, added, unchanged };
}

// The seal of a region, computed as intent.mjs's sealOf does (the Done line plus each row without its checkbox).
// The guard uses it to check that the --was file really is the contract the proposal replaces; a test pins parity.
const SEAL_ROW = /^- (?:\[[ xX]\] )?(AC-\d+)\s+\[([a-z]+):([^\]]*)\](?:\{([^}]*)\})?\s+(.*?)\s+—\s+proof:\s*(\S+)(?:\s+([^`\s]+))?(?:\s+`([^`]+)`)?\s*$/;
export function sealOfRegion(text) {
	const lines = String(text).split("\n").map((l) => l.trim());
	const open = lines.indexOf("<!-- intent:v1 -->");
	const close = lines.findIndex((l, i) => i > open && l === "<!-- /intent -->");
	if (open === -1 || close === -1) return null;
	let done = null;
	const rows = [];
	for (const line of lines.slice(open + 1, close)) {
		if (/^Done when:/i.test(line)) {
			done = line.replace(/^Done when:/i, "").trim();
			continue;
		}
		const m = line.match(SEAL_ROW);
		if (!m) continue;
		const [, id, kind, target, owned, statement, proof, witness, command] = m;
		const own = (owned ?? "").split(",").map((x) => x.trim()).filter((x) => x && x !== "none");
		rows.push(`${id} [${kind}:${target.trim()}]{${own.join(",")}} ${statement} — ${proof}${proof === "custom" && witness ? ` ${witness}` : ""}${command ? ` ${command.trim()}` : ""}`);
	}
	return done === null ? null : createHash("sha256").update([done, ...rows].join("\n")).digest("hex").slice(0, 12);
}

// The text a person reads before approving: the behavior they accept and why it is needed, in product terms,
// then the exact contract edits as supporting detail.
export function resealSummary({ behavior, reason, wasText, nowText, file, was, script }) {
	const c = contractChanges(wasText, nowText);
	const label = (k) => k.replace(/#\d+$/, "");
	const indent = (s) => `    ${s}`;
	const parts = [`What changes: ${behavior}`, "", `Why it is needed: ${reason}`, ""];
	const counts = `${c.added.length} added, ${c.changed.length} changed, ${c.removed.length} removed; ${c.unchanged} criteria unchanged`;
	parts.push(c.added.length + c.changed.length + c.removed.length ? `Exact contract edits (${counts}):` : "Exact contract edits: none; only the seal is re-stamped.", "");
	for (const r of c.removed) parts.push(`- Removed ${label(r.key)}`, indent(r.line), "");
	for (const r of c.changed) parts.push(`~ Changed ${label(r.key)}`, indent(`was: ${r.was}`), indent(`now: ${r.now}`), "");
	for (const r of c.added) parts.push(`+ Added ${label(r.key)}`, indent(r.line), "");
	parts.push(`Runs: node ${script}`, `Replaces the sealed contract in ${file}; the previous contract was read from ${was}.`, "This approves this reseal only. Proof, review, CI, and the merge gate still apply.");
	const head = behavior.length > 70 ? `${behavior.slice(0, 67).trimEnd()}…` : behavior;
	return { title: `Approve: ${head}`, message: parts.join("\n") };
}

// Only a standalone invocation with literal paths can be shown for approval: shell expansion or
// another command could change what gets sealed after the person reads the dialog. The command must
// also say what behavior changes (--behavior), why it is needed (--reason), and name the contract it replaces (--was).
// --behavior and --reason are product terms (what a user sees, what was wrong), never criterion IDs: a person
// approves a behavior change, not an edit to a list.
const RESEAL_FLAGS = ["--seal", "--reseal", "--after-build", "--body-file", "--repo-dir", "--was", "--behavior", "--reason"];
const RESEAL_VALUE_FLAGS = ["--body-file", "--repo-dir", "--was", "--behavior", "--reason"];
const RESEAL_PATH_FLAGS = ["--body-file", "--repo-dir", "--was"];
export function resealRequest(command) {
	if (/[\r\n]/.test(command)) return null;
	const literal = /(?:^|\s)('[^']*'|"[^"$`\\]*"|[A-Za-z0-9_./:@+,-]+)(?=\s|$)/g;
	const words = [...String(command || "").matchAll(literal)].map((m) => m[1]);
	if (String(command || "").replace(literal, "").trim()) return null;
	const args = words.map((w) => /^["']/.test(w) ? w.slice(1, -1) : w);
	if (!/^(?:\/[^\s]+\/)?node$/.test(args.shift() ?? "")) return null;
	const script = args.shift() ?? "";
	if (!/(?:^|\/)intent\.mjs$/.test(script)) return null;
	const flags = new Map();
	while (args.length) {
		const flag = args.shift();
		if (flags.has(flag) || !RESEAL_FLAGS.includes(flag)) return null;
		const value = RESEAL_VALUE_FLAGS.includes(flag) ? args.shift() : true;
		if (!value || (RESEAL_PATH_FLAGS.includes(flag) && !isAbsolute(value))) return null;
		flags.set(flag, value);
	}
	if (!["--seal", "--reseal", "--body-file", "--was", "--behavior", "--reason"].every((f) => flags.has(f))) return null;
	const file = flags.get("--body-file");
	const was = flags.get("--was");
	const behavior = flags.get("--behavior").trim();
	const reason = flags.get("--reason").trim();
	for (const text of [behavior, reason]) if (!text || text.length > 600 || /\bAC-\d+\b/i.test(text)) return null;
	try {
		const body = readFileSync(file, "utf8");
		const wasText = readFileSync(was, "utf8");
		if (!/^<!-- intent:v1 -->$/m.test(body) || !/^<!-- intent:v1 -->$/m.test(wasText)) return null;
		// The proposal is an edit of the sealed contract, so it still carries the old seal; the --was file must hash to it,
		// or the edit list would be a diff against whatever file the agent chose.
		const oldSeal = body.match(/^Sealed: ([0-9a-f]{12})$/m)?.[1];
		if (!oldSeal || sealOfRegion(wasText) !== oldSeal) return null;
		const { title, message } = resealSummary({ behavior, reason, wasText, nowText: body, file, was, script });
		// The file contents are part of what was approved: a change to either file while the dialog is open invalidates it.
		return { file, body, wasText, title, message };
	} catch {
		return null;
	}
}

// The real merge gate: a merge-gate.mjs call whose decision actually governs a merge. `--early` (right
// after Build, no CI read yet) and `--contract-only` (the decision log's fill) judge a different,
// incomplete question, so only a plain `--pr <n>` call's own verdict can unlock the merge guard below —
// the dash0hq/dash0#31309 failure ran `gh pr merge` with no real gate call at all in the session.
export function isRealGateCall(command) {
	const c = String(command || "");
	if (!/merge-gate\.mjs\b/.test(c)) return false;
	if (/--early\b/.test(c) || /--contract-only\b/.test(c)) return false;
	return true;
}

// The gate's own printed verdict: true on `MERGE_GATE: pass`, false on `MERGE_GATE: refuse`, null when
// neither line is there (a crash, truncated output, stderr only) — never read as a pass.
export function gateVerdict(outputText) {
	const m = String(outputText || "").match(/MERGE_GATE:\s*(pass|refuse)\b/);
	return m ? m[1] === "pass" : null;
}

// The stage a `state.mjs --record` command names (build|ready|merge|deliver), or null when the
// command is not a record call. Feeds the drift guard below: a session that recorded nothing at
// all, after opening a PR and doing real work, has drifted.
export function recordOf(command) {
	const c = String(command || "");
	if (!/(?:\bstate\.mjs\b|\batelier\.mjs["']?\s+state\b)/.test(c) || !/--record\b/.test(c)) return null;
	const flag = (name) => c.match(new RegExp(`--${name}[\\s=]+["']?([\\w.-]+)`))?.[1] ?? null;
	const hex = (v) => (/^[0-9a-f]{7,40}$/.test(v ?? "") ? v : null); // `--head "$HEAD"` is a variable, not a sha: no head named
	const stage = flag("stage");
	return stage ? { stage, decision: flag("decision"), head: hex(flag("head")) } : null;
}
export const stageOf = (command) => recordOf(command)?.stage ?? null;

// `gh pr create`, or the REST equivalent: a POST to the `pulls` collection endpoint (never a
// specific PR's own path, like `/pulls/41/merge` or `/pulls/41`, which the merge guard and the
// readMarker lookups already own). `gh api` defaults to GET, but defaults to POST the moment any
// `-f`/`-F`/`--field`/`--raw-field` body parameter is given (gh's own documented behavior) — exactly
// how `gh pr create` itself would be built from the REST API, with no `-X`/`--method` needed at all.
// A pr-reviewer finding on this guard: matching only the CLI subcommand left this symmetric to the
// pre-existing `/pulls/\d+/merge` gap `classify()` already had to learn to close (dash0hq/dash0#31309) —
// an agent (or an adversarial prompt) that routes around `gh pr create` via `gh api` would otherwise
// defeat `prCreateDecision` below, and also stay invisible to `noteBashResult`'s drift tracking,
// since both read this same function.
export function isGhPrCreate(command) {
	const c = String(command || "");
	if (/\bgh\s+pr\s+create\b/.test(c)) return true;
	if (!/\bgh\s+api\b/.test(c)) return false;
	if (!/\brepos\/[\w.-]+\/[\w.-]+\/pulls\b(?!\/)/.test(c)) return false;
	if (/(-X|--method)[\s=]*["']?post["']?\b/i.test(c)) return true;
	if (/(-X|--method)[\s=]*["']?(get|put|patch|delete)["']?\b/i.test(c)) return false;
	return /(^|\s)(-f|-F|--field|--raw-field)[\s=]/.test(c);
}
export const isAtelierPrompt = (p) => /(^|\s)\/atelier(?::atelier)?(\s|$)/i.test(String(p || "")) && !/^\s*\/atelier\s+setup\s*$/i.test(String(p || ""));
// A run's own scripts are the one signal both hosts see: Amp never fires an event for the `skill` tool, and a
// session can load atelier from a message that is not literally `/atelier` (the agent re-enters through
// Skill("atelier", "--from-session"), or the user types another case). A Bash call that writes the run's state (`state --init|--record|--upsert|--checkpoint|--next`) or a
// hand-back proves a run is under way; read-only calls (`gate`, `prove`, `state --fetch`) never do, since
// `/atelier review` makes them and must stay unguarded; `preflight.mjs` is not matched, since any repo can have a script of that name. `init`, `config`, `flow`, and `help` are setup, never a run.
export const isAtelierScriptCall = (command) => /\batelier\.mjs["']?\s+(?:state\s+(?:\S+\s+)*?--(?:init|record|upsert|checkpoint|next)\b|handback\b)/.test(String(command || ""));
export const isAtelierSkill = (k) => /^(?:[\w-]+:)?atelier$/.test(String(k || ""));
// `aw` is the dispatcher Build always delegates to (SKILL.md § Running a request step 3,
// rules/stages.md's Build row: `Skill("aw", "<request> <build suffix>")`). Used only by the
// gh-pr-create guard below — a session this plugin saw call `aw` has delegated Build; one that
// never did and then opens a PR by hand has not (adherence fix plan § 3, cause 1/3: hand-building
// instead of delegating, caught here before the PR even opens instead of only at drift/Stop time).
export const isAwSkill = (k) => /^(?:[\w-]+:)?aw$/.test(String(k || ""));

// Best-effort plain text out of a tool result, whatever shape the host hands back: a bare string
// (Amp's synthesize-style output), an object with stdout/output/text, or anything else stringified.
export function extractOutputText(raw) {
	if (raw == null) return "";
	if (typeof raw === "string") return raw;
	if (typeof raw === "object") {
		for (const k of ["stdout", "output", "text"]) {
			if (typeof raw[k] === "string") return raw[k];
		}
	}
	try {
		return JSON.stringify(raw);
	} catch {
		return "";
	}
}

// ─────────────── Drift tracking: did this session ever record a stage? ───────────────

// A Bash/shell command the guard observed running (PreToolUse / tool.call time): counts it, and
// remembers the stage when it was a state.mjs --record call.
export function noteBashCall(marker, command) {
	const rec = recordOf(command);
	const have = marker.recordedStages || [];
	return {
		...marker,
		toolCalls: (marker.toolCalls || 0) + 1,
		recordedStages: rec && !have.includes(rec.stage) ? [...have, rec.stage] : have,
	};
}

// A Bash/shell command's result (PostToolUse / tool.result time): a `gh pr create` that printed a
// PR URL sets the session's PR, so a hand-rolled PR still gets the drift guard below.
export function noteBashResult(marker, command, outputText) {
	if (!isGhPrCreate(command) || marker.pr) return marker;
	const pr = prFrom(outputText);
	return pr ? { ...marker, pr } : marker;
}

// A merge-gate.mjs result (PostToolUse / tool.result time): only a real gate call's own verdict moves
// the merge guard below, and a refusal re-locks it — so a later `gh pr merge` is still caught even after
// an earlier pass went stale (a new commit, a second refusal the session then argued past, dash0hq/dash0#31309).
// `state.mjs --next` printing `escalated`: the same hold already ran twice on this head, so the run ends
// with no stage run and nothing recorded. That stop is the rule working, never drift; a later `--next` that
// names a stage (the user's --retry, a new head) clears it again. The mark is the command count at that
// moment, so the exemption covers the stop itself and not a stage run by hand after it.
export function noteNextResult(marker, command, outputText) {
	const c = String(command || "");
	if (!/state\.mjs\b/.test(c) || !/--next\b/.test(c)) return marker;
	return { ...marker, escalatedAt: /^escalated\s*$/m.test(String(outputText || "")) ? (marker.toolCalls || 0) : null };
}

// An approval-wait.mjs result (PostToolUse / tool.result time). `APPROVAL_WAIT: ask` means the repo
// (`autonomy: ask`) or the run (`--stop-before merge`) leaves the start of the merge to a person. The gate
// has passed by then, so without this mark the merge guard below would allow `gh pr merge`. The mark names
// the PR the call was for, as a gate pass does. Only a later `approved` or `merged` line for that PR clears
// it (the user's `/atelier <pr> --merge` run prints one); `manual`, `pending`, `moved`, and unreadable
// output change nothing. The script's final line decides, so the last `APPROVAL_WAIT:` line is the one read.
export function isApprovalWaitCall(command) {
	const c = String(command || "");
	return /approval-wait\.mjs\b/.test(c) && !/--self-test\b/.test(c);
}

export function noteApprovalResult(marker, command, outputText) {
	if (!isApprovalWaitCall(command)) return marker;
	const state = [...String(outputText || "").matchAll(/^APPROVAL_WAIT:\s*([a-z]+)\b/gm)].at(-1)?.[1] ?? null;
	// A `--pr "$PR"` the guard cannot read still names the session's own PR; a call with no --pr names none.
	const named = prTarget(command) ?? (/--pr\b/.test(String(command)) ? marker.pr : null);
	const pr = named ? qualifyBareNumber(named) : null;
	if (state === "ask") return pr ? { ...marker, askPendingFor: pr } : marker;
	if ((state === "approved" || state === "merged") && marker.askPendingFor && pr && samePr(pr, qualifyBareNumber(marker.askPendingFor))) return { ...marker, askPendingFor: null };
	return marker;
}

// The pass is scoped to the exact PR the gate call named (`prFrom(command)`), never to the session as a
// whole: a session that checked PR A and then moves to PR B (a later /atelier <PR-B>) must not let PR B's
// merge ride on PR A's pass — a review of this guard caught exactly that gap before it shipped. A pass with
// no PR the command named (bare `gh merge-gate.mjs --pr <n>` text this function cannot parse) grants
// nothing, since there is no safe PR to credit it to; any refusal clears every prior pass outright, since a
// refusal is evidence something is wrong and a stale pass for another PR should not survive it either.
export function noteGateResult(marker, command, outputText) {
	if (!isRealGateCall(command)) return marker;
	const verdict = gateVerdict(outputText);
	if (verdict === null) return marker; // unreadable output is never a pass
	if (verdict === false) return { ...marker, gatePassedFor: null };
	const pr = prTarget(command);
	return pr ? { ...marker, gatePassedFor: qualifyBareNumber(pr) } : marker;
}

// ─────────────── Finding another skill's scripts (the prepare skill's threads.mjs / ci-ran.mjs) ───────────────

function skillScriptsDir(name, envVar) {
	const dirs = [process.env[envVar], join(homedir(), ".claude", "skills", name), join(homedir(), ".agents", "skills", name)].filter(Boolean);
	const hit = dirs.map((d) => join(d, "scripts")).find((p) => existsSync(p));
	return hit || null;
}

function scriptHref(name, envVar, file) {
	const dir = skillScriptsDir(name, envVar);
	if (!dir) return null;
	const p = join(dir, file);
	return existsSync(p) ? pathToFileURL(p).href : null;
}

export const FIXTURES = {
	open: { state: "open", head: "abc1234def5678", count: 1, reason: "1 unresolved at abc1234: cursor[bot] card.tsx:45" },
	clear: { state: "clear", head: "abc1234def5678", count: 0, reason: "every review thread resolved at abc1234 (1)" },
};

// threads.mjs's verdict for the PR, or null when it cannot be read (fail open).
export async function lookupThreads(pr) {
	const fx = process.env.ATELIER_GUARD_THREADS_FIXTURE;
	if (fx) return FIXTURES[fx] ?? null;
	if (!pr) return null;
	try {
		const href = scriptHref("prepare", "PREPARE_DIR", "threads.mjs");
		if (!href) return null;
		const { threadStatus } = await import(href);
		return threadStatus(pr);
	} catch {
		return null;
	}
}

export async function lookupCi(pr) {
	if (process.env.ATELIER_GUARD_THREADS_FIXTURE || !pr) return null;
	try {
		const href = scriptHref("prepare", "PREPARE_DIR", "ci-ran.mjs");
		if (!href) return null;
		const { ciStatus } = await import(href);
		return await ciStatus(pr);
	} catch {
		return null;
	}
}

// The PR's live head and its sticky comment's state, as state.mjs reads it: `{ head, state, next }`, where `next` is
// state.mjs's own next() on that head, so this hook never keeps a second stage machine. `state` is null when the
// PR has no atelier comment yet. Null overall when anything cannot be read (fail open).
const run = promisify(execFile);
const stdoutOf = async (file, args) => {
	try {
		return (await run(file, args, { timeout: 15000, maxBuffer: 4 << 20, env: process.env })).stdout;
	} catch {
		return null;
	}
};
const atelierScripts = () => {
	const dir = skillScriptsDir("atelier", "ATELIER_DIR");
	return dir && existsSync(join(dir, "atelier.mjs")) && existsSync(join(dir, "state.mjs")) ? dir : null;
};

export async function lookupStage(pr) {
	const fx = process.env.ATELIER_GUARD_STAGE_FIXTURE;
	if (fx) {
		try {
			return fx === "error" ? null : JSON.parse(fx);
		} catch {
			return null;
		}
	}
	if (!pr) return null;
	try {
		const dir = atelierScripts();
		if (!dir) return null;
		const head = (await stdoutOf("gh", ["pr", "view", pr, "--json", "headRefOid", "-q", ".headRefOid"]))?.trim();
		if (!head || !/^[0-9a-f]{7,40}$/.test(head)) return null;
		const body = await stdoutOf("node", [join(dir, "atelier.mjs"), "state", "--fetch", "--pr", pr]);
		if (body === null) return null;
		const { parse, next } = await import(pathToFileURL(join(dir, "state.mjs")).href);
		const state = parse(body.trim());
		return { head, state, next: state ? next(state, head) : null };
	} catch {
		return null;
	}
}

// Writes the abandoned hold onto the PR's sticky comment through atelier's own state script, the same three calls
// rules/stages.md § Record every decision makes. Returns whether it was written: false on any failure, never a throw.
// ATELIER_GUARD_ABANDON_LOG=<file> appends the record there instead (tests).
export async function recordAbandoned(pr, { stage, head, reason }) {
	const log = process.env.ATELIER_GUARD_ABANDON_LOG;
	if (log) {
		appendFileSync(log, `${JSON.stringify({ pr, stage, head, reason })}\n`);
		return true;
	}
	const dir = atelierScripts();
	if (!dir || !pr) return false;
	const tmp = mkdtempSync(join(tmpdir(), "atelier-guard-abandon-"));
	try {
		const driver = join(dir, "atelier.mjs");
		const body = await stdoutOf("node", [driver, "state", "--fetch", "--pr", pr]);
		if (body === null) return false;
		writeFileSync(join(tmp, "state.md"), body);
		const nextBody = await stdoutOf("node", [driver, "state", "--record", "--stage", stage, "--decision", "hold", "--head", head, "--reason", reason, "--pr", pr, "--body-file", join(tmp, "state.md")]);
		if (!nextBody?.includes("atelier:v1:state")) return false;
		writeFileSync(join(tmp, "next.md"), nextBody);
		return (await stdoutOf("node", [driver, "state", "--upsert", "--pr", pr, "--body-file", join(tmp, "next.md")])) !== null;
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

// ─────────────── Decisions ───────────────

export const ASK_RULE =
	"Atelier rule: a repo with autonomy: ask, or a run with --stop-before merge, leaves the start of the merge to a person. Record Merge ask and stop with Needs you: /atelier <pr> --merge. The go is the user's --merge: it runs the merge gate and approval-wait.mjs --merge again, and that call's APPROVAL_WAIT: approved line is what unlocks the merge.";

export const threadsLine = (th) => `THREADS: ${th.state} — ${th.reason}`;

// The lines a session start injects: the rule, plus review/CI state once a PR is known.
export function buildContextLines({ pr, th, ci }) {
	const lines = [RULE, GATE_RULE];
	if (pr) lines.unshift(`Review state of ${pr} at session start:`, th ? threadsLine(th) : "THREADS: unknown — could not read the review threads", ci ? `CI: ${ci.state} — ${ci.reason}` : "CI: unknown");
	return lines;
}

// A Bash/shell command the guard denies: a merge with no passing gate call for *this exact PR* yet in this
// session (first, before even reading threads — a merge with nothing behind it is wrong regardless of
// their state), or a merge/Ready-proceed while review threads are open. Returns null to allow, or
// { what, reason } to deny.
// The merge's target PR is the command's own (`prFrom`), falling back to the session's current PR only
// when the command names none — the same fallback the threads lookup already uses. A pass recorded for a
// different PR (the session moved on, via a later /atelier <other-pr>) never covers this one: a passing
// gate call is evidence about the PR it named, not a property of the session.
export function bashDecision({ command, threads, marker = null }) {
	const kind = classify(command);
	if (!kind) return null;
	if (kind === "hook-bypass") return { what: "Bypassing git hooks", reason: "Atelier rule: never bypass git hooks (--no-verify, -c core.hooksPath=…). Fix what the hook reports; when it fails on the base branch too, stop with Needs you: fix-env — <hook> fails on the base too: <line>." };
	if (kind === "reseal") return { what: "Resealing the criteria", reason: "Atelier rule: a person must approve the proposed criterion change in the reseal confirmation. Copy the contract being replaced to a file, then run one standalone node <literal intent.mjs path> --seal --reseal --after-build --body-file <absolute file path> --was <absolute path of the copied old contract> --behavior '<what the product does differently after this, in plain words>' --reason '<why that is needed>' command; both texts name no AC ids, because the person is approving a behavior change, not an edit to a list. Questions, chat approval, and ship it never replace the confirmation. If confirmation is unavailable, stop with Needs you: approve; the person can run the command directly instead." };
	if (kind === "merge") {
		const rawPr = prTarget(command) ?? marker?.pr ?? null;
		const pr = rawPr ? qualifyBareNumber(rawPr) : null;
		// gatePassedFor is normally already qualified at record time (noteGateResult), but qualify it again
		// here too: a marker from before this fix, or one recorded while cwd resolution failed, should not
		// get a free pass just because it is still bare when the cwd is resolvable right now.
		const passedFor = marker?.gatePassedFor ? qualifyBareNumber(marker.gatePassedFor) : null;
		if (!pr || !passedFor || !samePr(pr, passedFor)) {
			return {
				what: "Merging",
				reason: `${GATE_RULE} This session has not seen a real merge-gate.mjs --pr <pr> call print MERGE_GATE: pass for ${rawPr ?? "this PR"} (or the last one for it refused, or it was a different PR). Run it on the live head of ${rawPr ?? "this PR"}, follow its how-to when it refuses — never \"ship it\" or a manual check in its place — and merge only once it passes for this exact PR.`,
			};
		}
		// The gate passed for this PR; an `ask` for it still leaves the start of the merge to a person.
		if (marker.askPendingFor && samePr(pr, qualifyBareNumber(marker.askPendingFor))) {
			return { what: "Merging", reason: `${ASK_RULE} approval-wait.mjs printed APPROVAL_WAIT: ask for ${marker.askPendingFor}, and no APPROVAL_WAIT: approved line for it has followed in this session.` };
		}
	}
	if (!threads || threads.state !== "open") return null;
	const what = kind === "merge" ? "Merging" : "Recording Ready proceed";
	const reason = `${what} is blocked: ${threadsLine(threads)}. Record Ready failed and rerun Ready (review-loop → implement-suggestion --resolve-all), or record Ready hold with Needs you: <thread links> for a thread only a human can answer.`;
	return { what, reason };
}

export const BUILD_RULE =
	"Atelier rule: Build delegates to aw (Skill(\"aw\", \"<request> <build suffix>\")); a PR is opened by create-pr as part of that delegation, never by a bare gh pr create run on the agent's own authority. Run aw first. Session adoption, explicitly selected or detected by Atelier, instead declares --from-session through the atelier skill and must delegate PR creation to create-pr.";

// Claude-only (guard.mjs calls this; the Amp plugin cannot, since it has no Skill-call visibility
// to ever set `awDelegated` — see README.md § Gap). Denies `gh pr create` in a session that has not
// observed `aw` run yet: the one honest path to a PR is through aw's delegation to create-pr, so a
// session that never called `aw` and is already running `gh pr create` is building by hand and
// opening its own PR, the exact failure the existing-PR-skip and drift guards otherwise catch only
// after the fact. Returns null to allow, or { what, reason } to deny.
export function prCreateDecision(marker) {
	if (marker?.awDelegated) return null;
	if (marker?.fromSession && marker.createPrDelegated) return null;
	return { what: "Opening a PR", reason: BUILD_RULE };
}

// A stop/agent-end the guard blocks once: the session allowed a Ready proceed or a merge, but
// review threads are open again right now.
export function stopThreadsDecision(marker, threads) {
	if (!marker?.proceeded || marker.stopBlocked) return null;
	if (!threads || threads.state !== "open") return null;
	return { reason: `This /atelier session recorded Ready proceed or merged, but ${marker.pr ?? "the PR"} has unresolved review threads now: ${threadsLine(threads)}. Record Ready failed and rerun Ready (prepare resolves them), or say under Needs you: which threads need a human.` };
}

// A stop/agent-end the guard blocks once: a PR is known (named in the prompt, or opened by a
// command this session ran) but the session recorded no stage at all after real work — the run is
// ending (or the agent is moving on) and the PR carries no atelier state to show for it.
export function driftDecision(marker) {
	if (!marker?.pr || marker.driftBlocked) return null;
	if ((marker.recordedStages || []).length > 0) return null;
	const sinceEscalated = marker.escalatedAt == null ? null : (marker.toolCalls || 0) - marker.escalatedAt;
	if (sinceEscalated !== null && sinceEscalated < DRIFT_MIN_TOOL_CALLS) return null; // stopping without a record is the rule there
	if ((marker.toolCalls || 0) < DRIFT_MIN_TOOL_CALLS) return null;
	if (sinceEscalated !== null) return { reason: `${DRIFT_RULE} state.mjs --next printed escalated for ${marker.pr}, which runs no stage, yet this session ran ${sinceEscalated} more commands and recorded nothing. If they only wrote the report, stop again. If a stage ran, record its outcome with state.mjs --record so the PR's atelier comment shows it.` };
	return { reason: `${DRIFT_RULE} This session has ${marker.pr}, but never recorded Build, Ready, or Merge. Resume with /atelier ${marker.pr} to record state and continue, or if the run should stop here, record the stopping stage's outcome (hold, refuse, or failed) with a reason so the PR's atelier comment shows why.` };
}

// ─────────────── The stage runner: a stop is allowed only once the stage machine says so ───────────────

// A stop the guard sees while the PR's sticky comment still names an unrun stage is the run skipping it. The stage
// machine is state.mjs's next() on the live head, so the hook decides nothing about order itself; it only refuses to
// let the session end ahead of it. A stop is honest once that stage carries a terminal record on the live head.
export const STAGE_STOP_BOUND = 3;
const TERMINAL = new Set(["hold", "failed", "refuse", "ask"]);
// state.mjs's sameSha, kept local (core.mjs never imports state.mjs statically): a prefix of under 7 chars names nothing.
const sameSha = (a, b) => !!a && !!b && (a === b || (Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a))));
const TITLE = { build: "Build", ready: "Ready", merge: "Merge", deliver: "Deliver" };
const TODO = {
	build: "Finish Build: the builder's hand-back, then the after-Build checklist (rules/build.md), then record it.",
	ready: "Run Ready (rules/ready.md): review, CI, and the proof the criteria name: prove --run for rows with a command, then aw-verify run (browser, screenshots, recording) for ui rows, then prove --check on the live head. Never end on a prose summary that says a check \"hasn't run\".",
	merge: "Run Merge (rules/merge.md): the merge gate on the live head, the approval wait, then the merge.",
	deliver: "Run Deliver (rules/deliver.md): read the default branch's pipeline for the merge commit and record its result with --stage deliver.",
};
export const STAGE_RULE = "Atelier rule: a run ends only where the stage machine (atelier.mjs state --next) says it may: every stage it names runs and is recorded. The only way to stop short is a recorded hold, failed, refuse, or ask on the live head, with Needs you: saying why.";

// The flags of an /atelier invocation (a prompt, or the Skill's arguments) that change what the guard judges.
export function runFlags(text) {
	const t = String(text || "");
	return {
		fromSession: /(?:^|\s)--from-session(?:\s|$)/.test(t),
		review: /^\s*(?:\/atelier(?::atelier)?\s+)?review(?:\s|$)/i.test(t),
		noDeliver: /(?:^|\s)--no-deliver(?:\s|$)/.test(t),
	};
}

// The stage still open on the live head, or null when the session may stop. `live` is lookupStage's result.
// Escalated, a PR with no atelier comment (the drift guard owns that), and a merge atelier only observed are never
// pending. Deliver is pending after a recorded Merge proceed until a Deliver record exists, unless --no-deliver.
// The guard's own `abandoned` hold never excuses a stop: a resumed run must still run the stage, and abandoning it a
// second time on one head is what escalates it to a person.
const honest = (entry) => !!entry && entry.kind !== "abandoned";
export function pendingStage(marker, live) {
	if (!live?.state || !live.head) return null;
	const stages = live.state.stages || {};
	let stage = live.next;
	if (stage === "stop") {
		if (stages.merge?.decision !== "proceed" || marker?.noDeliver || honest(stages.deliver)) return null;
		return "deliver";
	}
	if (!TITLE[stage]) return null;
	const entry = stages[stage];
	if (honest(entry) && TERMINAL.has(entry.decision) && sameSha(entry.sha, live.head)) return null;
	return stage;
}

// `pending` is `{ head, stage }`. Blocks STAGE_STOP_BOUND times per stage and head, then returns the abandon: the stop passes,
// and the caller records a hold of kind abandoned so the skip is on the PR, never silent.
export function stageStopDecision(marker, pending) {
	if (!marker?.pr || !pending?.stage || !pending.head) return null;
	const { stage, head } = pending;
	const blocks = marker.stageBlocks?.[`${stage}@${head}`] ?? 0;
	const short = head.slice(0, 7);
	if (blocks >= STAGE_STOP_BOUND) return { action: "abandon", stage, head, reason: `abandoned: the session stopped ${blocks + 1} times at ${short} without running ${TITLE[stage]}` };
	return { action: "block", stage, head, reason: `${STAGE_RULE} ${marker.pr} at ${short}: ${TITLE[stage]} has not run (stop ${blocks + 1} of ${STAGE_STOP_BOUND}; past that the stop passes and records an abandoned hold on the PR). ${TODO[stage]} If it needs a person, record ${TITLE[stage]} hold with Needs you: naming why, at this head, then stop.` };
}

// The shared stop driver both hosts call: reads the comment at most once per command the session ran (a stop with
// no command since cannot see a new head or record), counts the block, and writes the abandon once. Returns the
// marker to save and `decision` (a block to send back), `abandoned` (the hold it wrote), or `abandonFailed` (the hold
// it could not write); all null to allow.
export async function stageStop(marker, { lookup = lookupStage, abandon = recordAbandoned } = {}) {
	const none = { marker, decision: null, abandoned: null, abandonFailed: null };
	if (!marker?.pr || marker.review || marker.escalatedAt != null) return none;
	const at = marker.toolCalls || 0;
	let pending = marker.stageCache?.at === at ? marker.stageCache : null;
	if (!pending) {
		const live = await lookup(marker.pr);
		if (!live) return none;
		pending = { at, head: live.head, stage: pendingStage(marker, live) };
	}
	const cached = { ...marker, stageCache: pending };
	const verdict = stageStopDecision(cached, pending);
	if (!verdict) return { ...none, marker: cached };
	const key = `${verdict.stage}@${verdict.head}`;
	const stageBlocks = { ...(marker.stageBlocks || {}), [key]: (marker.stageBlocks?.[key] ?? 0) + 1 };
	if (verdict.action === "abandon") {
		const ok = await abandon(marker.pr, verdict).catch(() => false);
		return { marker: { ...cached, stageBlocks, stageCache: { ...pending, stage: null } }, decision: null, abandoned: ok ? verdict : null, abandonFailed: ok ? null : verdict };
	}
	return { marker: { ...cached, stageBlocks }, decision: verdict, abandoned: null, abandonFailed: null };
}
