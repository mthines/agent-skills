#!/usr/bin/env node
// prove.mjs — Verify's gate for whichever verifier the repo configures (`adapters.verify`, rules/verification.md):
//   aw-verify      the verify report aw-verify writes, judged by its own verify-comment.mjs (shape, UI spec, every
//                  criterion proven, media fresh at the head).
//   command:<cmd>  atelier runs <cmd> once per criterion and writes each verdict row itself; exit 0 is pass, 1 fail.
//   none           no verifier: every criterion needs a person's word.
// A person's word (`--human`) proves any criterion, and is the only proof a `proof: human` criterion takes.
// Rows live in the PR body's `<!-- intent-report:v1 -->` region; an agent never writes one by hand, and the gate
// refuses a row whose evidence is not the configured command's or a person's.
//
// The body is the PR's (--pr <url>, read and written with gh) or a local file (--body-file <path>, edited in place).
//
//   node prove.mjs --run   (--pr <url> | --body-file <f>) --head <sha> [--only AC-1,AC-2] [--repo-dir <path>]
//        PROVE: AC-1 pass · AC-2 fail                           the body's report region, rewritten
//   node prove.mjs --revert <merged sha> (--pr <url> | --body-file <f>) --head <revert sha> [--only AC-1] [--repo-dir <path>]
//        PROVE: AC-1 pass — revert: <merged sha>                a revert PR's criterion, under any verifier: git compares
//                                                               the revert commit's diff with the merged change, reversed
//   node prove.mjs --human <AC-n> --by <who> --head <sha> (--pr <url> | --body-file <f>)   the user's own word only
//        PROVE: AC-3 pass — human: <who>
//   node prove.mjs --check (--pr <url> | --body-file <f>) --head <sha> [--repo-dir <path>] [--ui] [--browser]
//        (aw-verify: --ui for a user-visible diff, --browser when VERIFY_ENV names preview)
//        - <problem>                                            one line per problem, then the verdict:
//        PROOF: ok — <n> criteria proven                        exit 0
//        PROOF: fail — <AC-n> failed                            exit 1, atelier.mjs next loops verify.fail
//        PROOF: incomplete — <first problem>                    exit 1, a stop: the verifier left no proof
//        PROOF: human — AC-3[, AC-4]                            exit 3, a stop: a person verifies, then --human
//   node prove.mjs --self-test
//
// Exit 2 on a usage or IO error. Stdlib only.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { loadConfig, resolveAdapters } from "./config.mjs";
import { isMain, makeTester, parseArgs, skillDir } from "./lib.mjs";
import { markProof } from "./telemetry.mjs";

const intentLib = () => import(pathToFileURL(join(skillDir("intent", "workflow", "INTENT_DIR"), "scripts", "intent.mjs")).href);
// The report region's grammar has one owner, the intent skill: parse and write it through intent.mjs.
const { parseReport, writeRows, REPORT_OPEN: OPEN, REPORT_CLOSE: CLOSE } = await intentLib();
export { parseReport, writeRows };
const SHA = /^[0-9a-f]{7,40}$/i;
const sameSha = (a, b) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

const commandOf = (verifier) => (String(verifier ?? "").startsWith("command:") ? verifier.slice("command:".length).trim() : null);

