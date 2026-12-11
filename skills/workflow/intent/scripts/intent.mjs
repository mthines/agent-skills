#!/usr/bin/env node
// intent.mjs — reads the shared intent contract (rules/region-format.md) and decides every question about it:
//   --check                      is the region well formed and still as sealed; which criteria need a person, which a runtime?
//   --seal                       seal the criteria in --body-file, so a later edit fails --check
//   --publish --pr <url>         put --body-file's region into the PR description, refusing to change sealed criteria
//   --affected --since <sha>     which criteria must a loop prove again (rules/re-proof.md)?
// Whether a criterion is proven is the configured verifier's job (atelier's prove.mjs judges it), never this script's.
// Input: --body-file <path> (a PR body or .agent/<branch>/intent.md) or --pr <url> (read with gh).
// Exit: 0 yes, 1 no, 2 usage or IO error. Stdlib only.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROOF_METHODS = ["test", "ui", "api", "telemetry", "human"];
export const SURFACE_KINDS = ["ui", "api", "worker", "cli", "lib", "data", "telemetry", "docs", "human"];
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

// Methods a running app decides: the verifier needs a stack, a browser, or telemetry for them.
export const RUNTIME_METHODS = ["ui", "api", "telemetry"];

const ROW = /^- (?:\[[ xX]\] )?(AC-\d+)\s+\[([a-z]+):([^\]]*)\](?:\{([^}]*)\})?\s+(.*?)\s+—\s+proof:\s*(\S+)(?:\s+`([^`]+)`)?\s*$/;
const CRITERION_LIKE = /^(?:[*+]|\d+[.)])?\s*(?:\[[ xX]\]\s*)?AC-\d+\b/;
const SEAL = /^Sealed:\s*(\S*)$/i;
const OPEN = "<!-- intent:v1 -->";
const CLOSE = "<!-- /intent -->";

// A marker counts only on a line of its own, so one quoted in prose or backticks never opens a region.
const region = (body) => {
	const lines = body.split("\n").map((l) => l.trim());
	const opens = lines.flatMap((l, i) => (l === OPEN ? [i] : []));
	if (!opens.length) return { found: false };
	if (opens.length > 1) return { found: true, error: "more than one intent region" };
	const end = lines.findIndex((l, i) => i > opens[0] && l === CLOSE);
	if (end === -1) return { found: true, error: "the intent region has no closing <!-- /intent --> marker" };
	return { found: true, start: opens[0], end, lines: lines.slice(opens[0] + 1, end).filter(Boolean) };
};

// The seal covers what a criterion means: the Done line and each row without its checkbox. Prose does not count.
export function sealOf({ done, criteria }) {
	const text = [done, ...criteria.map((c) => `${c.id} [${c.kind}:${c.target}]{${c.owned.join(",")}} ${c.statement} — ${c.proof}${c.command ? ` ${c.command}` : ""}`)].join("\n");
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

const list = (s) => (s ?? "").split(",").map((x) => x.trim()).filter((x) => x && x !== "none");

// Owned globs sit in braces, not parentheses: [kind:target](x) would render as a broken link on GitHub.
// Parses the intent region. Returns { done, criteria, problems }; problems are in reading order.
export function parseIntent(body) {
	const r = region(body);
	if (!r.found) return { problems: ["no intent region (<!-- intent:v1 -->)"], criteria: [] };
	if (r.error) return { problems: [r.error], criteria: [] };
	const problems = [];
	const criteria = [];
	let done = null;
	let sealed = null;
	for (const line of r.lines) {
		const s = line.match(SEAL);
		if (s) {
			if (sealed !== null) problems.push("more than one Sealed: line");
			sealed = s[1];
			continue;
		}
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
		const [, id, kind, target, owned, statement, proof, command] = m;
		if (criteria.some((c) => c.id === id)) problems.push(`duplicate id ${id}`);
		if (!SURFACE_KINDS.includes(kind)) problems.push(`${id}: unknown surface kind "${kind}" (${SURFACE_KINDS.join("|")})`);
		if (!target.trim()) problems.push(`${id}: empty surface target`);
		if (!PROOF_METHODS.includes(proof)) problems.push(`${id}: unknown proof method "${proof}" (${PROOF_METHODS.join("|")})`);
		if (!statement.trim()) problems.push(`${id}: empty statement`);
		if (command && proof !== "test") problems.push(`${id}: only a test proof takes a command`);
		criteria.push({ id, kind, target: target.trim(), owned: list(owned), statement, proof, ...(command ? { command: command.trim() } : {}) });
	}
	if (done === null) problems.unshift("missing Done when: line");
	else if (!done) problems.unshift("empty Done when: line");
	if (!criteria.length && !problems.length) problems.push("no criteria");
	// A sealed region whose criteria changed was edited after Build started: a person reseals it, never the agent.
	if (sealed !== null && !problems.length) {
		const now = sealOf({ done, criteria });
		if (sealed !== now) problems.push(`criteria changed after sealing (Sealed: ${sealed || "empty"}, now ${now}); a person reviews the change and runs --seal`);
	}
	return { done, criteria, problems, sealed };
}

// Puts `region` (the full <!-- intent:v1 --> … <!-- /intent --> block) into `body`: replaces the one there, else appends.
export function upsertRegion(body, block) {
	const lines = String(body ?? "").split("\n");
	const trimmed = lines.map((l) => l.trim());
	const start = trimmed.indexOf(OPEN);
	const end = start === -1 ? -1 : trimmed.indexOf(CLOSE, start);
	if (start === -1 || end === -1) return `${String(body ?? "").replace(/\s*$/, "")}${body ? "\n\n" : ""}${block}\n`;
	return [...lines.slice(0, start), block, ...lines.slice(end + 1)].join("\n");
}

// The region exactly as written in `body`, markers included.
function regionText(body) {
	const r = region(body);
	if (!r.found || r.error) return null;
	return body.split("\n").slice(r.start, r.end + 1).join("\n").trim();
}

function seal(body) {
	const intent = parseIntent(body.replace(/^\s*Sealed:.*$/gim, ""));
	if (intent.problems.length) return { problem: intent.problems[0] };
	const bare = intent.criteria.find((c) => c.proof === "test" && !c.command);
	if (bare) return { problem: `${bare.id}: a test proof needs its command in backticks before sealing` };
	const hash = sealOf(intent);
	const lines = body.split("\n").filter((l) => !SEAL.test(l.trim()));
	const at = lines.findIndex((l) => /^\s*Done when:/i.test(l));
	lines.splice(at + 1, 0, `Sealed: ${hash}`);
	return { hash, body: lines.join("\n") };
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

// Decides which criteria to prove again after `changed` files moved, plus every criterion the last verify
// report failed (`failed`). Uncertainty widens to all.
export function affected({ criteria, changed, failed = [], shared = DEFAULT_SHARED }) {
	const all = criteria.map((c) => c.id);
	const sharedHit = changed.find((f) => matches(f, shared));
	if (sharedHit) return { ids: all, all: true, reason: `shared file ${sharedHit} changed` };
	const blind = criteria.find((c) => !c.owned.length);
	if (blind) return { ids: all, all: true, reason: `${blind.id} has no owned files` };
	const orphan = changed.find((f) => !criteria.some((c) => matches(f, c.owned)));
	if (orphan) return { ids: all, all: true, reason: `${orphan} is owned by no criterion` };
	const why = new Map();
	for (const c of criteria) {
		if (failed.includes(c.id)) why.set(c.id, "failed");
		else {
			const hit = changed.find((f) => matches(f, c.owned));
			if (hit) why.set(c.id, `${hit} changed`);
		}
	}
	const ids = all.filter((id) => why.has(id));
	return { ids, all: false, reason: ids.length ? ids.map((id) => `${id} ${why.get(id)}`).join("; ") : "no criterion's files changed" };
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

export function run(argv, { cwd = process.cwd(), readPr, writePr } = {}) {
	const a = parseArgs(argv);
	const modes = ["check", "seal", "publish", "affected"].filter((m) => a[m]);
	if (modes.length !== 1) return { code: 2, err: "intent: pass exactly one of --check, --seal, --publish, --affected --since <sha>" };
	if (a.seal) {
		if (typeof a["body-file"] !== "string") return { code: 2, err: "intent: --seal needs --body-file <path>" };
		let text;
		try {
			text = readFileSync(a["body-file"], "utf8");
		} catch (e) {
			return { code: 2, err: `intent: cannot read the body: ${e.message.split("\n")[0]}` };
		}
		const s = seal(text);
		if (s.problem) return { code: 1, out: `INTENT: invalid — ${s.problem}` };
		writeFileSync(a["body-file"], s.body);
		return { code: 0, out: `SEALED: ${s.hash}` };
	}
	if (a.publish) {
		if (typeof a["body-file"] !== "string" || typeof a.pr !== "string") return { code: 2, err: "intent: --publish needs --body-file <path> and --pr <url>" };
		let local, prBody;
		try {
			local = readFileSync(a["body-file"], "utf8");
			prBody = (readPr ?? ((pr) => execFileSync("gh", ["pr", "view", pr, "--json", "body", "-q", ".body"], { encoding: "utf8" })))(a.pr);
		} catch (e) {
			return { code: 2, err: `intent: cannot read the body: ${e.message.split("\n")[0]}` };
		}
		const mine = parseIntent(local);
		if (mine.problems.length) return { code: 1, out: `INTENT: invalid — ${mine.problems[0]}` };
		if (mine.sealed === null) return { code: 1, out: "INTENT: invalid — not sealed; run --seal before publishing" };
		const theirs = parseIntent(prBody);
		// The PR already holds sealed criteria that differ: a person edited them, or this is another run's intent.
		if (theirs.sealed && theirs.sealed !== mine.sealed) return { code: 1, out: `INTENT: invalid — the PR holds other sealed criteria (${theirs.sealed}); a person decides which stand` };
		const next = upsertRegion(prBody, regionText(local));
		try {
			(writePr ?? ((pr, body) => execFileSync("gh", ["pr", "edit", pr, "--body-file", "-"], { input: body, encoding: "utf8" })))(a.pr, next);
		} catch (e) {
			return { code: 2, err: `intent: cannot write the PR body: ${e.message.split("\n")[0]}` };
		}
		return { code: 0, out: `PUBLISHED: ${mine.criteria.length} criteria (Sealed: ${mine.sealed})` };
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
		const humans = intent.criteria.filter((c) => c.proof === "human").map((c) => c.id);
		const runtime = intent.criteria.filter((c) => RUNTIME_METHODS.includes(c.proof)).map((c) => c.id);
		const seal = intent.sealed === null ? "unsealed" : `sealed ${intent.sealed}`;
		return { code: 0, out: `INTENT: ok — ${intent.criteria.length} criteria (${humans.length} need a human${humans.length ? `: ${humans.join(",")}` : ""}; ${runtime.length} need a runtime${runtime.length ? `: ${runtime.join(",")}` : ""}; ${seal})` };
	}
	if (typeof a.since !== "string" || !a.since.trim()) return { code: 2, err: "intent: --affected needs --since <sha>" };
	if (typeof a.head === "string" && !a.head.trim()) return { code: 2, err: "intent: --head must not be empty" };
	const shared = typeof a.shared === "string" ? [...DEFAULT_SHARED, ...list(a.shared)] : DEFAULT_SHARED;
	const given = a["changed-file"].filter((f) => typeof f === "string");
	const failed = typeof a.failed === "string" ? list(a.failed) : [];
	const unknown = failed.find((id) => !intent.criteria.some((c) => c.id === id));
	if (unknown) return { code: 2, err: `intent: --failed names ${unknown}, which is not in the intent region` };
	try {
		const changed = given.length ? given : gitChanged(a.since, typeof a.head === "string" ? a.head : "HEAD", cwd);
		const r = affected({ criteria: intent.criteria, changed, failed, shared });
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
	const owned = ["--body-file", f("owned.md")];

	t("valid body names the human and runtime criteria", ["--check", "--body-file", f("valid.md")], "INTENT: ok — 3 criteria (1 need a human: AC-3; 1 need a runtime: AC-1; unsealed)", 0);
	t("duplicate id is invalid", ["--check", "--body-file", f("duplicate-id.md")], /^INTENT: invalid — duplicate id AC-2$/, 1);
	t("unknown proof method is invalid", ["--check", "--body-file", f("bad-proof.md")], /unknown proof method "manual"/, 1);
	t("missing Done line is invalid", ["--check", "--body-file", f("no-done.md")], "INTENT: invalid — missing Done when: line", 1);
	t("no region is invalid", ["--check", "--body-file", f("no-region.md")], /no intent region/, 1);
	t("unclosed region is invalid", ["--check", "--body-file", f("unclosed.md")], /no closing/, 1);
	t("a row with no surface is unparsable", ["--check", "--body-file", f("no-surface.md")], /unparsable row: - AC-1 Admin/, 1);
	t("a criterion line that is not a - row is invalid", ["--check", "--body-file", f("star-row.md")], /^INTENT: invalid — unparsable row: \* AC-2/, 1);
	t("two intent regions are invalid", ["--check", "--body-file", f("two-regions.md")], "INTENT: invalid — more than one intent region", 1);
	t("two Done lines are invalid", ["--check", "--body-file", f("two-done.md")], "INTENT: invalid — more than one Done when: line", 1);
	t("✗ a marker quoted in prose is not a second region", ["--check", "--body-file", f("quoted-marker.md")], /^INTENT: ok — 1 criteria \(0 need a human; /, 0);

	// Seal, tamper, publish: a scratch copy, since --seal writes the file.
	{
		const dir = mkdtempSync(join(tmpdir(), "intent-seal-"));
		try {
			const body = (rows) => `intro\n<!-- intent:v1 -->\nDone when: the docs say x.\n${rows}\n<!-- /intent -->\n`;
			const p = join(dir, "intent.md");
			writeFileSync(p, body("- AC-1 [docs:README.md]{README.md} README says x — proof: test `grep -q x README.md`"));
			t("a test row with a command parses", ["--check", "--body-file", p], /^INTENT: ok — 1 criteria \(0 need a human; 0 need a runtime; unsealed\)$/, 0);
			t("--seal writes the seal", ["--seal", "--body-file", p], /^SEALED: [0-9a-f]{12}$/, 0);
			const hash = readFileSync(p, "utf8").match(/Sealed: (\S+)/)[1];
			t("a sealed region checks as sealed", ["--check", "--body-file", p], `INTENT: ok — 1 criteria (0 need a human; 0 need a runtime; sealed ${hash})`, 0);
			t("--seal is idempotent", ["--seal", "--body-file", p], `SEALED: ${hash}`, 0);
			const sealedText = readFileSync(p, "utf8");
			writeFileSync(join(dir, "prose.md"), sealedText.replace("intro", "changed prose").replace("<!-- /intent -->", "A note inside the region.\n<!-- /intent -->"));
			t("prose edits keep the seal", ["--check", "--body-file", join(dir, "prose.md")], /sealed /, 0);
			writeFileSync(join(dir, "box.md"), sealedText.replace("- AC-1", "- [x] AC-1"));
			t("ticking a checkbox keeps the seal", ["--check", "--body-file", join(dir, "box.md")], /sealed /, 0);
			writeFileSync(join(dir, "weak.md"), sealedText.replace("README says x", "README mentions x"));
			t("✗ rewording a sealed criterion fails", ["--check", "--body-file", join(dir, "weak.md")], /^INTENT: invalid — criteria changed after sealing/, 1);
			writeFileSync(join(dir, "cmd.md"), sealedText.replace("grep -q x README.md", "true"));
			t("✗ swapping a sealed command for `true` fails", ["--check", "--body-file", join(dir, "cmd.md")], /criteria changed after sealing/, 1);
			writeFileSync(join(dir, "drop.md"), sealedText.replace("Done when: the docs say x.", "Done when: the docs say x.\n- AC-2 [docs:README.md]{README.md} README says y — proof: test `grep -q y README.md`"));
			t("✗ adding a criterion after sealing fails", ["--check", "--body-file", join(dir, "drop.md")], /criteria changed after sealing/, 1);
			writeFileSync(join(dir, "bare.md"), body("- AC-1 [lib:x]{x/**} X works — proof: test"));
			t("✗ a test proof with no command cannot be sealed", ["--seal", "--body-file", join(dir, "bare.md")], /AC-1: a test proof needs its command/, 1);
			writeFileSync(join(dir, "uicmd.md"), body("- AC-1 [ui:/x]{x/**} X shows — proof: ui `true`"));
			t("✗ a command on a ui proof is invalid", ["--check", "--body-file", join(dir, "uicmd.md")], /only a test proof takes a command/, 1);

			let written = null;
			const pr = "https://github.com/a/b/pull/1";
			const io = (prBody) => ({ readPr: () => prBody, writePr: (_, b) => { written = b; } });
			t("--publish adds the region to a PR body", ["--publish", "--pr", pr, "--body-file", p], /^PUBLISHED: 1 criteria \(Sealed: /, 0, io("## Summary\nDoes x.\n"));
			const ok1 = written?.startsWith("## Summary\nDoes x.\n\n<!-- intent:v1 -->") && written.includes(`Sealed: ${hash}`) && !written.includes("intro");
			if (!ok1) failed++;
			console.log(`${ok1 ? "PASS" : "FAIL"}: --publish keeps the PR's prose and copies only the region`);
			t("--publish replaces an unsealed region in place", ["--publish", "--pr", pr, "--body-file", p], /^PUBLISHED/, 0, io("a\n<!-- intent:v1 -->\nDone when: old.\n- AC-1 [lib:x] old — proof: test\n<!-- /intent -->\nb\n"));
			const ok2 = written?.startsWith("a\n<!-- intent:v1 -->") && written.endsWith("<!-- /intent -->\nb\n") && !written.includes("old");
			if (!ok2) failed++;
			console.log(`${ok2 ? "PASS" : "FAIL"}: --publish replaces the region and keeps the text around it`);
			written = null;
			t("✗ --publish refuses to overwrite other sealed criteria", ["--publish", "--pr", pr, "--body-file", p], /the PR holds other sealed criteria/, 1, io(sealedText.replace(hash, "000000000000").replace("README says x", "README says z")));
			const ok3 = written === null;
			if (!ok3) failed++;
			console.log(`${ok3 ? "PASS" : "FAIL"}: a refused publish writes nothing`);
			t("✗ --publish refuses an unsealed body", ["--publish", "--pr", pr, "--body-file", join(dir, "bare.md")], /not sealed/, 1, io(""));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	t("an empty --since is a usage error", ["--affected", "--since", "", ...owned], /needs --since/, 2);
	t("unowned changed file widens to all", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "docs/unrelated.md"], "AFFECTED: all — docs/unrelated.md is owned by no criterion", 0);
	t("lockfile change widens to all", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "pnpm-lock.yaml"], "AFFECTED: all — shared file pnpm-lock.yaml changed", 0);
	t("nested package.json widens to all", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/package.json"], /^AFFECTED: all — shared file apps\/api\/package\.json/, 0);
	t("--shared adds a glob", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/sso/enable.ts", "--shared", "apps/api/**"], /^AFFECTED: all — shared/, 0);
	t("an owned change lists only its criterion", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/sso/enable.ts"], "AFFECTED: AC-2 — AC-2 apps/api/sso/enable.ts changed", 0);
	t("--failed adds a criterion whose files did not change", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/sso/enable.ts", "--failed", "AC-3"], "AFFECTED: AC-2,AC-3 — AC-2 apps/api/sso/enable.ts changed; AC-3 failed", 0);
	t("--failed naming an unknown id is a usage error", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/sso/enable.ts", "--failed", "AC-9"], /AC-9, which is not in the intent region/, 2);
	t("one file owned by two criteria re-proves both", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/web/settings/sso/copy.ts"], /^AFFECTED: AC-1,AC-4 — /, 0);
	t("a criterion with no owned files widens to all", ["--affected", "--since", "aaaaaaa", "--body-file", f("valid.md"), "--changed-file", "apps/api/sso/enable.ts"], /^AFFECTED: all — AC-\d has no owned files$/, 0);
	{
		const r = affected({ criteria: parseIntent(readFileSync(f("owned.md"), "utf8")).criteria, changed: [] });
		const ok = !r.all && r.ids.length === 0 && r.reason === "no criterion's files changed";
		if (!ok) failed++;
		console.log(`${ok ? "PASS" : "FAIL"}: no change and no failure re-proves nothing`);
	}
	t("no mode is a usage error", ["--body-file", f("valid.md")], /exactly one/, 2);
	t("--proven is gone: the verify report decides proof", ["--proven", "--head", "aaaaaaa", ...owned], /exactly one/, 2);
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
		t("git diff supplies the changed files", ["--affected", "--since", base, "--head", head, ...owned], "AFFECTED: AC-2 — AC-2 apps/api/sso/enable.ts changed", 0, { cwd: dir });
		// The file moves into another criterion's folder: without --no-renames only the new path is listed,
		// so AC-1, which owned the old path, would not be proven again.
		const moveBody = join(dir, "move.md");
		writeFileSync(moveBody, `<!-- intent:v1 -->\nDone when: x.\n- AC-1 [ui:/a]{apps/web/**} A — proof: ui\n- AC-2 [lib:b]{lib/**} B — proof: test\n<!-- /intent -->\n`);
		execFileSync("mkdir", ["-p", join(dir, "lib")]);
		g("mv", "apps/web/settings/sso/Toggle.tsx", "lib/Toggle.tsx");
		g("commit", "-qm", "move");
		const moved = g("rev-parse", "HEAD");
		t("a moved file re-proves the criterion that owned its old path", ["--affected", "--since", head, "--head", moved, "--body-file", moveBody], "AFFECTED: AC-1,AC-2 — AC-1 apps/web/settings/sso/Toggle.tsx changed; AC-2 lib/Toggle.tsx changed", 0, { cwd: dir });
		t("a bad sha is a git error", ["--affected", "--since", "deadbeef", ...owned], /git diff failed/, 2, { cwd: dir });
	} finally {
		rmSync(dir, { recursive: true, force: true });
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
