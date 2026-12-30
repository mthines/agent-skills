#!/usr/bin/env node
// verify-deploy.mjs — Deliver's verify step, after the pipeline is green (rules/deliver.md § Verify).
//
// Runs deployment-verify's controller for a merged PR whose contract has no flag, in a repo with a hosted
// production service, and turns its status line into a Deliver decision. Owns no verdict: tick.mjs measures
// and decide.mjs judges. A flag contract is never run here: stepping a flag is a human's or /deployment-verify's.
//
//   node verify-deploy.mjs --pr <n|url> [--repo-dir <path>]   tick.mjs --pr <n> --run, until the rollout ends
//                                                            (start it in the background: it waits on telemetry)
//   node verify-deploy.mjs --pr <n|url> --unattended         label the PR, one tick, exit; the scheduled
//                                                            `tick.mjs --all --unattended` finishes the rollout
//   node verify-deploy.mjs --map "<deployment-verify status line>"
//   node verify-deploy.mjs --self-test
//
// A re-run on a finished rollout reads the stored outcome; tick.mjs never ticks it again.
// Prints `REVERT: yes — <reason>` when Deliver's revert lane takes over, then a final line
// `VERIFY: proceed|hold|failed|skipped — <reason>`.
// Exit: 0 proceed or skipped, 1 failed, 3 hold, 2 error.

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMain, makeTester, parseArgs, skillDir } from "./lib.mjs";
import { deploymentVerificationEnabled } from "./config.mjs";
import { changedFiles, ciCheck, diffStats, gate, hostedRepo, optOut } from "./merge-gate.mjs";

const DV_DIR = () => skillDir("deployment-verify", "testing", "DEPLOYMENT_VERIFY_DIR");
const TICK = () => join(DV_DIR(), "scripts", "tick.mjs");
// Loaded once, but never fatal at import: a missing deployment-verify install is an error (exit 2), not a failed verify.
let dvError = null;
const dv = await (async () => {
	try {
		return await import(pathToFileURL(TICK()).href);
	} catch (e) {
		dvError = e;
		return null;
	}
})();
function parseContract(body) {
	if (!dv) throw new Error(`deployment-verify not loadable: ${dvError?.message}`);
	return dv.parseContract(body);
}

