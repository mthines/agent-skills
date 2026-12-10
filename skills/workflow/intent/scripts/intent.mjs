#!/usr/bin/env node
// intent.mjs — reads the shared intent contract (rules/region-format.md) and decides three questions:
//   --check                      is the intent region well formed?
//   --proven --head <sha>        does every criterion hold a verdict that counts on this head?
//   --affected --since <sha>     which criteria must a loop prove again (rules/re-proof.md)?
//   --mark <AC-n> --verdict <v> --head <sha> --evidence <ref> [--files a,b]   upsert one report row in --body-file
// Input: --body-file <path> (a PR body or .agent/<branch>/intent.md) or --pr <url> (read with gh).
// Exit: 0 yes, 1 no, 2 usage or IO error. Stdlib only.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROOF_METHODS = ["test", "ui", "api", "telemetry", "human"];
export const SURFACE_KINDS = ["ui", "api", "worker", "cli", "lib", "data", "telemetry", "docs", "human"];
export const VERDICTS = ["pass", "fail", "carried"];
// Files every criterion can depend on without naming them: a change here re-proves everything.
export const DEFAULT_SHARED = [
	"**/package.json",
	"**/pnpm-lock.yaml",
	"**/package-lock.json",
	"**/yarn.lock",
	"**/bun.lockb",
	"**/bun.lock",
	"**/go.sum",
	"**/Cargo.lock",
	"**/poetry.lock",
	"**/uv.lock",
	"tsconfig.json",
	"tsconfig.base.json",
	".npmrc",
	".nvmrc",
	".node-version",
	".tool-versions",
];

const ROW = /^- (?:\[[ xX]\] )?(AC-\d+)\s+\[([a-z]+):([^\]]*)\](?:\{([^}]*)\})?\s+(.*?)\s+—\s+proof:\s*(\S+)\s*$/;
const CRITERION_LIKE = /^(?:[*+]|\d+[.)])?\s*(?:\[[ xX]\]\s*)?AC-\d+\b/;
const SHA = /^[0-9a-f]{7,40}$/;
const REPORT_ROW = /^- (AC-\d+)\s+(\S+)\s+@([0-9a-f]{7,40})\s+—\s+evidence:\s*(.*?)\s+—\s+files:\s*(.*?)\s*$/;

const region = (body, name) => {
	const open = `<!-- ${name}:v1 -->`;
	const start = body.indexOf(open);
	if (start === -1) return { found: false };
	if (body.indexOf(open, start + open.length) !== -1) return { found: true, error: `more than one ${name} region` };
	const end = body.indexOf(`<!-- /${name} -->`, start);
	if (end === -1) return { found: true, error: `the ${name} region has no closing <!-- /${name} --> marker` };
	return { found: true, lines: body.slice(start + open.length, end).split("\n").map((l) => l.trim()).filter(Boolean) };
};

const list = (s) => (s ?? "").split(",").map((x) => x.trim()).filter((x) => x && x !== "none");