// Runs the configured command once per criterion it proves; returns the rows it wrote. A person's criterion, and every
// criterion under `none`, is left for --human.
// A test criterion that carries its own sealed command is proven by that command under every verifier; the
// configured command proves the rest. Any non-zero exit of a criterion's own command is a fail: it is a test.
export async function runProof({ body, head, verifier, only = null, repoDir = process.cwd(), exec = null }) {
	const cmd = commandOf(verifier);
	const { parseIntent, skillEnv } = await intentLib();
	const intent = parseIntent(body);
	if (intent.problems.length) throw new Error(`the intent region is invalid: ${intent.problems[0]}`);
	if (only) for (const id of only) if (!intent.criteria.some((c) => c.id === id)) throw new Error(`--only names ${id}, which is not in the intent region`);
	if (verifier === "aw-verify" && !intent.criteria.some((c) => c.command)) throw new Error("verify: no criterion carries its own command, and aw-verify writes its own report; run /aw-verify, then prove.mjs --check");
	const run = exec ?? ((c, env) => spawnSync(c, { cwd: repoDir, shell: true, encoding: "utf8", env: { ...process.env, ...skillEnv(), ...env } }).status);
	const set = new Map();
	for (const c of intent.criteria) {
		if (only && !only.includes(c.id)) continue;
		if (c.proof === "human") continue;
		const use = c.command ?? cmd;
		if (!use) continue;
		const code = run(use, { INTENT_AC: c.id, INTENT_PROOF: c.proof, INTENT_KIND: c.kind, INTENT_TARGET: c.target, INTENT_HEAD: head });
		if (!c.command && code !== 0 && code !== 1) throw new Error(`${use} exited ${code ?? "on a signal"} for ${c.id}: exit 0 is pass and 1 is fail, anything else is the verifier failing`);
		set.set(c.id, { verdict: code === 0 ? "pass" : "fail", sha: head, evidence: `run: ${use} exit ${code === 0 ? 0 : 1}` });
	}
	return { body: set.size ? writeRows(body, set) : body, set };
}

// aw-verify's report is needed only when a criterion is decided by a running app: every other row proves itself.
async function needsRuntime(body) {
	const { parseIntent, RUNTIME_METHODS } = await intentLib();
	const intent = parseIntent(body);
	// An unreadable region proves nothing on its own: keep aw-verify's report, which names what is missing.
	if (intent.problems.length) return true;
	return intent.criteria.some((c) => RUNTIME_METHODS.includes(c.proof) || (c.proof === "test" && !c.command));
}

