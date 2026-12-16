import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { gate } from "./merge-gate.mjs";
import { parse, recordRiskApproval, next, holdKindFromReason } from "./state.mjs";

process.env.ATELIER_TELEMETRY = "off";

if (process.argv.includes("--self-test")) {
	process.exit(spawnSync(process.execPath, ["--test", new URL(import.meta.url).pathname], { stdio: "inherit" }).status ?? 1);
}

const head = "a".repeat(40);
const pr = "https://github.com/acme/app/pull/7";
const state = { v: 1, pr, stages: {} };
const comment = (value) => `<!-- atelier:v1 -->\n<!-- atelier:v1:state ${JSON.stringify(value)} -->`;
const risk = { by: "owner", sha: head, pr, source: "https://ampcode.com/threads/T-example#approval", note: "I approve the credential persistence risk for this revision.", at: "2026-12-15T13:00:00Z" };

test("approval resume preserves preparation and final merge safeguards", async () => {
	const repoDir = mkdtempSync(join(tmpdir(), "atelier-approval-"));
	try {
		const input = { repoDir, pr, head, files: ["src/emails/send.ts"], body: "<!-- atelier:one-way:outward — sends an external notification -->", comments: [comment(state)] };
		const early = await gate({ ...input, early: true });
		assert.equal(early.decision, "pass", "pending risk approval must not prevent feedback preparation");
		assert.equal(early.door.merge, "human-required");
		assert.equal(early.human_verified, null, "deferral must not manufacture verification");
		assert.equal((await gate(input)).decision, "refuse", "a normal merge still needs approval");
		const accepted = { ...input, comments: [comment({ ...state, risk_approval: risk })] };
		assert.equal((await gate(accepted)).decision, "pass", "explicit conversation risk acceptance is sufficient");
		assert.equal((await gate({ ...accepted, ci: { state: "green", head }, requireState: true })).refused_by, "state", "risk approval never invents Ready evidence");
		const irreversible = { ...input, files: ["api/schema.proto"], body: "<!-- atelier:one-way:irreversible — changes the wire contract -->" };
		assert.equal((await gate({ ...irreversible, early: true })).decision, "pass");
		assert.equal((await gate(irreversible)).decision, "refuse");
		assert.equal((await gate({ ...irreversible, comments: accepted.comments })).decision, "pass");
		const malformed = { ...irreversible, files: ["Header.tsx", "api/schema.proto"], body: `${irreversible.body}\n<!-- atelier:no-flag — copy: -->` };
		for (const early of [true, false]) {
			const result = await gate({ ...malformed, early });
			assert.equal(result.decision, "refuse", "marker errors are not pending risk approval");
			assert.match(result.reason, /atelier:no-flag marker gives no reason/);
		}
		for (const patch of [{ sha: "b".repeat(40) }, { pr: "https://github.com/acme/app/pull/8" }, { source: "" }, { by: "" }, { note: "" }]) {
			assert.equal((await gate({ ...input, comments: [comment({ ...state, risk_approval: { ...risk, ...patch } })] })).decision, "refuse");
		}
		assert.equal((await gate({ ...input, comments: [comment({ ...state, human_verified: { by: "owner", sha: head } })] })).decision, "refuse", "manual-testing signal is not risk acceptance");
		const red = { state: "red", head, reason: "test failed" };
		assert.equal((await gate({ ...accepted, ci: red })).refused_by, "ci");
		assert.equal((await gate({ ...input, ci: red })).refused_by, "ci", "fix CI before asking for risk approval");
		const open = { state: "open", head, count: 1, reason: "one unresolved review" };
		assert.equal((await gate({ ...accepted, threads: open })).refused_by, "threads");
		assert.equal((await gate({ ...input, threads: open })).refused_by, "threads", "resolve feedback before asking for risk approval");
		mkdirSync(join(repoDir, ".agents/aw"), { recursive: true });
		writeFileSync(join(repoDir, ".agents/aw/atelier.yml"), "version: 1\nstages:\n  ready:\n    proof: always\n");
		assert.equal((await gate(accepted)).refused_by, "proof", "approval never waives proof");
		assert.equal((await gate({ ...input, early: true })).refused_by, "proof", "early deferral never waives proof shape");
		writeFileSync(join(repoDir, ".agents/aw/atelier.yml"), "version: 1\nstages:\n  merge:\n    flags: false\n");
		assert.equal((await gate({ ...input, early: true })).decision, "pass", "no-flags repositories can prepare too");
		assert.equal((await gate(input)).decision, "refuse");
		assert.equal((await gate(accepted)).decision, "pass");
	} finally { rmSync(repoDir, { recursive: true, force: true }); }
});