// Owned globs sit in braces, not parentheses: [kind:target](x) would render as a broken link on GitHub.
// Parses the intent region. Returns { done, criteria, problems }; problems are in reading order.
export function parseIntent(body) {
	const r = region(body, "intent");
	if (!r.found) return { problems: ["no intent region (<!-- intent:v1 -->)"], criteria: [] };
	if (r.error) return { problems: [r.error], criteria: [] };
	const problems = [];
	const criteria = [];
	let done = null;
	for (const line of r.lines) {
		if (/^Done when:/i.test(line)) {
			if (done !== null) problems.push("more than one Done when: line");
			done = line.replace(/^Done when:/i, "").trim();
			continue;
		}
		// A line that names a criterion but is not a "- " row would vanish silently; refuse it.
		if (!line.startsWith("- ")) {
			if (CRITERION_LIKE.test(line)) problems.push(`unparsable row: ${line.slice(0, 80)}`);
			continue;
		}
		const m = line.match(ROW);
		if (!m) {
			problems.push(`unparsable row: ${line.slice(0, 80)}`);
			continue;
		}
		const [, id, kind, target, owned, statement, proof] = m;
		if (criteria.some((c) => c.id === id)) problems.push(`duplicate id ${id}`);
		if (!SURFACE_KINDS.includes(kind)) problems.push(`${id}: unknown surface kind "${kind}" (${SURFACE_KINDS.join("|")})`);
		if (!target.trim()) problems.push(`${id}: empty surface target`);
		if (!PROOF_METHODS.includes(proof)) problems.push(`${id}: unknown proof method "${proof}" (${PROOF_METHODS.join("|")})`);
		if (!statement.trim()) problems.push(`${id}: empty statement`);
		criteria.push({ id, kind, target: target.trim(), owned: list(owned), statement, proof });
	}
	if (done === null) problems.unshift("missing Done when: line");
	else if (!done) problems.unshift("empty Done when: line");
	if (!criteria.length && !problems.length) problems.push("no criteria");
	return { done, criteria, problems };
}

// Parses the report region into a map of id → { verdict, sha, evidence, files }.
export function parseReport(body) {
	const r = region(body, "intent-report");
	if (!r.found) return { found: false, verdicts: new Map(), problems: [] };
	if (r.error) return { found: true, verdicts: new Map(), problems: [r.error] };
	const verdicts = new Map();
	const problems = [];
	for (const line of r.lines) {
		if (!line.startsWith("- ")) continue;
		const m = line.match(REPORT_ROW);
		if (!m) {
			problems.push(`unparsable report row: ${line.slice(0, 80)}`);
			continue;
		}
		const [, id, verdict, sha, evidence, files] = m;
		if (!VERDICTS.includes(verdict)) problems.push(`${id}: unknown verdict "${verdict}"`);
		if (verdicts.has(id)) problems.push(`duplicate report row for ${id}: replace the row, never append a second`);
		verdicts.set(id, { verdict, sha, evidence: evidence.trim(), files: list(files) });
	}
	return { found: true, verdicts, problems };
}

// Writes one verdict into the report region and returns the new body: replaces the criterion's row, or adds it in
// ID order, creating the region right after the intent region when there is none. Any verifier uses this.
export function mark(body, { id, verdict, head, evidence, files = [] }) {
	const intent = parseIntent(body);
	if (intent.problems.length) throw new Error(intent.problems[0]);
	if (!intent.criteria.some((c) => c.id === id)) throw new Error(`the intent region has no criterion ${id}`);
	if (!VERDICTS.includes(verdict)) throw new Error(`--verdict must be one of ${VERDICTS.join("|")}`);
	if (!SHA.test(head ?? "")) throw new Error("--head must be a 7–40 hex sha");
	if (!evidence || /[—\n]/.test(evidence) || evidence === "none") throw new Error("--evidence must be a one-line ref with no em dash, never none");
	const row = `- ${id} ${verdict} @${head} — evidence: ${evidence} — files: ${files.length ? files.join(", ") : "none"}`;
	const report = parseReport(body);
	if (report.problems.length) throw new Error(report.problems[0]);
	const num = (x) => Number(x.slice(3));
	if (!report.found) {
		const close = "<!-- /intent -->";
		const at = body.indexOf(close) + close.length;
		return `${body.slice(0, at)}\n\n<!-- intent-report:v1 -->\n${row}\n<!-- /intent-report -->${body.slice(at)}`;
	}
	const open = "<!-- intent-report:v1 -->";
	const start = body.indexOf(open) + open.length;
	const end = body.indexOf("<!-- /intent-report -->", start);
	const rows = body.slice(start, end).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- "));
	const kept = rows.filter((l) => l.match(REPORT_ROW)?.[1] !== id);
	kept.push(row);
	kept.sort((a, b) => num(a.match(REPORT_ROW)[1]) - num(b.match(REPORT_ROW)[1]));
	return `${body.slice(0, start)}\n${kept.join("\n")}\n${body.slice(end)}`;
}