const LABEL = "deployment-verify";
// The one ESCALATE the revert lane owns: no flag to turn off and no platform rollback (deployment-verify rules/rollback.md).
// An irreversible change never rolls back automatically, whatever the policy: it fails without a revert.
const NEEDS_HUMAN_ROLLBACK = /rollback needs a human/;
const IRREVERSIBLE = /reversibility: irreversible/;
const STATUS_RE = /^deployment-verify (?:#\d+|local): (.+?) — (.*)$/;

// What Deliver does with the PR: run the controller, or skip with the reason the terminal `Deliver:` line shows.
// `doorTier` is the merged PR's own door tier (merge-gate.mjs's `gate().door.tier`), passed in by the caller so
// this function stays a pure classifier: a flag-contained door is exactly the one the merge gate already let
// through on a flag alone, with no migration, schema, billing/auth, or author-declared trigger outranking it
// (rules/flag-policy.md § The one-way tiers) — it is the only tier where stepping the flag is itself the
// rollout a human would otherwise have to run by hand, so Atelier runs deployment-verify's own stepping
// controller (tick.mjs, which already verifies each step and turns the flag back off on a failed one) instead
// of skipping it. Every other flagged tier — outward, irreversible, or an unknown tier (no gate result reached
// here, a repo too old to have recorded one, or the field is simply absent) — still skips for a human: the
// contract's own `reversibility` is also read as a second, independent gate, because a contract whose author
// marked a non-"flag" rollback (`redeploy`, `irreversible`) says so for a reason even a flag-contained door
// tier should not override — the contract's own word about its rollback always wins over a classification
// that never saw its content.
export function planVerify({ body, hosted, doorTier = null }) {
	if (!hosted) return { action: "skip", reason: "no hosted production service (release.yml deploy detection is manual or absent)" };
	const { contract, error } = parseContract(body || "");
	if (error) {
		const opt = optOut(body);
		if (opt) return { action: "skip", reason: `deployment-verify:none — ${opt.reason || "no reason given"}` };
		return { action: "skip", reason: error.startsWith("no contract") ? "no deployment-verify:v1 contract on the PR" : `the deployment-verify:v1 contract does not parse (${error})` };
	}
	if (contract?.flag) {
		const stepped = doorTier === "one-way-flag-contained" && (contract.reversibility ?? "flag") === "flag";
		if (stepped) return { action: "run", reason: `flag ${contract.flag.key}: flag-contained door, Atelier steps it (rules/flag-policy.md § The one-way tiers)` };
		return { action: "skip", reason: `flag ${contract.flag.key ?? "(no key)"}: a human steps it with /deployment-verify` };
	}
	return { action: "run", reason: "before/after contract" };
}

// One deployment-verify status line → a Deliver decision. Anything not judged yet is a hold, never a pass.
export function mapOutcome(line) {
	const m = String(line || "").trim().match(STATUS_RE);
	if (!m) return { decision: "hold", reason: "deployment-verify printed no status line", revert: false };
	const [, status, detail] = m;
	const reason = `deployment-verify ${status} — ${detail}`;
	if (status === "PASS") return { decision: "proceed", reason, revert: false };
	if (status === "ROLLED_BACK") return { decision: "failed", reason, revert: false };
	if (status === "ESCALATE") return { decision: "failed", reason, revert: NEEDS_HUMAN_ROLLBACK.test(detail) && !IRREVERSIBLE.test(detail) };
	// INCONCLUSIVE, STOPPED, OVERRIDDEN, IN PROGRESS (deploy | baseline | step | hold | rollback): nothing to act on yet.
	return { decision: "hold", reason: status.startsWith("IN PROGRESS") ? `verifying — ${reason}` : reason, revert: false };
}

// The last status line tick.mjs printed for this PR.
export function lastStatus(stdout, number) {
	return String(stdout || "").split("\n").filter((l) => l.startsWith(`deployment-verify #${number}:`)).at(-1) || null;
}

const realGh = (args, cwd) => execFileSync("gh", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
const realTick = (args, cwd) => spawnSync(process.execPath, [TICK(), ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

// The merged PR's own door tier, read the same way merge-gate.mjs's live gate already computed it at merge
// time (flagTriggers/splitTriggers over the same files and body), not re-derived from a flatter guess: an
// unreadable or unclassifiable migration must still read as irreversible here too, exactly as it did at the
// merge gate, or a door that was correctly refused a free flag-contained pass there could wrongly get one
// stepped automatically here. `early: true` skips the CI/threads/proof checks `gate()` otherwise runs — none of
// those decide a door's tier, which is a property of the diff alone (merge-gate.mjs's own door-tier doc
// comment) — so this reaches `.door` with no PR state beyond the diff itself required.
async function mergedDoorTier(ref, repoDir, gh) {
	const read = (args) => gh(args, repoDir);
	const view = JSON.parse(read(["pr", "view", ref, "--json", "body,files,changedFiles,headRefOid"]));
	if (!view.headRefOid) return null;
	const entries = await changedFiles(view, ref, read);
	const ci = await ciCheck(ref, { run: read, repoDir });
	if (ci.head !== view.headRefOid || ci.state !== "green") return null;
	const { door, decision } = await gate({ files: entries.map((f) => f.path), body: view.body || "", repoDir, stats: diffStats(entries), ci });
	return decision === "pass" && door.activation === "automatic" ? door.tier : null;
}

export async function verify({ pr, unattended = false, repoDir = process.cwd(), gh = realGh, tick = realTick, hosted = null, enabled = null }) {
	if (!(enabled ?? await deploymentVerificationEnabled(repoDir))) return { decision: "skipped", reason: "deployment verification not enabled (stages.deliver.verify: true opts in); deployed health not checked", revert: false };
	if (!dv) throw new Error(`deployment-verify not loadable: ${dvError?.message}`);
	const number = String(pr).match(/(\d+)\/?$/)?.[1] ?? String(pr);
	// gh gets the PR as given (a URL keeps its repo) and runs in repoDir, the repo tick.mjs runs in.
	const ref = String(pr);
	const view = JSON.parse(gh(["pr", "view", ref, "--json", "body,mergedAt"], repoDir));
	if (!view.mergedAt) return { decision: "skipped", reason: `#${number} is not merged`, revert: false };
	// Only worth computing when the body actually carries a flag: an outward/irreversible/no-flag contract
	// never reads doorTier at all, and the door-tier call is its own `gh pr view`, so skip it when planVerify
	// could not possibly use it.
	const { contract: bodyContract } = parseContract(view.body || "");
	const doorTier = bodyContract?.flag ? await mergedDoorTier(ref, repoDir, gh) : null;
	const plan = planVerify({ body: view.body, hosted: hosted ?? (await hostedRepo(repoDir)), doorTier });
	if (plan.action === "skip") return { decision: "skipped", reason: plan.reason, revert: false };
	if (unattended) {
		// The label is how the scheduled `tick --all --unattended` finds the rollout after this run exits.
		gh(["label", "create", LABEL, "--color", "fbca04", "--description", "deployment-verify rollout in progress", "--force"], repoDir);
		gh(["pr", "edit", ref, "--add-label", LABEL], repoDir);
	}
	const r = tick(unattended ? ["--pr", number, "--unattended"] : ["--pr", number, "--run"], repoDir);
	const line = lastStatus(r.stdout, number);
	if (!line && r.status !== 0) return { decision: "hold", reason: `tick.mjs exited ${r.status} with no status line`, revert: false };
	const out = mapOutcome(line);
	if (unattended && out.decision === "hold" && /^verifying/.test(out.reason)) out.reason += "; the scheduled tick --all --unattended finishes it";
	return out;
}

function selfTest() {
	const { t, done } = makeTester("verify-deploy");
	const configuredVerify = (options) => verify({ ...options, enabled: true });
	const L = (s) => `deployment-verify #5: ${s}`;
	const m = (s) => mapOutcome(L(s));
	t("PASS → proceed", m("PASS — every probed route held").decision === "proceed");
	t("ROLLED_BACK → failed, no revert (already reversed)", m("ROLLED_BACK — RECOVERED in 60 s").decision === "failed" && !m("ROLLED_BACK — x").revert);
	t("ESCALATE rollback needs a human → failed + revert lane", m("ESCALATE — rollback needs a human (reversibility: code)").revert && m("ESCALATE — rollback needs a human").decision === "failed");
	t("an irreversible change is never sent to the revert lane", m("ESCALATE — ROLLBACK verdict (x); rollback needs a human (reversibility: irreversible)").decision === "failed" && !m("ESCALATE — rollback needs a human (reversibility: irreversible)").revert);
	t("other ESCALATE → failed, no revert", m("ESCALATE — errors persist after rollback").decision === "failed" && !m("ESCALATE — errors persist after rollback").revert);
	for (const s of ["INCONCLUSIVE — window too small", "STOPPED — deploy not detected in 60 min", "IN PROGRESS (hold) — step 10%: HOLD", "IN PROGRESS (deploy) — waiting for the deploy", "OVERRIDDEN — by a human"]) t(`${s.split(" — ")[0]} → hold`, m(s).decision === "hold");
	t("an in-progress rollout reads as verifying", /^verifying/.test(m("IN PROGRESS (step) — step 100%: HOLD").reason));
	t("no status line → hold, never proceed", mapOutcome("").decision === "hold" && mapOutcome("tick.mjs: boom").decision === "hold");
	t("lastStatus picks this PR's last line", lastStatus("deployment-verify #4: PASS — a\ndeployment-verify #5: IN PROGRESS (deploy) — w\ndeployment-verify #5: PASS — b\n", 5) === L("PASS — b"));

	const contract = (o) => `x\n<!-- deployment-verify:v1 -->\n\`\`\`json\n${JSON.stringify({ service: "api", root_spans: ["GET /x"], ...o })}\n\`\`\`\n<!-- /deployment-verify:v1 -->\n`;
	t("plan: a no-flag contract in a hosted repo runs", planVerify({ body: contract({}), hosted: true }).action === "run");
	t("plan: a flag contract is skipped, naming the flag", /flag f: a human/.test(planVerify({ body: contract({ flag: { key: "f" } }), hosted: true }).reason));
	// Flag-contained doors (rules/flag-policy.md § The one-way tiers): the one tier where Deliver itself steps
	// the flag, because the merge gate already established nothing stronger — a migration, schema, outward,
	// or author-declared trigger — is riding behind it.
	t("plan: a flag-contained door runs — Atelier steps this one itself", planVerify({ body: contract({ flag: { key: "f" } }), hosted: true, doorTier: "one-way-flag-contained" }).action === "run" && /flag-contained door/.test(planVerify({ body: contract({ flag: { key: "f" } }), hosted: true, doorTier: "one-way-flag-contained" }).reason));
	t("plan: an outward door still skips for a human, even with a flag", planVerify({ body: contract({ flag: { key: "f" } }), hosted: true, doorTier: "one-way-outward" }).action === "skip");
	t("plan: an irreversible door still skips for a human, even with a flag", planVerify({ body: contract({ flag: { key: "f" } }), hosted: true, doorTier: "one-way-irreversible" }).action === "skip");
	t("plan: an unknown door tier (the field absent) is never read as flag-contained — skips, the same as before this change", planVerify({ body: contract({ flag: { key: "f" } }), hosted: true }).action === "skip");
	t("plan: the contract's own reversibility still wins over a flag-contained door tier — a contract marked redeploy or irreversible is never auto-stepped just because the gate called the door flag-contained", planVerify({ body: contract({ flag: { key: "f" }, reversibility: "redeploy" }), hosted: true, doorTier: "one-way-flag-contained" }).action === "skip" && planVerify({ body: contract({ flag: { key: "f" }, reversibility: "irreversible" }), hosted: true, doorTier: "one-way-flag-contained" }).action === "skip");
	t("plan: an opt-out is skipped with its reason", planVerify({ body: "<!-- deployment-verify:none — docs only -->", hosted: true }).reason === "deployment-verify:none — docs only");
	t("plan: no contract is skipped", planVerify({ body: "nothing", hosted: true }).action === "skip");
	t("plan: a contract that does not parse says so", /does not parse/.test(planVerify({ body: contract({}).replace('"service"', "service"), hosted: true }).reason));
	t("plan: a repo with no hosted service is skipped", planVerify({ body: contract({}), hosted: false }).action === "skip");

	// The run itself, with gh and tick.mjs stubbed.
	const calls = [];
	const cwds = [];
	const gh = (body, mergedAt = "2026-11-26T08:00:00Z") => (args, cwd) => (calls.push(args.join(" ")), cwds.push(cwd), args[1] === "view" ? JSON.stringify({ body, mergedAt }) : "");
	const tickWith = (stdout, status = 0) => (args) => (calls.push(`tick ${args.join(" ")}`), { stdout, status });
	return (async () => {
		const verify = configuredVerify;
		let r = await verify({ pr: "https://github.com/a/b/pull/5", gh: gh(contract({})), tick: tickWith(L("PASS — held\n")), hosted: true });
		t("interactive: runs tick --run and proceeds on PASS", r.decision === "proceed" && calls.includes("tick --pr 5 --run") && !calls.some((c) => /--add-label/.test(c)), JSON.stringify(calls));
		calls.length = 0;
		r = await verify({ pr: 5, unattended: true, gh: gh(contract({})), tick: tickWith(L("IN PROGRESS (deploy) — waiting for the deploy\n")), hosted: true });
		t("unattended: labels the PR, ticks once, holds as verifying", r.decision === "hold" && /scheduled tick --all/.test(r.reason) && calls.includes("pr edit 5 --add-label deployment-verify") && calls.includes("tick --pr 5 --unattended"), JSON.stringify(calls));
		calls.length = 0;
		cwds.length = 0;
		r = await verify({ pr: "https://github.com/a/b/pull/5", unattended: true, repoDir: "/repo", gh: gh(contract({})), tick: tickWith(L("PASS — held\n")), hosted: true });
		t("gh keeps the PR URL's repo and runs in --repo-dir", calls.includes("pr view https://github.com/a/b/pull/5 --json body,mergedAt") && calls.includes("pr edit https://github.com/a/b/pull/5 --add-label deployment-verify") && cwds.every((c) => c === "/repo"), JSON.stringify({ calls, cwds }));
		calls.length = 0;
		r = await verify({ pr: 5, gh: gh(contract({ flag: { key: "f" } })), tick: tickWith(""), hosted: true });
		t("a flag contract never reaches tick.mjs", r.decision === "skipped" && !calls.some((c) => c.startsWith("tick")), JSON.stringify(calls));
		r = await verify({ pr: 5, gh: gh(contract({}), null), tick: tickWith(""), hosted: true });
		t("an unmerged PR is skipped", r.decision === "skipped" && /not merged/.test(r.reason));
		r = await verify({ pr: 5, gh: gh(contract({})), tick: tickWith("", 1), hosted: true });
		t("a tick that dies with no line holds", r.decision === "hold" && /exited 1/.test(r.reason));
		r = await verify({ pr: 5, gh: gh(contract({})), tick: tickWith(L("ESCALATE — rollback needs a human (reversibility: code)\n"), 3), hosted: true });
		t("exit 3 with an ESCALATE line → failed + revert", r.decision === "failed" && r.revert);
		// A deployment-verify that cannot load is an error (exit 2), never a failed verify (exit 1).
		const fake = mkdtempSync(join(tmpdir(), "verify-deploy-"));
		writeFileSync(join(fake, "SKILL.md"), "fake");
		mkdirSync(join(fake, "scripts"));
		copyFileSync(join(DV_DIR(), "scripts", "yaml-lite.mjs"), join(fake, "scripts", "yaml-lite.mjs"));
		mkdirSync(join(fake, ".agents", "aw"), { recursive: true });
		writeFileSync(join(fake, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  deliver:\n    verify: true\n");
		const broken = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--pr", "5", "--repo-dir", fake], { encoding: "utf8", env: { ...process.env, DEPLOYMENT_VERIFY_DIR: fake } });
		t("a deployment-verify that cannot load exits 2, not 1", broken.status === 2 && /not loadable/.test(broken.stderr), `${broken.status} ${broken.stderr}`);
		rmSync(fake, { recursive: true, force: true });
		return done();
	})();
}

function print(r) {
	if (r.revert) console.log(`REVERT: yes — ${r.reason}; Deliver's revert lane (policies.rollback) takes over`);
	console.log(`VERIFY: ${r.decision} — ${r.reason}`);
	return { proceed: 0, skipped: 0, failed: 1, hold: 3 }[r.decision];
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	try {
		if (typeof a.map === "string") process.exit(print(mapOutcome(a.map)));
		if (!a.pr) throw new Error("pass --pr <n|url>, --map <line>, or --self-test");
		process.exit(print(await verify({ pr: a.pr, unattended: !!a.unattended, repoDir: a["repo-dir"] || process.cwd() })));
	} catch (e) {
		console.error(`verify-deploy: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
