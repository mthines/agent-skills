#!/usr/bin/env node
// redesign.test.mjs — acceptance cases for atelier's builder-neutral run: verification is configuration, proof rows
// come only from a script that ran the proof, a person's word is recorded, loops are four fixed edges the script
// picks from the gate's own line, the builder is personal unless the repo pins it, and setup proposes a preset.
// One case is one criterion, run through the scripts' own command lines or exports.
//
//   node redesign.test.mjs                 run every case
//   node redesign.test.mjs <case> [...]    run the named cases; an unknown name fails
//   node redesign.test.mjs --self-test     every case (L1 G114)
//
// Exit 0 when every case run held, 1 otherwise.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const load = (name) => import(new URL(name, import.meta.url));
const PR = "https://github.com/acme/web/pull/41";
// A throwaway HOME, so no child (or a gh it calls) reads the person's profile or writes state into the checkout.
const HOME = mkdtempSync(join(tmpdir(), "atelier-redesign-home-"));
process.on("exit", () => rmSync(HOME, { recursive: true, force: true }));
const ENV = { PATH: process.env.PATH, HOME, ATELIER_TELEMETRY: "off", ATELIER_HARNESS: "claude-code", AW_ENV_FILE: "off" };
const node = (file, args, { cwd, env = {} } = {}) => spawnSync(process.execPath, [script(file), ...args], { cwd, encoding: "utf8", env: { ...ENV, ...env } });
const out = (r) => `${r.stdout}${r.stderr}`.trim();

const INTENT = [
	"## Summary",
	"",
	"<!-- intent:v1 -->",
	"Done when: the export endpoint and its formatter work and design approves the copy.",
	"- AC-1 [api:GET /export]{src/api/**} Returns a CSV for an admin — proof: test",
	"- AC-2 [lib:format]{src/format/**} Escapes commas in fields — proof: test",
	"- AC-3 [human:design]{src/ui/**} The empty-state copy reads well — proof: human",
	"<!-- /intent -->",
	"",
].join("\n");

// A git repo whose atelier.yml names a command verifier; AC-n fails while the file `fail-AC-n` exists.
function repo({ verify = "command:node verify.mjs", build = null } = {}) {
	const d = mkdtempSync(join(tmpdir(), "atelier-redesign-"));
	const git = (...a) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: d, encoding: "utf8" }).trim();
	git("init", "-q");
	mkdirSync(join(d, "src", "api"), { recursive: true });
	mkdirSync(join(d, "src", "format"), { recursive: true });
	mkdirSync(join(d, ".agents", "aw"), { recursive: true });
	writeFileSync(join(d, "src", "api", "export.ts"), "a\n");
	writeFileSync(join(d, "src", "format", "csv.ts"), "a\n");
	writeFileSync(join(d, "verify.mjs"), "import { existsSync } from 'node:fs';\nprocess.exit(existsSync(`fail-${process.env.INTENT_AC}`) ? 1 : 0);\n");
	const adapters = [build && `  build: ${build}`, verify && `  verify: ${verify}`].filter(Boolean);
	writeFileSync(join(d, ".agents", "aw", "atelier.yml"), `version: 1\n${adapters.length ? `adapters:\n${adapters.join("\n")}\n` : ""}`);
	git("add", ".");
	git("commit", "-qm", "a");
	return { d, git, head: () => git("rev-parse", "HEAD"), body: join(d, "pr.md") };
}

// The run's state comment with Build and Ready recorded, as `atelier.mjs next` reads it.
async function stateFile(dir, head) {
	const { render } = await load("./state.mjs");
	const s = { v: 1, pr: PR, stage: "ready", refusal: null, stages: { build: { decision: "proceed", at: "2026-12-01T10:00:00.000Z", sha: head, reason: "" } } };
	const f = join(dir, "state.md");
	writeFileSync(f, `${render(s)}\n`);
	return f;
}