// Minimal glob: ** spans directories, * and ? stay within one segment.
export function globToRegExp(glob) {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			i++;
			if (glob[i + 1] === "/") {
				i++;
				re += "(?:.*/)?";
			} else re += ".*";
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}
const matches = (file, globs) => globs.some((g) => globToRegExp(g).test(file));

// The files a criterion depends on: its owned globs plus the files its last proof exercised.
const dependsOn = (c, verdicts) => [...c.owned, ...(verdicts.get(c.id)?.files ?? [])];

// Decides which criteria to prove again after `changed` files moved. Uncertainty widens to all.
export function affected({ criteria, verdicts, changed, shared = DEFAULT_SHARED }) {
	const all = criteria.map((c) => c.id);
	const sharedHit = changed.find((f) => matches(f, shared));
	if (sharedHit) return { ids: all, all: true, reason: `shared file ${sharedHit} changed` };
	const blind = criteria.find((c) => !dependsOn(c, verdicts).length);
	if (blind) return { ids: all, all: true, reason: `${blind.id} has no owned or recorded files` };
	const orphan = changed.find((f) => !criteria.some((c) => matches(f, dependsOn(c, verdicts))));
	if (orphan) return { ids: all, all: true, reason: `${orphan} is owned by no criterion` };
	const why = new Map();
	for (const c of criteria) {
		const v = verdicts.get(c.id);
		if (!v) why.set(c.id, "no verdict");
		else if (v.verdict === "fail") why.set(c.id, "failed");
		else {
			const hit = changed.find((f) => matches(f, dependsOn(c, verdicts)));
			if (hit) why.set(c.id, `${hit} changed`);
		}
	}
	const ids = all.filter((id) => why.has(id));
	return { ids, all: false, reason: ids.length ? ids.map((id) => `${id} ${why.get(id)}`).join("; ") : "no criterion's files changed" };
}

// Decides whether every criterion holds a verdict that counts on `head`.
// changedSince(sha) returns the files changed between sha and head.
export function proven({ criteria, verdicts, head, changedSince, shared = DEFAULT_SHARED }) {
	const problems = [];
	const short = (s) => s.slice(0, 7);
	for (const c of criteria) {
		const v = verdicts.get(c.id);
		if (!v) problems.push(`${c.id} has no verdict`);
		else if (v.verdict === "fail") problems.push(`${c.id} failed`);
		else if (!v.evidence || v.evidence === "none") problems.push(`${c.id} has no evidence`);
		else if (!head.startsWith(v.sha) && !v.sha.startsWith(head)) {
			const a = affected({ criteria, verdicts, changed: changedSince(v.sha), shared });
			if (a.ids.includes(c.id)) problems.push(`${c.id} carried from ${short(v.sha)} but ${a.all ? a.reason : a.reason.split("; ").find((r) => r.startsWith(`${c.id} `)).slice(c.id.length + 1)}`);
		}
	}
	return problems;
}