// Does `sha` undo exactly what `merged` changed? Both diffs with blob ids dropped, so a revert onto a moved base matches.
export const gitRevertExact = (repoDir) => (merged, sha) => {
	const diff = (a, b) => execFileSync("git", ["diff", "--no-color", "--no-ext-diff", a, b], { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
		.split("\n").filter((l) => !l.startsWith("index ")).join("\n");
	return diff(merged, `${merged}^`) === diff(`${sha}^`, sha);
};
const REVERT = /^revert: ([0-9a-f]{7,40})$/;

// Writes a row per non-human criterion from git's own comparison; never from the agent's word.
export async function recordRevert(body, { merged, head, only = null, exact }) {
	if (!SHA.test(merged ?? "") || !SHA.test(head ?? "")) throw new Error("--revert <merged sha> and --head <revert sha> must be 7–40 hex shas");
	const { parseIntent } = await intentLib();
	const intent = parseIntent(body);
	if (intent.problems.length) throw new Error(`the intent region is invalid: ${intent.problems[0]}`);
	const ok = exact(merged, head);
	const set = new Map(intent.criteria.filter((c) => c.proof !== "human" && (!only || only.includes(c.id))).map((c) => [c.id, { verdict: ok ? "pass" : "fail", sha: head, evidence: `revert: ${merged}` }]));
	if (!set.size) throw new Error("no criterion to prove with --revert");
	return { body: writeRows(body, set), set };
}

export function recordHuman(body, { id, by, head }) {
	if (!by || typeof by !== "string" || !by.trim()) throw new Error("--human needs --by <who>: the person whose word this is");
	if (!SHA.test(head ?? "")) throw new Error("--head must be a 7–40 hex sha");
	return writeRows(body, new Map([[id, { verdict: "pass", sha: head, evidence: `human: ${by.trim()}` }]]));
}

// Judges the report region under a command or none verifier: { fail, incomplete, human, proven } id-keyed problems.
// changedSince(sha) lists the files changed between sha and head, for a row carried from an earlier head.
export async function judge({ body, head, verifier, changedSince, revertExact = () => { throw new Error("no checkout to compare the revert in"); } }) {
	const { parseIntent, affected } = await intentLib();
	const intent = parseIntent(body);
	const out = { fail: [], incomplete: [], human: [], proven: 0 };
	if (intent.problems.length) {
		out.incomplete.push(`the intent region is invalid: ${intent.problems[0]}`);
		return out;
	}
	const report = parseReport(body);
	out.incomplete.push(...report.problems);
	const cmd = commandOf(verifier);
	for (const c of intent.criteria) {
		const r = report.rows.get(c.id);
		const use = c.command ?? cmd;
		const needsPerson = c.proof === "human" || !use;
		const word = r && /^human: \S/.test(r.evidence) && r.verdict === "pass";
		const ran = r && !needsPerson && r.evidence === `run: ${use} exit ${r.verdict === "pass" ? 0 : 1}`;
		// A revert row is checked again here, under any verifier: git, never the row, says whether it undoes the change.
		const merged = r && c.proof !== "human" ? r.evidence.match(REVERT)?.[1] : null;
		let reverted = false;
		if (merged) {
			try {
				reverted = revertExact(merged, r.sha) === (r.verdict === "pass");
			} catch (e) {
				out.incomplete.push(`${c.id}'s revert cannot be compared: ${e.message.split("\n")[0]}`);
				continue;
			}
		}
		if (!r) {
			(needsPerson ? out.human : out.incomplete).push(needsPerson ? `${c.id} needs a person's word (proof: ${c.proof === "human" ? "human" : "no verifier"})` : `${c.id} has no proof row: run prove.mjs --run`);
			continue;
		}
		if (merged && !reverted) {
			out.incomplete.push(`${c.id}'s revert row disagrees with git: ${r.sha.slice(0, 7)} ${r.verdict === "pass" ? "does not undo" : "does undo"} ${merged.slice(0, 7)} exactly; run prove.mjs --revert`);
			continue;
		}
		if (!word && !ran && !reverted) {
			out.incomplete.push(`${c.id}'s row was not written by ${needsPerson ? "a person (prove.mjs --human)" : `its proof command (run: ${use})`}: ${r.evidence.slice(0, 60)}`);
			continue;
		}
		if (r.verdict === "fail") {
			out.fail.push(`${c.id} failed`);
			continue;
		}
		if (!sameSha(r.sha, head)) {
			let a;
			try {
				a = affected({ criteria: intent.criteria, changed: changedSince(r.sha) });
			} catch (e) {
				out.incomplete.push(`${c.id} carried from ${r.sha.slice(0, 7)}, and the files since cannot be read: ${e.message.split("\n")[0]}`);
				continue;
			}
			if (a.ids.includes(c.id)) {
				const why = a.all ? a.reason : a.reason.split("; ").find((x) => x.startsWith(`${c.id} `)).slice(c.id.length + 1);
				(word ? out.human : out.incomplete).push(word ? `${c.id} needs a person's word again: ${why} since ${r.sha.slice(0, 7)}` : `${c.id} carried from ${r.sha.slice(0, 7)} but ${why}`);
				continue;
			}
		}
		out.proven++;
	}
	return out;
}

const gitChangedSince = (repoDir, head) => (sha) => {
	if (!repoDir || !existsSync(join(repoDir, ".git"))) throw new Error(`no checkout at ${repoDir ?? "(none)"} to diff against`);
	return execFileSync("git", ["diff", "--name-only", "--no-renames", `${sha}..${head}`], { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split("\n").filter(Boolean);
};

// intent.mjs's affected() over the sealed criteria and the files changed between a report's commit and `head`.
// It throws when the checkout or the region cannot be read, which the proof check reports as unproven.
export async function carriedSince(body, repoDir, head) {
	const { parseIntent, affected } = await intentLib();
	const changedSince = gitChangedSince(repoDir, head);
	return (sha, captureId) => {
		const intent = parseIntent(body);
		if (intent.problems.length || !intent.criteria.length) throw new Error(`the intent region cannot be read: ${intent.problems[0] ?? "no criteria"}`);
		if (captureId && (!intent.sealed || !intent.criteria.some((c) => c.id === captureId))) throw new Error("capture has no sealed criterion");
		return affected({ criteria: intent.criteria, changed: changedSince(sha) });
	};
}

export async function verifierFor(repoDir) {
	return resolveAdapters(repoDir ? (await loadConfig(repoDir)).config : {}).verify.value;
}

// A revert PR's criteria are all proven by git (--revert), so no verifier's report applies to it.
async function isRevertProof(body) {
	const { parseIntent } = await intentLib();
	const intent = parseIntent(body);
	const rows = parseReport(body).rows;
	return intent.criteria.length > 0 && intent.criteria.every((c) => REVERT.test(rows.get(c.id)?.evidence ?? ""));
}

// Every proof problem, fails first, then what is missing, then what a person owes. The merge gate refuses on the
// first; `--check` prints them all. `proven: false` (the early gate) asks only that the regions parse.
// A diff that changes a rendering file (aw-verify's media-need.mjs) must put screenshots in front of a person.
// `files` is the PR's changed paths; a caller that already knows the answer passes `mediaRequired`.
export async function renderedChange(files, { surfaceJson = null, surfaceFile = null } = {}) {
	const { mediaNeed } = await import(pathToFileURL(join(skillDir("aw-verify", "testing", "AW_VERIFY_DIR"), "scripts", "media-need.mjs")).href);
	return mediaNeed({ files, surface: surfaceJson ? JSON.parse(surfaceJson) : surfaceFile ? JSON.parse(readFileSync(surfaceFile, "utf8")) : null }).required;
}

export async function proofCheck(o) {
	const problems = await proofProblems(o);
	const { body, comments = [], proven = true, files = null, mediaRequired = null, surfaceJson = null, surfaceFile = null } = o;
	const v = o.verifier ?? (await verifierFor(o.repoDir ?? null));
	if (!proven || v !== "aw-verify" || (await isRevertProof(body)) || !(mediaRequired ?? (files ? await renderedChange(files, { surfaceJson, surfaceFile }) : false))) return problems;
	const { mediaProblems } = await import(pathToFileURL(join(skillDir("aw-verify", "testing", "AW_VERIFY_DIR"), "scripts", "verify-comment.mjs")).href);
	return [...problems, ...mediaProblems(body, comments, { rendered: true })];
}

async function proofProblems({ body, comments = [], ui = false, browser = false, head = null, proven = true, repoDir = null, surfaceJson = null, surfaceFile = null, verifier = null }) {
	const v = verifier ?? (await verifierFor(repoDir));
	if (v === "aw-verify" && !(await isRevertProof(body)) && (await needsRuntime(body))) {
		const { checkReport, provenProblems, browserProblems, mediaFreshnessProblems } = await import(pathToFileURL(join(skillDir("aw-verify", "testing", "AW_VERIFY_DIR"), "scripts", "verify-comment.mjs")).href);
		const { gitDiffFiles, userVisible } = await import("./merge-gate.mjs");
		// A report on an older commit carries to the head for every criterion the diff since then left alone.
		const affectedSince = proven && head ? await carriedSince(body, repoDir, head) : null;
		// Legacy browser specs have no sealed ownership map. Keep their UI diff and justification gate.
		const legacySpec = !body.includes("<!-- intent:v1 -->") && /<!-- (?:ui-verify:v[12]|preview-spec:v1) -->/.test(body);
		const media = proven ? mediaFreshnessProblems(body, comments, { head, affectedSince: legacySpec ? null : affectedSince, diffFiles: repoDir && gitDiffFiles(repoDir), classify: (files) => userVisible(files, { surfaceJson, surfaceFile }) }) : [];
		return [...checkReport(body, comments, { ui }), ...(proven ? provenProblems(body, comments, { head, affectedSince }) : []), ...(browser ? browserProblems(body, comments, { head, affectedSince }) : []), ...media];
	}
	if (!proven) {
		const { parseIntent } = await intentLib();
		return [...parseIntent(body).problems, ...parseReport(body).problems];
	}
	if (!head) return ["no head to judge the proof on"];
	const j = await judge({ body, head, verifier: v, changedSince: gitChangedSince(repoDir, head), revertExact: gitRevertExact(repoDir) });
	return [...j.fail, ...j.incomplete, ...j.human];
}

// A report-wide gap invalidates all rows. Only explicit lists or a leading ID scope a problem.
export function criterionStatuses(criteria, problems) {
	const scoped = problems.map((problem) => {
		const list = problem.match(/(?:^criteria (?:failed their proof|still ⬜ after the run): |: re-verify )((?:AC-\d+, )*AC-\d+)\b/)?.[1] ?? problem.match(/^AC-\d+\b/)?.[0];
		const ids = list?.split(", ");
		return { problem, ids: ids?.every((id) => criteria.some((c) => c.id === id)) ? ids : null };
	});
	// Not verified repeats the failed rows; a blocked verdict or an independent gap still applies to all.
	const failedRows = scoped.some(({ ids, problem }) => ids && problem.startsWith("criteria failed their proof: "));
	const globalGap = scoped.some(({ ids, problem }) => !ids && !(failedRows && /^the verdict is "(?:❌ )?Not verified\b/.test(problem)));
	return criteria.map((c) => {
		const mine = scoped.filter(({ ids }) => ids?.includes(c.id)).map(({ problem }) => problem);
		const status = mine.some((p) => /\bfailed\b|❌/.test(p)) ? "fail" : mine.some((p) => /person's word/.test(p)) ? "human" : mine.length || globalGap ? "missing" : "pass";
		return { id: c.id, method: c.proof, status };
	});
}

// The one PROOF line for a list of problems (aw-verify's included): a failed criterion first, then a person's word.
export function proofLine(problems, { proven = 0 } = {}) {
	if (!problems.length) return { line: `PROOF: ok — ${proven ? `${proven} criteria proven` : "every criterion proven"}`, code: 0 };
	const fail = problems.find((p) => /^AC-\d+ failed$|❌|Not verified|⛔|Blocked/.test(p));
	if (fail) return { line: `PROOF: fail — ${fail}`, code: 1 };
	const other = problems.find((p) => !/needs a person's word/.test(p));
	if (other) return { line: `PROOF: incomplete — ${other}`, code: 1 };
	return { line: `PROOF: human — ${problems.map((p) => p.match(/^AC-\d+/)?.[0]).filter(Boolean).join(", ")}`, code: 3 };
}

function selfTest() {
	const { t, done } = makeTester("prove");
	const body = "x\n<!-- intent:v1 -->\nDone when: y.\n- AC-1 [lib:a]{a/**} A — proof: test\n- AC-2 [human:design]{ui/**} B — proof: human\n<!-- /intent -->\ntail\n";
	const h = "abc1234";
	return (async () => {
		const ran = await runProof({ body, head: h, verifier: "command:make ac", exec: () => 0 });
		t("a command verifier writes a row per non-human criterion, after the intent region", /<!-- \/intent -->\n\n<!-- intent-report:v1 -->\n- AC-1 pass @abc1234 — run: make ac exit 0\n<!-- \/intent-report -->\ntail/.test(ran.body), ran.body);
		const again = await runProof({ body: ran.body, head: "def5678", verifier: "command:make ac", exec: () => 1 });
		t("a re-run replaces the row, never appends", (again.body.match(/^- AC-1 (?:pass|fail) /gm) ?? []).length === 1 && /AC-1 fail @def5678 — run: make ac exit 1/.test(again.body));
		t("✗ an exit other than 0 or 1 is the verifier failing, not a verdict", await runProof({ body, head: h, verifier: "command:x", exec: () => 2 }).then(() => false, (e) => /exited 2/.test(e.message)));
		t("✗ aw-verify writes its own report", await runProof({ body, head: h, verifier: "aw-verify" }).then(() => false, () => true));
		const j = await judge({ body: ran.body, head: h, verifier: "command:make ac", changedSince: () => [] });
		t("a human criterion without a word is owed by a person", j.human.length === 1 && /^AC-2 needs a person's word \(proof: human\)$/.test(j.human[0]) && j.proven === 1);
		const worded = recordHuman(ran.body, { id: "AC-2", by: "@mads", head: h });
		t("a person's word proves it", (await judge({ body: worded, head: h, verifier: "command:make ac", changedSince: () => [] })).proven === 2);
		const forged = worded.replace("run: make ac exit 0", "run: make ac --skip exit 0");
		t("✗ a row naming another command is not proof", (await judge({ body: forged, head: h, verifier: "command:make ac", changedSince: () => [] })).incomplete.length === 1);
		const lying = worded.replace("AC-1 pass @abc1234 — run: make ac exit 0", "AC-1 pass @abc1234 — run: make ac exit 1");
		t("✗ a pass row with a failing exit is not proof", (await judge({ body: lying, head: h, verifier: "command:make ac", changedSince: () => [] })).incomplete.length === 1);
		const carried = await judge({ body: worded, head: "fff0000", verifier: "command:make ac", changedSince: () => ["a/x.ts"] });
		t("a carried row whose files changed is re-run; an untouched one carries", carried.incomplete.length === 1 && /^AC-1 carried from abc1234 but a\/x\.ts changed$/.test(carried.incomplete[0]) && carried.proven === 1, JSON.stringify(carried));
		t("✗ the gate never guesses past a missing checkout", (await judge({ body: worded, head: "fff0000", verifier: "command:make ac", changedSince: () => { throw new Error("no checkout"); } })).incomplete.length === 2);
		t("under none every criterion needs a person", (await judge({ body, head: h, verifier: "none", changedSince: () => [] })).human.length === 2);
		t("✗ --human needs --by", (() => { try { recordHuman(body, { id: "AC-2", by: "", head: h }); return false; } catch { return true; } })());
		t("the PROOF line puts a fail first, then a gap, then a person", proofLine(["AC-3 needs a person's word (proof: human)", "AC-1 failed"]).line === "PROOF: fail — AC-1 failed" && proofLine(["AC-3 needs a person's word (proof: human)", "AC-2 has no proof row: run prove.mjs --run"]).code === 1 && proofLine(["AC-3 needs a person's word (proof: human)", "AC-4 needs a person's word (proof: no verifier)"]).line === "PROOF: human — AC-3, AC-4");
		{
			const st = criterionStatuses([{ id: "AC-1", proof: "test" }, { id: "AC-2", proof: "ui" }, { id: "AC-3", proof: "human" }, { id: "AC-10", proof: "api" }],
				["AC-2: ❌ Not verified", "AC-3 needs a person's word (proof: human)", "AC-10 has no proof row: run prove.mjs --run"]);
			t("each criterion's telemetry status comes from the problem naming it, and AC-1 never matches AC-10's", st.map((c) => c.status).join() === "pass,fail,human,missing" && st[1].method === "ui", JSON.stringify(st));
			const partial = criterionStatuses(st.slice(0, 2), ["criteria still ⬜ after the run: AC-2 (set marks)"]);
			t("only the unchecked criterion needs another run", partial[0].status === "pass" && partial[1].status === "missing", JSON.stringify(partial));
		}
		t("an aw-verify ❌ criterion is a fail line", proofLine(["AC-2: ❌ Not verified"]).line === "PROOF: fail — AC-2: ❌ Not verified");
		t("✗ two rows for one id are a problem", parseReport(`${OPEN}\n- AC-1 pass @abc1234 — run: x exit 0\n- AC-1 fail @abc1234 — run: x exit 1\n${CLOSE}`).problems.length === 1);
		const rv = "x\n<!-- intent:v1 -->\nDone when: the revert lands.\n- AC-1 [lib:revert]{**} The revert undoes abc1234 exactly — proof: test\n<!-- /intent -->\n";
		const rvBody = (await recordRevert(rv, { merged: "abc1234", head: "def5678", exact: () => true })).body;
		t("a revert row is proven under any verifier, none and aw-verify's absence included", (await judge({ body: rvBody, head: "def5678", verifier: "none", changedSince: () => [], revertExact: () => true })).proven === 1);
		t("✗ a revert row git disagrees with is not proof", (await judge({ body: rvBody, head: "def5678", verifier: "none", changedSince: () => [], revertExact: () => false })).incomplete.length === 1);
		t("a revert that is not exact is a failed row, so PROOF: fail", /AC-1 fail @def5678 — revert: abc1234/.test((await recordRevert(rv, { merged: "abc1234", head: "def5678", exact: () => false })).body));
		t("✗ with no checkout the revert row is never trusted", (await judge({ body: rvBody, head: "def5678", verifier: "command:x", changedSince: () => [] })).incomplete.length === 1);
		t("a revert PR skips aw-verify's report", await isRevertProof(rvBody) && !(await isRevertProof(ran.body)));

		// A test row with its own sealed command proves itself, under aw-verify too, so a docs PR needs no stack.
		const own = "x\n<!-- intent:v1 -->\nDone when: y.\n- AC-1 [docs:README.md]{README.md} README says x — proof: test `grep -q x README.md`\n<!-- /intent -->\n";
		const calls = [];
		const ownRan = await runProof({ body: own, head: h, verifier: "aw-verify", exec: (c) => (calls.push(c), 0) });
		t("a row's own command runs under aw-verify", calls[0] === "grep -q x README.md" && /AC-1 pass @abc1234 — run: grep -q x README\.md exit 0/.test(ownRan.body), ownRan.body);
		t("a row's own command wins over the configured one", (await runProof({ body: own, head: h, verifier: "command:make ac", exec: (c) => (calls.push(c), 0) })).body.includes("run: grep -q x README.md exit 0"));
		t("✗ a row's own command exiting 2 is a fail, not a verifier error", /AC-1 fail @abc1234 — run: grep -q x README\.md exit 1/.test((await runProof({ body: own, head: h, verifier: "aw-verify", exec: () => 2 })).body));
		const skills = own.replace("grep -q x README.md", 'test -f "$DOCS_DIR/scripts/drift.mjs" && test -f "$ATELIER_DIR/scripts/atelier.mjs"');
		t("a sealed command finds its sibling skills here as under intent.mjs --run", /AC-1 pass/.test((await runProof({ body: skills, head: h, verifier: "aw-verify" })).body));
		t("an all-command region needs no aw-verify report", !(await needsRuntime(own)) && (await proofCheck({ body: ownRan.body, head: h, verifier: "aw-verify", repoDir: null })).length === 0);
		t("✗ under aw-verify a command row with no run is incomplete", (await judge({ body: own, head: h, verifier: "aw-verify", changedSince: () => [] })).incomplete.length === 1);
		t("✗ a row naming a weaker command than the sealed one is not proof", (await judge({ body: ownRan.body.replace("run: grep -q x README.md exit 0", "run: true exit 0"), head: h, verifier: "aw-verify", changedSince: () => [] })).incomplete.length === 1);
		t("a ui row still needs aw-verify's report", await needsRuntime(own.replace("— proof: test `grep -q x README.md`", "— proof: ui")));
		return done();
	})();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	try {
		const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
		const file = typeof a["body-file"] === "string" ? a["body-file"] : null;
		const pr = typeof a.pr === "string" ? a.pr : null;
		if (!file && !pr) throw new Error("pass --pr <url> or --body-file <pr.md>");
		if (!SHA.test(a.head ?? "")) throw new Error("pass --head <sha>");
		const view = pr && !file ? JSON.parse(execFileSync("gh", ["pr", "view", pr, "--json", "body,comments"], { encoding: "utf8" })) : null;
		const body = file ? readFileSync(file, "utf8") : view.body ?? "";
		const save = (text) => {
			if (file) return writeFileSync(file, text, "utf8");
			execFileSync("gh", ["pr", "edit", pr, "--body-file", "-"], { input: text, encoding: "utf8", stdio: ["pipe", "ignore", "pipe"] });
		};
		if (typeof a.human === "string") {
			save(recordHuman(body, { id: a.human, by: typeof a.by === "string" ? a.by : "", head: a.head }));
			console.log(`PROVE: ${a.human} pass — human: ${a.by.trim()}`);
			return;
		}
		if (typeof a.revert === "string") {
			const only = typeof a.only === "string" ? a.only.split(",").map((x) => x.trim()).filter(Boolean) : null;
			const r = await recordRevert(body, { merged: a.revert, head: a.head, only, exact: gitRevertExact(repoDir) });
			save(r.body);
			console.log(`PROVE: ${[...r.set].map(([id, x]) => `${id} ${x.verdict}`).join(" · ")} — revert: ${a.revert}`);
			return;
		}
		const verifier = await verifierFor(repoDir);
		if (a.run) {
			const only = typeof a.only === "string" ? a.only.split(",").map((s) => s.trim()).filter(Boolean) : null;
			const r = await runProof({ body, head: a.head, verifier, only, repoDir });
			if (r.set.size) save(r.body);
			console.log(`PROVE: ${r.set.size ? [...r.set].map(([id, x]) => `${id} ${x.verdict}`).join(" · ") : `nothing to run (verify: ${verifier}); every criterion left needs prove.mjs --human`}`);
			return;
		}
		if (a.check) {
			const full = body;
			const report = verifier === "aw-verify" && !(await isRevertProof(full)) && (await needsRuntime(full));
			if (report && !view) throw new Error("verify: aw-verify reads the PR's verify report and its comments: pass --pr <url>");
			const comments = (view?.comments ?? []).map((c) => c.body ?? "").reverse();
			const problems = await proofCheck({ body: full, comments, ui: !!a.ui, browser: !!a.browser, mediaRequired: a.media ? true : null, head: a.head, repoDir, verifier });
			for (const p of problems) console.log(`- ${p}`);
			const proven = report ? 0 : (await judge({ body: full, head: a.head, verifier, changedSince: gitChangedSince(repoDir, a.head), revertExact: gitRevertExact(repoDir) })).proven;
			const r = proofLine(problems, { proven });
			const { parseIntent } = await intentLib();
			const intent = parseIntent(full);
			const criteria = criterionStatuses(intent.criteria, problems);
			const retry = criteria.filter((c) => c.status !== "pass" && c.status !== "human");
			if (retry.length) console.log(`REPROVE: ${retry.map((c) => c.id).join(",")}`);
			console.log(r.line);
			const all = Object.keys(intent.covers ?? {}).sort();
			const repo = all.filter((n) => existsSync(join(repoDir, ".agents", "intent", "profiles", `${n}.md`)));
			await markProof({ criteria, profiles: { all, repo }, pr });
			process.exit(r.code);
		}
		throw new Error("pass --run, --revert <sha>, --human <AC-n>, --check, or --self-test");
	} catch (e) {
		console.error(`prove.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