const CASES = {
	// ── Verification is configuration ──
	async "verify-aw-unchanged"() {
		const { proofCheck } = await load("./prove.mjs");
		const body = `${INTENT}<!-- intent-report:v1 -->\n- AC-1 pass @abc1234 — run: node verify.mjs exit 0\n<!-- /intent-report -->\n`;
		const p = await proofCheck({ body, comments: [], head: "abc1234", verifier: "aw-verify", ui: true });
		return [p.length > 0, `with verify: aw-verify an intent-report region never stands in for the verify report: ${JSON.stringify(p)}`];
	},
	"verify-command-runs"() {
		const r = repo();
		try {
			writeFileSync(r.body, INTENT);
			const run = node("prove.mjs", ["--run", "--body-file", r.body, "--head", r.head(), "--repo-dir", r.d]);
			const body = readFileSync(r.body, "utf8");
			const rows = body.match(/^- AC-\d .*$/gm)?.filter((l) => / @[0-9a-f]{7}/.test(l)) ?? [];
			const ok = run.status === 0 && rows.length === 2 && rows.every((l) => / pass @[0-9a-f]{40} — run: node verify\.mjs exit 0$/.test(l)) && !/AC-3 pass/.test(body);
			return [ok, `the configured command runs once per non-human criterion and the script writes each row:\n${out(run)}\n${rows.join("\n")}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); }
	},
	"verify-command-fail-loops"() {
		const r = repo();
		try {
			writeFileSync(r.body, INTENT);
			writeFileSync(join(r.d, "fail-AC-2"), "");
			node("prove.mjs", ["--run", "--body-file", r.body, "--head", r.head(), "--repo-dir", r.d]);
			const check = node("prove.mjs", ["--check", "--body-file", r.body, "--head", r.head(), "--repo-dir", r.d]);
			const line = check.stdout.trim().split("\n").at(-1);
			return [check.status === 1 && /^PROOF: fail — AC-2 failed/.test(line), `a failing command is a fail row and a PROOF: fail line:\n${out(check)}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); }
	},
	"verify-handwritten-refused"() {
		const r = repo();
		try {
			const h = r.head();
			writeFileSync(r.body, `${INTENT}<!-- intent-report:v1 -->\n- AC-1 pass @${h} — evidence: I ran it and it worked\n- AC-2 pass @${h} — run: pnpm test exit 0\n- AC-3 pass @${h} — human: @mads\n<!-- /intent-report -->\n`);
			const check = node("prove.mjs", ["--check", "--body-file", r.body, "--head", h, "--repo-dir", r.d]);
			const ok = check.status === 1 && /AC-1/.test(check.stdout) && /AC-2/.test(check.stdout) && /^PROOF: incomplete/m.test(check.stdout);
			return [ok, `a row the configured verifier did not write is not proof, even one naming another command:\n${out(check)}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); }
	},
	"verify-human-needs-word"() {
		const r = repo();
		try {
			writeFileSync(r.body, INTENT);
			node("prove.mjs", ["--run", "--body-file", r.body, "--head", r.head(), "--repo-dir", r.d]);
			const before = node("prove.mjs", ["--check", "--body-file", r.body, "--head", r.head(), "--repo-dir", r.d]);
			const word = node("prove.mjs", ["--human", "AC-3", "--by", "@mads", "--head", r.head(), "--body-file", r.body]);
			const after = node("prove.mjs", ["--check", "--body-file", r.body, "--head", r.head(), "--repo-dir", r.d]);
			const noBy = node("prove.mjs", ["--human", "AC-3", "--head", r.head(), "--body-file", r.body]);
			const ok = before.status === 3 && /^PROOF: human — AC-3/m.test(before.stdout) && word.status === 0 && after.status === 0 && /^PROOF: ok/m.test(after.stdout) && noBy.status === 2;
			return [ok, `a human criterion holds only on a recorded person's word, and --by is required:\n${out(before)}\n${out(word)}\n${out(after)}\n${out(noBy)}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); }
	},
	"verify-none-asks-person"() {
		const r = repo({ verify: "none" });
		try {
			writeFileSync(r.body, INTENT);
			const run = node("prove.mjs", ["--run", "--body-file", r.body, "--head", r.head(), "--repo-dir", r.d]);
			const check = node("prove.mjs", ["--check", "--body-file", r.body, "--head", r.head(), "--repo-dir", r.d]);
			const ok = check.status === 3 && /^PROOF: human — AC-1, AC-2, AC-3\b/m.test(check.stdout);
			return [ok, `with verify: none every criterion needs a person's word:\n${out(run)}\n${out(check)}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); }
	},
	"reprove-only-affected"() {
		const r = repo();
		try {
			const h1 = r.head();
			writeFileSync(r.body, INTENT);
			node("prove.mjs", ["--run", "--body-file", r.body, "--head", h1, "--repo-dir", r.d]);
			node("prove.mjs", ["--human", "AC-3", "--by", "@mads", "--head", h1, "--body-file", r.body]);
			writeFileSync(join(r.d, "src", "format", "csv.ts"), "b\n");
			r.git("commit", "-qam", "b");
			const h2 = r.head();
			const stale = node("prove.mjs", ["--check", "--body-file", r.body, "--head", h2, "--repo-dir", r.d]);
			const aff = spawnSync(process.execPath, [fileURLToPath(new URL("../../intent/scripts/intent.mjs", import.meta.url)), "--affected", "--since", h1, "--body-file", r.body], { cwd: r.d, encoding: "utf8" });
			const ids = aff.stdout.match(/AC-\d/g) ?? [];
			const rerun = node("prove.mjs", ["--run", "--only", ids.join(","), "--body-file", r.body, "--head", h2, "--repo-dir", r.d]);
			const after = node("prove.mjs", ["--check", "--body-file", r.body, "--head", h2, "--repo-dir", r.d]);
			const body = readFileSync(r.body, "utf8");
			const ok = stale.status === 1 && /AC-2 carried from/.test(stale.stdout) && !/AC-1 carried/.test(stale.stdout)
				&& JSON.stringify([...new Set(ids)]) === '["AC-2"]' && after.status === 0
				&& body.includes(`AC-1 pass @${h1}`) && body.includes(`AC-2 pass @${h2}`) && body.includes(`AC-3 pass @${h1}`);
			return [ok, `after a loop only the affected criterion is proven again; the rest carry:\n${out(stale)}\n${out(aff)}\n${out(rerun)}\n${out(after)}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); }
	},

	// ── The builder: the repo pins it, or each person picks it ──
	async "builder-repo-wins"() {
		const r = repo({ build: "aw", verify: null });
		const home = mkdtempSync(join(tmpdir(), "atelier-home-"));
		try {
			mkdirSync(join(home, ".config", "atelier"), { recursive: true });
			writeFileSync(join(home, ".config", "atelier", "profile.yml"), "builder: session\n");
			const { loadLayered, resolveAdapters } = await load("./config.mjs");
			const { config, provenance } = await loadLayered(r.d, { home, env: {} });
			const a = resolveAdapters(config, { provenance, awInstalled: true });
			return [a.build.value === "aw" && /atelier\.yml/.test(a.build.source), `a builder the repo pins wins over a person's profile: ${JSON.stringify(a.build)}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
	},
	async "builder-profile-fills"() {
		const r = repo({ verify: null });
		const home = mkdtempSync(join(tmpdir(), "atelier-home-"));
		try {
			mkdirSync(join(home, ".config", "atelier"), { recursive: true });
			writeFileSync(join(home, ".config", "atelier", "profile.yml"), "builder: skill:my-flow\n");
			const { loadLayered, resolveAdapters } = await load("./config.mjs");
			const fromFile = resolveAdapters((await loadLayered(r.d, { home, env: {} })).config, { awInstalled: true, provenance: (await loadLayered(r.d, { home, env: {} })).provenance });
			const fromEnv = await loadLayered(r.d, { home: join(home, "none"), env: { ATELIER_BUILDER: "session" } });
			const none = resolveAdapters((await loadLayered(r.d, { home: join(home, "none"), env: {} })).config, { awInstalled: false });
			const ok = fromFile.build.value === "skill:my-flow" && /profile\.yml/.test(fromFile.build.source) && fromEnv.config.adapters?.build === "session" && none.build.value === "session";
			return [ok, `an unpinned builder comes from the person (file, or ATELIER_BUILDER on Amp), else aw when installed, else session: ${JSON.stringify([fromFile.build, fromEnv.config.adapters, none.build])}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
	},
	async "profile-builder-only"() {
		const r = repo({ verify: null });
		const home = mkdtempSync(join(tmpdir(), "atelier-home-"));
		try {
			mkdirSync(join(home, ".config", "atelier"), { recursive: true });
			writeFileSync(join(home, ".config", "atelier", "profile.yml"), "builder: session\nloops:\n  ready.ci-red: { max: 9 }\n");
			writeFileSync(join(r.d, ".agents", "aw", "atelier.local.yml"), "adapters:\n  build: command:make pr\n");
			const { loadLayered } = await load("./config.mjs");
			let err = "";
			try { await loadLayered(r.d, { home, env: {} }); } catch (e) { err = e.message; }
			writeFileSync(join(home, ".config", "atelier", "profile.yml"), "builder: session\n");
			const { config } = await loadLayered(r.d, { home, env: {} });
			return [/loops/.test(err) && /builder/.test(err) && config.adapters?.build === "session", `a profile holds only the builder, and atelier.local.yml is never read: ${err} · ${JSON.stringify(config.adapters)}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
	},
	"init-records-builder"() {
		const home = mkdtempSync(join(tmpdir(), "atelier-home-"));
		try {
			const local = node("init.mjs", ["--complete", "--telemetry", "disabled", "--builder", "session"], { env: { HOME: home } });
			const file = join(home, ".config", "atelier", "profile.yml");
			const amp = node("init.mjs", ["--complete", "--telemetry", "disabled", "--builder", "aw"], { env: { HOME: home, ATELIER_HARNESS: "amp" } });
			const bad = node("init.mjs", ["--complete", "--telemetry", "disabled", "--builder", "cursor"], { env: { HOME: home } });
			const ok = local.status === 0 && existsSync(file) && readFileSync(file, "utf8").trim() === "builder: session"
				&& /ATELIER_BUILDER=aw/.test(amp.stdout) && bad.status === 2;
			return [ok, `init records the person's builder (a file locally, a personal setting on Amp) and refuses an unknown one:\n${out(local)}\n${out(amp)}\n${out(bad)}`];
		} finally { rmSync(home, { recursive: true, force: true }); }
	},

	// ── Setup proposes a preset; the repo file stays neutral otherwise ──
	async "setup-preset"() {
		const dirs = [mkdtempSync(join(tmpdir(), "atelier-setup-")), mkdtempSync(join(tmpdir(), "atelier-setup-")), mkdtempSync(join(tmpdir(), "atelier-setup-"))];
		try {
			const file = (d) => join(d, ".agents", "aw", "atelier.yml");
			const ask = node("config.mjs", ["--setup", "--repo-dir", dirs[0]]);
			const aw = node("config.mjs", ["--setup", "--repo-dir", dirs[1], "--preset", "aw", "--flags", "yes"]);
			const none = node("config.mjs", ["--setup", "--repo-dir", dirs[2], "--preset", "none", "--flags", "no"]);
			const { parseRepoConfig, validate, loadSchema } = await load("./config.mjs");
			const awDoc = existsSync(file(dirs[1])) ? await parseRepoConfig(readFileSync(file(dirs[1]), "utf8")) : null;
			const noneText = existsSync(file(dirs[2])) ? readFileSync(file(dirs[2]), "utf8") : "";
			const half = mkdtempSync(join(tmpdir(), "atelier-setup-"));
			dirs.push(half);
			const presetOnly = node("config.mjs", ["--setup", "--repo-dir", half, "--preset", "aw"]);
			const older = mkdtempSync(join(tmpdir(), "atelier-setup-"));
			dirs.push(older);
			mkdirSync(join(older, ".agents", "aw"), { recursive: true });
			const olderText = "# ours\nversion: 1\nautonomy: auto\nstages:\n  merge:\n    approval:\n      wait_for: [bot]\nchecks: []\nhuman: []\n";
			writeFileSync(file(older), olderText);
			const olderAsk = node("config.mjs", ["--setup", "--repo-dir", older]);
			const olderUnasked = readFileSync(file(older), "utf8") === olderText;
			node("config.mjs", ["--setup", "--repo-dir", older, "--preset", "none", "--flags", "no"]);
			const olderDoc = await parseRepoConfig(readFileSync(file(older), "utf8"));
			const olderAgain = node("config.mjs", ["--setup", "--repo-dir", older]);
			const olderOk = /^SETUP_ASK: preset aw\|none\b/m.test(olderAsk.stdout) && /^SETUP_ASK: flags yes\|no\b/m.test(olderAsk.stdout) && olderUnasked
				&& olderDoc.stages.merge.flags === false && JSON.stringify(olderDoc.stages.merge.approval.wait_for) === '["bot"]' && !("adapters" in olderDoc)
				&& /SETUP: unchanged/.test(olderAgain.stdout) && !/SETUP_ASK/.test(olderAgain.stdout);
			const ok = /^SETUP_ASK: preset aw\|none\b/m.test(ask.stdout) && /^SETUP_ASK: flags yes\|no\b/m.test(ask.stdout) && !existsSync(file(dirs[0]))
				&& /^SETUP_ASK: flags yes\|no\b/m.test(presetOnly.stdout) && !/SETUP_ASK: preset/.test(presetOnly.stdout) && !existsSync(file(half))
				&& awDoc?.stages?.merge?.flags === true && /flags: false/.test(noneText)
				&& awDoc?.adapters?.build === "aw" && awDoc?.adapters?.verify === "aw-verify" && validate(loadSchema(), awDoc).length === 0
				&& noneText && !/adapters/.test(noneText) && olderOk;
			return [ok, `a fresh repo is asked for a preset and whether it uses flags; aw pins aw and aw-verify, none pins nothing; a file from before the questions is asked once:\n${out(ask)}\n${out(olderAsk)}\n${out(olderAgain)}\n${out(aw)}\n${out(none)}`];
		} finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
	},
	async "no-flags-gate"() {
		const d = mkdtempSync(join(tmpdir(), "atelier-noflags-"));
		try {
			mkdirSync(join(d, ".agents", "aw"), { recursive: true });
			spawnSync("git", ["init", "-q"], { cwd: d });
			writeFileSync(join(d, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  merge:\n    flags: false\n    flag_policy:\n      migration_globs: [\"db/**\"]\n");
			mkdirSync(join(d, "db"));
			writeFileSync(join(d, "db", "1.sql"), "ALTER TABLE t ADD COLUMN c text;\n");
			writeFileSync(join(d, "body.md"), "x\n");
			const gate = (path, type) => {
				writeFileSync(join(d, "f.json"), JSON.stringify({ files: [{ path, additions: 2, deletions: 1, changeType: type }] }));
				return node("merge-gate.mjs", ["--files", path, "--files-json", join(d, "f.json"), "--body-file", join(d, "body.md"), "--contract-only", "--repo-dir", d]);
			};
			const mig = gate("db/1.sql", "ADDED"), ui = gate("src/Button.tsx", "MODIFIED");
			const last = (r) => r.stdout.trim().split("\n").at(-1);
			const ok = /^MERGE_GATE: refuse — a one-way change needs a person's approval: db\/1\.sql/.test(last(mig)) && !/flag/i.test(last(mig))
				&& /^MERGE_GATE: pass — a plain revert undoes this change/.test(last(ui)) && !/flag/i.test(last(ui));
			return [ok, `flags: false: a migration waits for a person and a UI change merges, neither mentions flags:\n${last(mig)}\n${last(ui)}`];
		} finally { rmSync(d, { recursive: true, force: true }); }
	},
	async "revert-proof"() {
		const d = mkdtempSync(join(tmpdir(), "atelier-revert-"));
		try {
			const g = (...a) => spawnSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", "-c", "commit.gpgsign=false", ...a], { cwd: d, encoding: "utf8" });
			g("init", "-q"); writeFileSync(join(d, "f"), "a\n"); g("add", "."); g("commit", "-qm", "base");
			writeFileSync(join(d, "f"), "b\n"); g("commit", "-qam", "change"); const m = g("rev-parse", "HEAD").stdout.trim();
			g("revert", "--no-edit", m); const r = g("rev-parse", "HEAD").stdout.trim();
			mkdirSync(join(d, ".agents", "aw"), { recursive: true });
			writeFileSync(join(d, ".agents", "aw", "atelier.yml"), "version: 1\nadapters:\n  verify: none\n");
			const pr = join(d, "pr.md");
			writeFileSync(pr, "x\n<!-- intent:v1 -->\nDone when: reverted.\n- AC-1 [lib:revert]{**} The revert undoes the change exactly — proof: test\n<!-- /intent -->\n");
			const prove = node("atelier.mjs", ["prove", "--revert", m, "--head", r, "--body-file", pr, "--repo-dir", d]);
			const check = node("atelier.mjs", ["prove", "--check", "--head", r, "--body-file", pr, "--repo-dir", d]);
			writeFileSync(pr, readFileSync(pr, "utf8").replace(`revert: ${m}`, "revert: 0000000"));
			const forged = node("atelier.mjs", ["prove", "--check", "--head", r, "--body-file", pr, "--repo-dir", d]);
			const ok = /PROVE: AC-1 pass/.test(prove.stdout) && check.status === 0 && /PROOF: ok/.test(check.stdout) && forged.status !== 0;
			return [ok, `verify: none still proves a revert by git, and a row naming another sha is refused:\n${out(prove)}\n${out(check)}\n${out(forged)}`];
		} finally { rmSync(d, { recursive: true, force: true }); }
	},
	async "examples-valid"() {
		const { parseRepoConfig, validate, loadSchema } = await load("./config.mjs");
		const problems = [];
		for (const f of ["atelier.aw.example.yml", "atelier.session.example.yml", "atelier.example.yml"]) {
			const doc = await parseRepoConfig(readFileSync(fileURLToPath(new URL(`../${f}`, import.meta.url)), "utf8"));
			problems.push(...validate(loadSchema(), doc).map((e) => `${f}: ${e}`));
		}
		return [problems.length === 0, `every shipped example validates against the schema: ${problems.join("; ")}`];
	},

	// ── Loops: four edges, picked by the script from the gate's own line ──
	async "loop-edges"() {
		const { EDGES, loopTable } = await load("./atelier.mjs");
		const { validate, loadSchema } = await load("./config.mjs");
		const withTo = validate(loadSchema(), { version: 1, loops: { "verify.fail": { to: "ready", max: 1 } } });
		const budget = validate(loadSchema(), { version: 1, budget: { attempts: 3 } });
		const ok = JSON.stringify(EDGES) === '["verify.fail","ready.ci-red","ready.review","merge.gate"]' && withTo.length > 0 && budget.length > 0
			&& loopTable({ loops: { "ready.ci-red": { max: 1 } } })["ready.ci-red"].to === "ready";
		return [ok, `four fixed edges; a repo sets only max, never to or a budget: ${JSON.stringify(EDGES)} · ${withTo} · ${budget}`];
	},
	async "edge-from-line"() {
		const { edgeOf } = await load("./atelier.mjs");
		const want = {
			"PROOF: fail — AC-2 failed": "verify.fail",
			"CI: red — 1 failing: l1": "ready.ci-red",
			"review: Stop reason: cap-reached — 2 fixable threads open": "ready.review",
			"review: Stop reason: no-progress": "ready.review",
			"MERGE_GATE: refuse — review threads open: 1 unresolved": "merge.gate",
			"MERGE_GATE: refuse — CI red at abc1234: 1 failing: e2e": "ready.ci-red",
			"MERGE_GATE: refuse — no proof the criteria hold: AC-1 carried from abc1234 but src/x.ts changed": "merge.gate",
			"MERGE_GATE: refuse — no proof the criteria hold: AC-3 needs a person's word (proof: human)": null,
			"MERGE_GATE: refuse — user-visible diff, a flag is required: src/app/page.tsx": null,
			"PROOF: human — AC-4": null,
			"CHECKS: human — infra rule matched": null,
			"CI: pending — 1 still running: l1": null,
			"MERGE_GATE: refuse — CI pending at abc1234: 1 still running": null,
		};
		const wrong = Object.entries(want).filter(([l, e]) => edgeOf(l) !== e).map(([l, e]) => `${l} → ${edgeOf(l)} (want ${e})`);
		return [wrong.length === 0, `the script, not the agent, names the edge from the gate's line:\n${wrong.join("\n")}`];
	},
	async "next-loops-and-stops"() {
		const dir = mkdtempSync(join(tmpdir(), "atelier-next-"));
		try {
			const f = await stateFile(dir, "abc1234");
			const o = join(dir, "next.md");
			const loop = node("atelier.mjs", ["next", "--head", "abc1234", "--body-file", f, "--failure-line", "PROOF: fail — AC-2 failed", "--out", o, "--pr", PR, "--repo-dir", dir]);
			const human = node("atelier.mjs", ["next", "--head", "abc1234", "--body-file", f, "--failure-line", "PROOF: human — AC-3", "--out", o, "--pr", PR, "--repo-dir", dir]);
			const ok = loop.status === 0 && /^NEXT: loop verify\.fail → build \(1\/1\)/.test(loop.stdout) && /intent\.mjs --affected --since abc1234/.test(loop.stdout)
				&& human.status === 3 && /^NEEDS_YOU: review — PROOF: human — AC-3/m.test(human.stdout) && !/loop/.test(human.stdout);
			return [ok, `a fail loops back to build naming the re-proof; a human criterion stops for review, never a loop:\n${out(loop)}\n${out(human)}`];
		} finally { rmSync(dir, { recursive: true, force: true }); }
	},
	async "retry-once"() {
		const { decideLoop, retryStopped, loopTable } = await load("./atelier.mjs");
		const table = loopTable();
		const base = { v: 1, pr: PR, stages: {} };
		let r = decideLoop(base, { line: "CI: red — 1 failing: a", head: "a1a1a1a", table });
		r = decideLoop(r.state, { line: "CI: red — 1 failing: b", head: "b2b2b2b", table });
		r = decideLoop(r.state, { line: "CI: red — 1 failing: c", head: "c3c3c3c", table });
		const capped = decideLoop(r.state, { line: "CI: red — 1 failing: d", head: "d4d4d4d", table });
		const { state: cleared, edges } = retryStopped(capped.state);
		const again = decideLoop(cleared, { line: "CI: red — 1 failing: e", head: "e5e5e5e", table });
		const noop = retryStopped(again.state);
		const ok = !capped.go && JSON.stringify(edges) === '["ready.ci-red"]' && again.go && /\(1\/3\)/.test(again.line) && noop.edges.length === 0 && noop.state.loops["ready.ci-red"].n === 1;
		return [ok, `--retry clears a stopped edge once; a second --retry on a running edge changes nothing: ${capped.line} · ${again.line} · ${JSON.stringify(noop.edges)}`];
	},
	async "retry-cli"() {
		const dir = mkdtempSync(join(tmpdir(), "atelier-retry-"));
		try {
			let f = await stateFile(dir, "abc1234");
			const o = join(dir, "next.md");
			const fail = (line, head) => {
				const r = node("atelier.mjs", ["next", "--head", head, "--body-file", f, "--failure-line", line, "--out", o, "--pr", PR, "--repo-dir", dir]);
				writeFileSync(f, readFileSync(o, "utf8"));
				return r;
			};
			fail("MERGE_GATE: refuse — review threads open: x", "a1a1a1a");
			const stop = fail("MERGE_GATE: refuse — review threads open: y", "b2b2b2b");
			const retry = node("atelier.mjs", ["next", "--head", "b2b2b2b", "--body-file", f, "--retry", "--out", o, "--pr", PR, "--repo-dir", dir]);
			writeFileSync(f, readFileSync(o, "utf8"));
			const after = fail("MERGE_GATE: refuse — review threads open: z", "c3c3c3c");
			const ok = stop.status === 3 && /stopped: max 1\/1/.test(stop.stdout) && retry.status === 0 && /^RETRY: cleared merge\.gate/m.test(retry.stdout) && after.status === 0 && /\(1\/1\)/.test(after.stdout);
			return [ok, `the user's --retry persists through the state comment, so the next failure loops again:\n${out(stop)}\n${out(retry)}\n${out(after)}`];
		} finally { rmSync(dir, { recursive: true, force: true }); }
	},

	// ── Hand-back, Needs you, and the flow picture ──
	"handback-head"() {
		const dir = mkdtempSync(join(tmpdir(), "atelier-hb-"));
		try {
			const f = join(dir, "handback.json");
			node("handback.mjs", ["--write", "--adapter", "session", "--pr", PR, "--head", "abc1234", "--tier", "Micro", "--evidence", "review=x", "--evidence", "pr=y", "--evidence", "proof=z", "--out", f]);
			const same = node("handback.mjs", ["--check", "--file", f, "--pr", PR, "--head", "abc1234def"]);
			const moved = node("handback.mjs", ["--check", "--file", f, "--pr", PR, "--head", "fff9999"]);
			return [same.status === 0 && moved.status === 1 && /HANDBACK: invalid — .*abc1234.*fff9999/.test(moved.stdout), `a hand-back for another head is invalid:\n${out(same)}\n${out(moved)}`];
		} finally { rmSync(dir, { recursive: true, force: true }); }
	},
	async "needs-you-from-kind"() {
		const { needsYou, NEEDS_YOU_TYPES } = await load("./lib.mjs");
		const ok = needsYou("blocked-env", "GITHUB_TOKEN not set") === "fix-env" && needsYou("blocked-env", "missing secret") === "fix-env"
			&& needsYou("needs-review") === "review" && needsYou("waiting-ci") === null && !NEEDS_YOU_TYPES.includes("provide");
		return [ok, `the request type comes from the hold kind alone, never the reason's words: ${JSON.stringify(NEEDS_YOU_TYPES)}`];
	},
	async "flow-from-tables"() {
		const r = repo();
		try {
			const f = join(r.d, "flow.html");
			const run = node("flow.mjs", ["--repo-dir", r.d, "--out", f], { env: { HOME: r.d } });
			const html = existsSync(f) ? readFileSync(f, "utf8") : "";
			const { EDGES } = await load("./atelier.mjs");
			const ok = run.status === 0 && EDGES.every((e) => html.includes(e)) && !/build\.gate|deliver\.red|>provide</.test(html) && html.includes("command:node verify.mjs");
			return [ok, `the flow draws every edge the driver has and only those, with the configured verifier:\n${out(run)}`];
		} finally { rmSync(r.d, { recursive: true, force: true }); }
	},
};

const names = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const unknown = names.filter((n) => !CASES[n]);
if (unknown.length) {
	console.error(`redesign.test: unknown case ${unknown.join(", ")} (have: ${Object.keys(CASES).join(", ")})`);
	process.exit(1);
}
const selected = process.argv.includes("--self-test") || !names.length ? Object.keys(CASES) : names;
let failed = 0;
for (const name of selected) {
	let ok = false;
	let detail = "";
	try {
		[ok, detail] = await CASES[name]();
	} catch (e) {
		detail = e.stack ?? e.message;
	}
	if (!ok) {
		failed++;
		console.error(`FAIL ${name}: ${detail}`);
	}
}
console.log(`redesign.test: ${selected.length - failed}/${selected.length} passed`);
process.exit(failed ? 1 : 0);