// --no-renames lists a moved file under its old path too, so the criterion that owned it is re-proven.
function gitChanged(since, head, cwd) {
	const out = execFileSync("git", ["diff", "--name-only", "--no-renames", `${since}..${head}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	return out.split("\n").filter(Boolean);
}

function parseArgs(argv) {
	const a = { "changed-file": [] };
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i].replace(/^--/, "");
		const next = argv[i + 1];
		const val = next === undefined || next.startsWith("--") ? true : (i++, next);
		if (k === "changed-file") a[k].push(val);
		else a[k] = val;
	}
	return a;
}

export function run(argv, { cwd = process.cwd(), readPr } = {}) {
	const a = parseArgs(argv);
	const modes = ["check", "proven", "affected", "mark"].filter((m) => a[m]);
	if (modes.length !== 1) return { code: 2, err: "intent: pass exactly one of --check, --proven --head <sha>, --affected --since <sha>, --mark <AC-n>" };
	if (a.mark) {
		if (typeof a["body-file"] !== "string") return { code: 2, err: "intent: --mark edits --body-file in place" };
		try {
			const before = readFileSync(a["body-file"], "utf8");
			const after = mark(before, { id: a.mark, verdict: a.verdict, head: a.head, evidence: typeof a.evidence === "string" ? a.evidence.trim() : "", files: list(typeof a.files === "string" ? a.files : "") });
			writeFileSync(a["body-file"], after, "utf8");
			return { code: 0, out: `MARKED: ${a.mark} ${a.verdict} @${a.head}` };
		} catch (e) {
			return { code: 1, out: `INTENT: invalid — ${e.message}` };
		}
	}
	let body;
	try {
		if (typeof a["body-file"] === "string") body = readFileSync(a["body-file"], "utf8");
		else if (typeof a.pr === "string") body = (readPr ?? ((pr) => execFileSync("gh", ["pr", "view", pr, "--json", "body", "-q", ".body"], { encoding: "utf8" })))(a.pr);
		else return { code: 2, err: "intent: pass --body-file <path> or --pr <url>" };
	} catch (e) {
		return { code: 2, err: `intent: cannot read the body: ${e.message.split("\n")[0]}` };
	}
	const intent = parseIntent(body);
	if (intent.problems.length) return { code: 1, out: `INTENT: invalid — ${intent.problems[0]}` };
	if (a.check) {
		const humans = intent.criteria.filter((c) => c.proof === "human").length;
		return { code: 0, out: `INTENT: ok — ${intent.criteria.length} criteria (${humans} need a human)` };
	}
	const report = parseReport(body);
	if (report.problems.length) return { code: 1, out: `INTENT: invalid — ${report.problems[0]}` };
	const shared = typeof a.shared === "string" ? [...DEFAULT_SHARED, ...list(a.shared)] : DEFAULT_SHARED;
	const given = a["changed-file"].filter((f) => typeof f === "string");
	const head = typeof a.head === "string" ? a.head : "HEAD";
	try {
		if (a.proven) {
			if (typeof a.head !== "string" || !SHA.test(a.head)) return { code: 2, err: "intent: --proven needs --head <sha> (7–40 hex characters)" };
			const problems = proven({ criteria: intent.criteria, verdicts: report.verdicts, head, shared, changedSince: (sha) => (given.length ? given : gitChanged(sha, head, cwd)) });
			return problems.length ? { code: 1, out: `INTENT: unproven — ${problems.join("; ")}` } : { code: 0, out: "INTENT: proven" };
		}
		if (typeof a.since !== "string" || !a.since.trim()) return { code: 2, err: "intent: --affected needs --since <sha>" };
		if (typeof a.head === "string" && !a.head.trim()) return { code: 2, err: "intent: --head must not be empty" };
		const changed = given.length ? given : gitChanged(a.since, head, cwd);
		const r = affected({ criteria: intent.criteria, verdicts: report.verdicts, changed, shared });
		return { code: 0, out: `AFFECTED: ${r.all ? "all" : r.ids.length ? r.ids.join(",") : "none"} — ${r.reason}` };
	} catch (e) {
		return { code: 2, err: `intent: git diff failed: ${e.message.split("\n")[0]}` };
	}
}

function selfTest() {
	const fx = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
	let failed = 0;
	const t = (name, argv, want, code, opts) => {
		const r = run(argv, opts);
		const text = r.out ?? r.err ?? "";
		const ok = (want instanceof RegExp ? want.test(text) : text === want) && r.code === code;
		if (!ok) failed++;
		console.log(`${ok ? "PASS" : "FAIL"}: ${name}${ok ? "" : ` — got ${r.code} ${JSON.stringify(text)}`}`);
	};
	const f = (n) => join(fx, n);
	const carried = ["--body-file", f("carried.md")];

	t("valid body counts the human criterion", ["--check", "--body-file", f("valid.md")], "INTENT: ok — 3 criteria (1 need a human)", 0);
	t("duplicate id is invalid", ["--check", "--body-file", f("duplicate-id.md")], /^INTENT: invalid — duplicate id AC-2$/, 1);
	t("unknown proof method is invalid", ["--check", "--body-file", f("bad-proof.md")], /unknown proof method "manual"/, 1);
	t("missing Done line is invalid", ["--check", "--body-file", f("no-done.md")], "INTENT: invalid — missing Done when: line", 1);
	t("no region is invalid", ["--check", "--body-file", f("no-region.md")], /no intent region/, 1);
	t("unclosed region is invalid", ["--check", "--body-file", f("unclosed.md")], /no closing/, 1);
	t("a row with no surface is unparsable", ["--check", "--body-file", f("no-surface.md")], /unparsable row: - AC-1 Admin/, 1);

	t("carried verdict whose file changed is unproven", ["--proven", "--head", "bbbbbbb", ...carried, "--changed-file", "apps/web/settings/sso/Toggle.tsx"], /^INTENT: unproven — AC-1 carried from aaaaaaa but apps\/web\/settings\/sso\/Toggle\.tsx changed; AC-3 failed$/, 1);
	t("carried verdict whose files did not change still fails on the failed criterion only", ["--proven", "--head", "bbbbbbb", ...carried, "--changed-file", "apps/api/sso/enable.ts"], /^INTENT: unproven — AC-2 carried from aaaaaaa but apps\/api\/sso\/enable\.ts changed; AC-3 failed$/, 1);
	t("all pass on the head is proven", ["--proven", "--head", "aaaaaaa", "--body-file", f("all-pass.md")], "INTENT: proven", 0);
	t("only the carried criterion whose file changed is unproven", ["--proven", "--head", "bbbbbbb", "--body-file", f("all-pass.md"), "--changed-file", "apps/api/sso/enable.ts"], "INTENT: unproven — AC-2 carried from aaaaaaa but apps/api/sso/enable.ts changed", 1);
	t("one file owned by two criteria re-proves both", ["--proven", "--head", "bbbbbbb", "--body-file", f("all-pass.md"), "--changed-file", "apps/web/settings/sso/copy.ts"], /^INTENT: unproven — AC-1 carried .*; AC-4 carried /, 1);
	t("carried verdicts count when the change was re-proven on the head", ["--proven", "--head", "bbbbbbb", "--body-file", f("mixed.md"), "--changed-file", "apps/api/sso/enable.ts"], "INTENT: proven", 0);
	t("an evidence-less pass is unproven", ["--proven", "--head", "aaaaaaa", "--body-file", f("no-evidence.md")], /AC-1 has no evidence/, 1);
	t("a missing verdict is unproven", ["--proven", "--head", "aaaaaaa", "--body-file", f("valid.md")], /AC-1 has no verdict/, 1);
	t("an empty --head is a usage error, never a match", ["--proven", "--head", "", "--body-file", f("all-pass.md"), "--changed-file", "apps/api/sso/enable.ts"], /needs --head/, 2);
	t("a one-character --head is a usage error", ["--proven", "--head", "a", "--body-file", f("all-pass.md")], /needs --head/, 2);
	t("an empty --since is a usage error", ["--affected", "--since", "", ...carried], /needs --since/, 2);
	t("a duplicate report row is invalid", ["--proven", "--head", "aaaaaaa", "--body-file", f("dup-report.md")], /^INTENT: invalid — duplicate report row for AC-1/, 1);
	t("a criterion line that is not a - row is invalid", ["--check", "--body-file", f("star-row.md")], /^INTENT: invalid — unparsable row: \* AC-2/, 1);
	t("two intent regions are invalid", ["--check", "--body-file", f("two-regions.md")], "INTENT: invalid — more than one intent region", 1);
	t("two Done lines are invalid", ["--check", "--body-file", f("two-done.md")], "INTENT: invalid — more than one Done when: line", 1);
	t("--proven without --head is a usage error", ["--proven", ...carried], /needs --head/, 2);

	t("unowned changed file widens to all", ["--affected", "--since", "aaaaaaa", ...carried, "--changed-file", "docs/unrelated.md"], "AFFECTED: all — docs/unrelated.md is owned by no criterion", 0);
	t("lockfile change widens to all", ["--affected", "--since", "aaaaaaa", ...carried, "--changed-file", "pnpm-lock.yaml"], "AFFECTED: all — shared file pnpm-lock.yaml changed", 0);
	t("nested package.json widens to all", ["--affected", "--since", "aaaaaaa", ...carried, "--changed-file", "apps/api/package.json"], /^AFFECTED: all — shared file apps\/api\/package\.json/, 0);
	t("--shared adds a glob", ["--affected", "--since", "aaaaaaa", ...carried, "--changed-file", "apps/api/sso/enable.ts", "--shared", "apps/api/**"], /^AFFECTED: all — shared/, 0);
	t("owned change plus a failed criterion lists exactly both", ["--affected", "--since", "aaaaaaa", ...carried, "--changed-file", "apps/api/sso/enable.ts"], "AFFECTED: AC-2,AC-3 — AC-2 apps/api/sso/enable.ts changed; AC-3 failed", 0);
	t("recorded files count like owned ones", ["--affected", "--since", "aaaaaaa", ...carried, "--changed-file", "apps/api/sso/events.ts"], "AFFECTED: AC-3 — AC-3 failed", 0);
	t("a criterion with no owned or recorded files widens to all", ["--affected", "--since", "aaaaaaa", "--body-file", f("valid.md"), "--changed-file", "apps/api/sso/enable.ts"], /^AFFECTED: all — AC-\d has no owned or recorded files$/, 0);
	t("a recorded file re-proves a passing criterion", ["--affected", "--since", "aaaaaaa", "--body-file", f("all-pass.md"), "--changed-file", "apps/api/sso/events.ts"], "AFFECTED: AC-3 — AC-3 apps/api/sso/events.ts changed", 0);
	{
		const body = readFileSync(f("all-pass.md"), "utf8");
		const r = affected({ criteria: parseIntent(body).criteria, verdicts: parseReport(body).verdicts, changed: [] });
		const ok = !r.all && r.ids.length === 0 && r.reason === "no criterion's files changed";
		if (!ok) failed++;
		console.log(`${ok ? "PASS" : "FAIL"}: no change and no failure re-proves nothing`);
	}
	t("no mode is a usage error", ["--body-file", f("valid.md")], /exactly one/, 2);
	t("unreadable body is an IO error", ["--check", "--body-file", f("missing.md")], /cannot read the body/, 2);
	t("--pr reads through gh", ["--check", "--pr", "https://github.com/a/b/pull/1"], /^INTENT: ok — 3/, 0, { readPr: () => readFileSync(f("valid.md"), "utf8") });

	// Changed files from git: a real repository, with signing off (inherited config breaks commits).
	const dir = mkdtempSync(join(tmpdir(), "intent-"));
	try {
		const g = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
		g("init", "-q");
		writeFileSync(join(dir, "a.txt"), "1");
		execFileSync("mkdir", ["-p", join(dir, "apps/web/settings/sso")]);
		writeFileSync(join(dir, "apps/web/settings/sso/Toggle.tsx"), "x");
		g("add", ".");
		g("commit", "-qm", "base");
		const base = g("rev-parse", "HEAD");
		execFileSync("mkdir", ["-p", join(dir, "apps/api/sso")]);
		writeFileSync(join(dir, "apps/api/sso/enable.ts"), "x");
		g("add", ".");
		g("commit", "-qm", "change");
		const head = g("rev-parse", "HEAD");
		t("git diff supplies the changed files", ["--affected", "--since", base, "--head", head, ...carried], "AFFECTED: AC-2,AC-3 — AC-2 apps/api/sso/enable.ts changed; AC-3 failed", 0, { cwd: dir });
		// The file moves into another criterion's folder: without --no-renames only the new path is listed,
		// so AC-1, which owned the old path, would silently keep its carried verdict.
		const moveBody = join(dir, "move.md");
		writeFileSync(moveBody, `<!-- intent:v1 -->\nDone when: x.\n- AC-1 [ui:/a]{apps/web/**} A — proof: ui\n- AC-2 [lib:b]{lib/**} B — proof: test\n<!-- /intent -->\n<!-- intent-report:v1 -->\n- AC-1 pass @${head.slice(0, 7)} — evidence: e — files: none\n- AC-2 pass @${head.slice(0, 7)} — evidence: e — files: none\n<!-- /intent-report -->\n`);
		execFileSync("mkdir", ["-p", join(dir, "lib")]);
		g("mv", "apps/web/settings/sso/Toggle.tsx", "lib/Toggle.tsx");
		g("commit", "-qm", "move");
		const moved = g("rev-parse", "HEAD");
		t("a moved file re-proves the criterion that owned its old path", ["--affected", "--since", head, "--head", moved, "--body-file", moveBody], "AFFECTED: AC-1,AC-2 — AC-1 apps/web/settings/sso/Toggle.tsx changed; AC-2 lib/Toggle.tsx changed", 0, { cwd: dir });
		t("a bad sha is a git error", ["--affected", "--since", "deadbeef", ...carried], /git diff failed/, 2, { cwd: dir });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	{
		const dir = mkdtempSync(join(tmpdir(), "intent-mark-"));
		const b = join(dir, "body.md");
		try {
			writeFileSync(b, readFileSync(f("valid.md"), "utf8"));
			t("--mark creates the report region with the row", ["--mark", "AC-2", "--verdict", "pass", "--head", "abc1234", "--evidence", "ci:test", "--files", "a.ts, b.ts", "--body-file", b], "MARKED: AC-2 pass @abc1234", 0);
			run(["--mark", "AC-1", "--verdict", "fail", "--head", "abc1234", "--evidence", "ui#1", "--body-file", b]);
			run(["--mark", "AC-2", "--verdict", "pass", "--head", "def5678", "--evidence", "ci:test", "--body-file", b]);
			const rows = parseReport(readFileSync(b, "utf8"));
			const ok = rows.problems.length === 0 && [...rows.verdicts.keys()].join() === "AC-1,AC-2" && rows.verdicts.get("AC-2").sha === "def5678" && rows.verdicts.get("AC-1").verdict === "fail";
			if (!ok) failed++;
			console.log(`${ok ? "PASS" : "FAIL"}: --mark replaces a row in place and keeps ID order, never appending a second`);
			t("--mark refuses an unknown criterion", ["--mark", "AC-9", "--verdict", "pass", "--head", "abc1234", "--evidence", "x", "--body-file", b], /no criterion AC-9/, 1);
			t("--mark refuses evidence none", ["--mark", "AC-1", "--verdict", "pass", "--head", "abc1234", "--evidence", "none", "--body-file", b], /never none/, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	console.log(failed ? `${failed} failed` : "intent self-test: all passed");
	return failed ? 1 : 0;
}

// Compare real paths: the skill is usually run through a ~/.claude/skills symlink.
const isMain = () => {
	try {
		return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
	} catch {
		return false;
	}
};
if (isMain()) {
	if (process.argv.includes("--self-test")) process.exit(selfTest());
	const r = run(process.argv.slice(2));
	if (r.out) console.log(r.out);
	if (r.err) console.error(r.err);
	process.exit(r.code);
}