test("gate risk refusals record policy holds and resume after scoped approval", async () => {
	mkdirSync(new URL("../../../../.amp/in/orb-backup/", import.meta.url), { recursive: true });
	const repoDir = mkdtempSync(new URL("../../../../.amp/in/orb-backup/approval-hold-", import.meta.url).pathname);
	const bodyFile = join(repoDir, "state.md");
	const run = (...args) => execFileSync(process.execPath, [new URL("./state.mjs", import.meta.url).pathname, "--body-file", bodyFile, "--head", head, "--pr", pr, ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
	try {
		const ready = { ...state, stages: { build: { decision: "skipped" }, ready: { decision: "proceed", sha: head, ci: { state: "green", ran: true, head }, threads: { state: "clear", head }, proof: { state: "not_required" } } } };
		for (const flags of [true, false]) {
			mkdirSync(join(repoDir, ".agents/aw"), { recursive: true });
			writeFileSync(join(repoDir, ".agents/aw/atelier.yml"), `version: 1\nstages:\n  merge:\n    flags: ${flags}\n`);
			for (const [files, tier] of [[["src/emails/send.ts"], "outward"], [["api/schema.proto"], "irreversible"], [["Header.tsx", "api/schema.proto"], "irreversible"]]) {
				const input = { repoDir, pr, head, files, body: `<!-- atelier:one-way:${tier} — changes an external contract -->`, comments: [comment(ready)] };
				const refusal = await gate(input);
				assert.equal(refusal.decision, "refuse");
				const reason = `MERGE_GATE: ${refusal.decision} — ${refusal.reason}`;
				for (const kind of [[], ["--kind", "policy"]]) {
					writeFileSync(bodyFile, comment(ready));
					for (let i = 0; i < 2; i++) writeFileSync(bodyFile, run("--record", "--stage", "merge", "--decision", "hold", "--reason", reason, ...kind));
					assert.equal(parse(readFileSync(bodyFile, "utf8")).stages.merge.kind, "policy");
					assert.equal(run("--next").trim(), "escalated");
					writeFileSync(bodyFile, run("--approve-risk", "--by", risk.by, "--source", risk.source, "--note", risk.note));
					assert.equal(run("--next").trim(), "merge");
					assert.equal((await gate({ ...input, comments: [readFileSync(bodyFile, "utf8")] })).decision, "pass");
				}
				const blocked = await gate({ ...input, ci: { state: "red", head, reason: "tests failed" } });
				assert.equal(blocked.refused_by, "ci");
				assert.notEqual(holdKindFromReason(`MERGE_GATE: refuse — ${blocked.reason}`), "policy");
			}
		}
	} finally { rmSync(repoDir, { recursive: true, force: true }); }
});

test("state command records scoped risk acceptance without claiming manual verification", () => {
	const run = (args) => execFileSync(process.execPath, [new URL("./state.mjs", import.meta.url).pathname, "--approve-risk", ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
	const args = ["--pr", pr, "--head", head, "--by", risk.by, "--source", risk.source, "--note", risk.note];
	const output = run(args);
	const recorded = parse(output);
	assert.equal(recorded.risk_approval.sha, head);
	assert.equal(recorded.risk_approval.pr, pr);
	assert.equal(recorded.risk_approval.source, risk.source);
	assert.equal(recorded.human_verified, undefined);
	assert.match(output, /Risk accepted/);
	const held = { ...state, stages: { build: { decision: "skipped" }, ready: { decision: "proceed", sha: head, ci: { state: "green", ran: true, head }, threads: { state: "clear", head }, proof: { state: "not_required" } }, merge: { decision: "hold", kind: "policy", repeat: 2, sha: head } } };
	const resumed = recordRiskApproval(held, { ...risk, head });
	assert.equal(next(held, head), "escalated");
	assert.equal(next(resumed, head), "merge", "the human's scoped approval resumes an escalated policy hold");
	const repoDir = mkdtempSync(join(tmpdir(), "atelier-resume-"));
	try {
		writeFileSync(join(repoDir, "state.md"), comment(held));
		writeFileSync(join(repoDir, "next.md"), run([...args, "--body-file", join(repoDir, "state.md")]));
		const step0 = readFileSync(new URL("../rules/step0.md", import.meta.url), "utf8");
		const refresh = step0.match(/run `(cp next\.md state\.md)`/);
		assert.ok(refresh, "resume must refresh the file consumed by --next after recording acceptance");
		execFileSync("sh", ["-c", refresh[1]], { cwd: repoDir });
		const routed = execFileSync(process.execPath, [new URL("./state.mjs", import.meta.url).pathname, "--next", "--head", head, "--body-file", join(repoDir, "state.md")], { encoding: "utf8" });
		assert.equal(routed.trim(), "merge");
	} finally { rmSync(repoDir, { recursive: true, force: true }); }
	assert.throws(() => recordRiskApproval(state, { ...risk, head: "abc123" }), /full commit SHA/);
	assert.throws(() => recordRiskApproval({ ...state, pr: `${pr}0` }, { ...risk, head }), /differs/);
	for (const flag of ["--pr", "--head", "--by", "--source", "--note"]) {
		const invalid = args.slice();
		invalid.splice(invalid.indexOf(flag), 2);
		assert.throws(() => run(invalid), undefined, `${flag} is required`);
	}
});
