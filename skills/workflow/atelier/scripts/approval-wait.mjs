#!/usr/bin/env node
// approval-wait.mjs — wait for a PR's automatic approval, for at most --max-wait minutes (SKILL.md, "Waiting for approval").
//
// Some repos block the merge on a required review that a bot or an automatic check gives (an auto-approval app, a
// policy check). Which one is the repo's choice: `.agents/aw/atelier.yml` `stages.merge.approval` (else the legacy
// `.agents/aw/merge.yml` `approval`) names the checks to wait for, and `--check` overrides it. The merge stage waits for their verdict instead of ending at a hold: approved → the run merges;
// declined or never started → a person has to review, and the run says so. With none named, a required review is
// a person's job at once: nothing is assumed about the repo.
//
//   node approval-wait.mjs --pr <url> [--head <sha>] [--max-wait <minutes>] [--interval <seconds>]
//                          [--check <regex>]... [--repo-dir <path>] [--stop-before merge] [--merge]
//                          [--gate-file <merge-gate JSON>]
//   node approval-wait.mjs --self-test
//
//   .agents/aw/atelier.yml (atelier.schema.json) wins; with none, the legacy .agents/aw/merge.yml:
//     approval:
//       wait_for: ["Darkplane auto-approval", "policy-bot"]   # regexes, case-insensitive, on check-run / status names; all must pass
//       max_wait_minutes: 30
//       start_grace_minutes: 5                                # how long a named check may take to show up
//     autonomy: auto                                          # auto (default): merge once approved; ask: stop before the merge
//
// approved: the review decision is APPROVED, no review is required, or every named check passed.
// manual:   a named check finished without approving (failure, skipped, cancelled), changes were requested, a named
//           check never showed up within the grace, or a review is required and none is named. A person must act.
// pending:  a named check is still running when --max-wait ends.
// moved:    the head is not --head; an approval of another head proves nothing.
// merged:   the PR is already merged.
// ask:      approved, and the repo (`autonomy: ask`) or this run (`--stop-before merge`) wants a person's go before
//           the merge. `--merge` is that go: with it an approval is `approved`, whatever the repo's default.
//
// atelier.yml `human:` rules apply to an approval, judged by config.mjs from the PR and the merge gate's facts
// (`--gate-file`, else merge-gate.mjs --contract-only): `verify` → manual until a live --human-verified record;
// `review` → manual until a person's (not a bot's) review of the head is APPROVED; `approve` → ask until --merge.
//
// Prints one JSON object, then a final line `APPROVAL_WAIT: approved|manual|pending|moved|merged|ask — <reason>`.
// Exit: 0 approved or merged, 1 manual, 2 error, 3 pending after --max-wait, 4 moved, 5 ask.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { atelierConfig, legacyMergeValue, matchHumanRules, needsGateFacts, prFacts, repoOfPr } from "./config.mjs";
import { globToRegExp, isMain, makeTester, parseArgs, skillDir } from "./lib.mjs";

// Short on purpose (SKILL.md § --max-wait, same reasoning as ci-wait.mjs): a repo that wants a longer wait sets
// its own `approval.max_wait_minutes` in merge.yml; absent that, this is a quick settle-check, and
// rules/stage-2-merge.md § Waiting for approval holds and ends the turn past it rather than polling on.
export const DEFAULT_MAX_WAIT_MINUTES = 5;
export const DEFAULT_INTERVAL_SECONDS = 30;
// A named check registers a little after the last required check passes; one that is absent after this is manual.
export const START_GRACE_MINUTES = 5;
const MAX_CONSECUTIVE_ERRORS = 3;
export const AUTONOMY = ["auto", "ask"];
export const EXIT_CODES = { approved: 0, merged: 0, manual: 1, pending: 3, moved: 4, ask: 5 };

function sameSha(a, b) {
	const n = Math.min(a.length, b.length, 7);
	return n >= 7 && a.slice(0, n) === b.slice(0, n);
}

export { globToRegExp };

// `.agents/aw/merge.yml` `manual_merge_paths`: globs for files whose change atelier never merges by itself.
export function manualMergeHits(paths, globs) {
	const res = globs.map(globToRegExp);
	return paths.filter((p) => res.some((r) => r.test(p)));
}

// One `gh pr view --json state,reviewDecision,headRefOid,statusCheckRollup` object → { state, reason, head }.
// `state` is approved | manual | pending | merged. Pure: no I/O, no clock; `sinceStartMs` feeds the grace only.
export function classify(pr, { checks = [], sinceStartMs = 0, graceMs = START_GRACE_MINUTES * 60_000, manualMergePaths = [] } = {}) {
	const head = pr.headRefOid ?? null;
	const out = (state, reason) => ({ state, reason, head });
	if (pr.state === "MERGED") return out("merged", "the PR is merged");
	// A change to a manual_merge_paths path is never merged by atelier, whatever approved it: a person merges it.
	const hits = manualMergeHits((pr.files ?? []).map((f) => f.path ?? f), manualMergePaths);
	if (hits.length) return out("manual", `the PR changes paths marked manual-merge (${hits.slice(0, 3).join(", ")}${hits.length > 3 ? `, +${hits.length - 3} more` : ""}), which atelier never merges: a person has to review and merge`);
	if (pr.reviewDecision === "APPROVED") return out("approved", "the review decision is APPROVED");
	if (pr.reviewDecision === "CHANGES_REQUESTED") return out("manual", "changes were requested: a person has to review");
	if (!pr.reviewDecision) return out("approved", "no review is required");
	if (checks.length === 0) return out("manual", "a review is required and no automatic approval is configured (.agents/aw/merge.yml approval.wait_for): a person has to review");

	const contexts = pr.statusCheckRollup ?? [];
	const phaseOf = (node) => {
		if (node.__typename === "StatusContext") return { phase: { SUCCESS: "passed", PENDING: "pending", EXPECTED: "pending" }[node.state] ?? "failed", verdict: node.state };
		return { phase: node.status !== "COMPLETED" ? "pending" : node.conclusion === "SUCCESS" ? "passed" : "failed", verdict: node.conclusion };
	};
	// A check can have several runs (one per event): it passed if any run passed, is pending if any still runs, failed only when every run finished without passing.
	const phases = checks.map((re) => {
		const nodes = contexts.filter((c) => re.test(c.name ?? c.context ?? ""));
		if (!nodes.length) return { label: String(re.source), phase: "missing" };
		const runs = nodes.map((n) => ({ label: n.name ?? n.context, ...phaseOf(n) }));
		return runs.find((r) => r.phase === "passed") ?? runs.find((r) => r.phase === "pending") ?? runs[0];
	});
	const failed = phases.find((p) => p.phase === "failed");
	if (failed) return out("manual", `${failed.label} finished ${String(failed.verdict).toLowerCase()}, so it did not approve: a person has to review`);
	const missing = phases.filter((p) => p.phase === "missing");
	if (missing.length && sinceStartMs >= graceMs) return out("manual", `${missing.map((p) => p.label).join(", ")} did not appear: a person has to review`);
	const waiting = phases.filter((p) => p.phase !== "passed");
	if (waiting.length) return out("pending", `${waiting.map((p) => `${p.label} ${p.phase === "missing" ? "has not started" : "is still running"}`).join("; ")}`);
	const names = phases.map((p) => p.label).join(", ");
	// The merge needs the review decision itself: a passed check whose review has not landed yet is still waiting.
	if (sinceStartMs < graceMs) return out("pending", `${names} passed; waiting for the review decision to turn APPROVED`);
	return out("manual", `${names} passed but the review decision is still ${pr.reviewDecision}: a person has to review`);
}

// The atelier.yml human rules that matched, applied to an approval only: a PR that already waits or needs a person
// says so first. verify beats review beats approve, and every rule that is still open is named.
export function applyHumanRules(result, { matched = [], personApproved = false, humanVerified = null, go = false } = {}) {
	if (result.state !== "approved" || !matched.length) return result;
	const open = (need, done) => matched.filter((r) => r.need === need && !done);
	const name = (rs) => rs.map((r) => `${r.name}${r.why ? ` (${r.why})` : ""}`).join("; ");
	const verify = open("verify", humanVerified?.valid);
	if (verify.length) return { ...result, state: "manual", reason: `${result.reason}; human rule ${name(verify)} needs a person to test it and record \`state.mjs --human-verified --by "<name>" --head <sha>\`${humanVerified?.stale ? ` (the record on file is stale: ${humanVerified.stale})` : ""}` };
	const review = open("review", personApproved);
	if (review.length) return { ...result, state: "manual", reason: `${result.reason}; human rule ${name(review)} needs an approving review from a person (a bot's approval does not count)` };
	const approve = open("approve", go);
	if (approve.length) return { ...result, state: "ask", reason: `${result.reason}; human rule ${name(approve)}: waiting for your go (/atelier <pr-url> --merge)` };
	return result;
}

// `gh api …/pulls/<n>/reviews`: true when a person's latest review is APPROVED on the head commit. A bot
// (user.type "Bot") never counts, and an approval of an older commit does not cover what was pushed after it.
export function personApprovedFrom(reviews, head) {
	const latest = new Map();
	for (const r of reviews ?? []) if (r.user?.login && r.state !== "COMMENTED") latest.set(r.user.login, r);
	return [...latest.values()].some((r) => r.state === "APPROVED" && r.user.type === "User" && !!head && !!r.commit_id && sameSha(r.commit_id, head));
}

// Who starts the merge once it is approved. `auto` (the default): atelier does. `ask`, or a run's own
// `--stop-before merge`: the run ends `ask`, ready to merge, until a person re-runs it with `--merge` (`go`).
// Only an approval is turned into `ask`: a PR that still needs a review, a wait, or a new gate run says so first.
export function applyAutonomy(result, { autonomy = "auto", stopBefore = null, go = false, source = "merge.yml" } = {}) {
	if (result.state !== "approved" || go) return result;
	const why = stopBefore === "merge" ? "--stop-before merge" : autonomy === "ask" ? `autonomy: ask (.agents/aw/${source})` : null;
	return why ? { ...result, state: "ask", reason: `${result.reason}; ${why}: waiting for your go` } : result;
}

// The repo's approval settings: .agents/aw/atelier.yml (merged over the skill's defaults, with its human rules) when it
// exists, else the legacy .agents/aw/merge.yml parsed with deployment-verify's YAML reader; neither file → {}.
// merge.yml manual_merge_paths applies either way: atelier.yml has no rule that leaves the merge to a person's hands.
// merge.yml autonomy applies while atelier.yml sets none, so a hand-written atelier.yml never drops `autonomy: ask`.
export async function loadApprovalConfig(repoDir) {
	const path = join(repoDir, ".agents", "aw", "merge.yml");
	const legacy = existsSync(path) ? await readLegacy(path) : null;
	const manual = (Array.isArray(legacy?.manual_merge_paths) ? legacy.manual_merge_paths : legacy?.manual_merge_paths ? [legacy.manual_merge_paths] : []).map(String);
	const manualOut = manual.length ? { manualMergePaths: manual } : {};
	const cfg = await atelierConfig(repoDir);
	if (cfg) {
		const a = cfg.stages?.merge?.approval ?? {};
		const legacyAutonomy = legacyAutonomyFrom(await legacyMergeValue(repoDir, "autonomy", "autonomy"));
		const autonomy = legacyAutonomy ? { autonomy: legacyAutonomy, autonomySource: "merge.yml" } : { autonomy: cfg.autonomy };
		return { source: "atelier.yml", ...autonomy, waitFor: (a.wait_for ?? []).map(String), maxWaitMinutes: a.max_wait_minutes, startGraceMinutes: a.start_grace_minutes, humanRules: cfg.human ?? [], ...manualOut };
	}
	if (!legacy) return {};
	const a = legacy.approval ?? {};
	const list = Array.isArray(a.wait_for) ? a.wait_for : a.wait_for ? [a.wait_for] : [];
	const number = (v, label) => {
		if (v === undefined || v === null) return undefined;
		const n = Number(v);
		if (!Number.isFinite(n) || n < 0) throw new Error(`.agents/aw/merge.yml approval.${label} must be a non-negative number, got ${v}`);
		return n;
	};
	const autonomy = legacyAutonomyFrom(legacy.autonomy);
	return { ...(autonomy ? { autonomy } : {}), ...manualOut, waitFor: list.map(String), maxWaitMinutes: number(a.max_wait_minutes, "max_wait_minutes"), startGraceMinutes: number(a.start_grace_minutes, "start_grace_minutes") };
}

// Absent means `auto` (the caller's default); a value that is neither is a typo, never a silent `auto`.
function legacyAutonomyFrom(value) {
	if (value === undefined || value === null) return null;
	const autonomy = String(value);
	if (!AUTONOMY.includes(autonomy)) throw new Error(`.agents/aw/merge.yml autonomy must be ${AUTONOMY.join(" or ")}, got ${autonomy}`);
	return autonomy;
}

async function readLegacy(path) {
	const { parseYaml } = await import(pathToFileURL(join(skillDir("deployment-verify", "testing", "DEPLOYMENT_VERIFY_DIR"), "scripts", "yaml-lite.mjs")).href);
	return parseYaml(readFileSync(path, "utf8")) ?? {};
}

// Every `--check <regex>` on the command line, in order (parseArgs keeps only the last).
export function checkFlags(argv) {
	return argv.flatMap((a, i) => (a === "--check" && argv[i + 1] && !argv[i + 1].startsWith("--") ? [argv[i + 1]] : []));
}

// `check()` returns classify()'s result. All time and I/O is injected.
export async function waitForApproval({ check, expectedHead = null, maxWaitMs, intervalMs, graceMs = START_GRACE_MINUTES * 60_000, now = Date.now, sleep }) {
	const start = now();
	const grace = Math.min(graceMs, maxWaitMs);
	let polls = 0;
	let errors = 0;
	for (;;) {
		let r;
		try {
			r = await check(now() - start, grace);
			errors = 0;
		} catch (e) {
			if (++errors >= MAX_CONSECUTIVE_ERRORS || now() - start >= maxWaitMs) throw e;
			await sleep(intervalMs);
			continue;
		}
		polls++;
		const waitedMs = now() - start;
		const done = (result) => ({ ...result, polls, waited_s: Math.round(waitedMs / 1000) });
		if (r.state === "merged") return done(r);
		if (expectedHead && r.head && !sameSha(expectedHead, r.head)) {
			return done({ ...r, state: "moved", reason: `head moved: expected ${expectedHead.slice(0, 7)}, PR is at ${r.head.slice(0, 7)}` });
		}
		if (r.state === "approved" || r.state === "manual") return done(r);
		if (waitedMs >= maxWaitMs) return done(r);
		await sleep(intervalMs);
	}
}

function minutes(value, fallback, label) {
	const raw = value ?? fallback;
	const n = typeof raw === "boolean" ? NaN : Number(raw);
	if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a non-negative number, got ${raw}`);
	return n;
}

function readPr(pr) {
	const text = execFileSync("gh", ["pr", "view", pr, "--json", "state,reviewDecision,headRefOid,statusCheckRollup,files"], { encoding: "utf8" });
	return JSON.parse(text);
}

function readReviews(pr) {
	const n = String(pr).match(/\/pull\/(\d+)/)?.[1];
	const repo = repoOfPr(pr);
	if (!n || !repo) throw new Error(`cannot read reviews: ${pr} is not a PR URL`);
	return JSON.parse(execFileSync("gh", ["api", `repos/${repo}/pulls/${n}/reviews`, "--paginate", "--slurp"], { encoding: "utf8" })).flat();
}

// The human-verified record on the PR's state comment, judged against the head by merge-gate's own rule.
async function liveHumanVerified(pr, head, repoDir) {
	const { findHumanVerified, humanVerifiedStatus } = await import("./merge-gate.mjs");
	const view = JSON.parse(execFileSync("gh", ["pr", "view", pr, "--json", "comments"], { encoding: "utf8" }));
	const raw = findHumanVerified((view.comments ?? []).map((c) => c.body ?? "").reverse());
	return raw ? humanVerifiedStatus(raw, { head, repoDir }) : null;
}

async function selfTest() {
	const { t, done } = makeTester("approval-wait");
	const sha = "a".repeat(40);
	const run = (name, status, conclusion) => ({ __typename: "CheckRun", name, status, conclusion });
	const pr = (over = {}) => ({ state: "OPEN", reviewDecision: "REVIEW_REQUIRED", headRefOid: sha, statusCheckRollup: [], ...over });
	const dp = (status, conclusion) => run("Darkplane auto-approval", status, conclusion);

	const DP = [/darkplane auto-approval/i];
	const cls = (p, o = {}) => classify(p, { checks: DP, ...o });

	const sens = ["secrets/**", "**/*.pem", ".github/workflows/"];
	const withFiles = (paths, over = {}) => pr({ reviewDecision: "", files: paths.map((path) => ({ path })), ...over });
	t("manual_merge_paths: no globs configured never holds", classify(withFiles(["secrets/a.txt"])).state === "approved");
	t("manual_merge_paths: a changed file under a globbed folder holds", (() => { const r = classify(withFiles(["src/a.ts", "secrets/k/a.txt"]), { manualMergePaths: sens }); return r.state === "manual" && /paths marked manual-merge \(secrets\/k\/a\.txt\)/.test(r.reason); })());
	t("manual_merge_paths: ** and a bare extension match at any depth", classify(withFiles(["a/b/c/key.pem"]), { manualMergePaths: sens }).state === "manual");
	t("manual_merge_paths: a trailing-slash glob covers the folder", classify(withFiles([".github/workflows/ci.yml"]), { manualMergePaths: sens }).state === "manual");
	t("manual_merge_paths: other files do not trip it", classify(withFiles(["src/secrets.ts", "docs/pem.md"]), { manualMergePaths: sens }).state === "approved");
	t("manual_merge_paths: even an APPROVED review does not let atelier merge it", classify(withFiles(["secrets/a"], { reviewDecision: "APPROVED" }), { manualMergePaths: sens }).state === "manual");
	t("manual_merge_paths: a merged PR is still merged", classify(withFiles(["secrets/a"], { state: "MERGED" }), { manualMergePaths: sens }).state === "merged");
	t("a merged PR is merged", cls(pr({ state: "MERGED" })).state === "merged");
	t("an APPROVED review decision approves", cls(pr({ reviewDecision: "APPROVED" })).state === "approved");
	t("changes requested is manual", cls(pr({ reviewDecision: "CHANGES_REQUESTED" })).state === "manual");
	t("no review required means approved, with no check named", classify(pr({ reviewDecision: "" })).state === "approved");
	t("a required review with no check named is manual at once", (() => { const r = classify(pr()); return r.state === "manual" && /no automatic approval is configured/.test(r.reason); })());
	t("a passed named check waits for the review decision to turn APPROVED", (() => { const r = cls(pr({ statusCheckRollup: [dp("COMPLETED", "SUCCESS")] })); return r.state === "pending" && /waiting for the review decision/.test(r.reason); })());
	t("a passed named check whose review never lands is manual after the grace", (() => { const r = cls(pr({ statusCheckRollup: [dp("COMPLETED", "SUCCESS")] }), { sinceStartMs: 6 * 60_000 }); return r.state === "manual" && /still REVIEW_REQUIRED/.test(r.reason); })());
	t("a passed named check with the decision APPROVED approves", cls(pr({ reviewDecision: "APPROVED", statusCheckRollup: [dp("COMPLETED", "SUCCESS")] })).state === "approved");
	t("two runs of the named check, one skipped and one passed, count as passed", cls(pr({ statusCheckRollup: [dp("COMPLETED", "SKIPPED"), dp("COMPLETED", "SUCCESS")] })).state === "pending");
	t("two runs, one skipped and one still running, are pending", cls(pr({ statusCheckRollup: [dp("COMPLETED", "SKIPPED"), dp("IN_PROGRESS", null)] })).state === "pending");
	t("two runs that all finished without passing are manual", cls(pr({ statusCheckRollup: [dp("COMPLETED", "SKIPPED"), dp("COMPLETED", "FAILURE")] })).state === "manual");
	t("a running named check is pending", cls(pr({ statusCheckRollup: [dp("IN_PROGRESS", null)] })).state === "pending");
	t("a queued named check is pending", cls(pr({ statusCheckRollup: [dp("QUEUED", null)] })).state === "pending");
	for (const conclusion of ["FAILURE", "NEUTRAL", "SKIPPED", "CANCELLED", "TIMED_OUT"]) {
		const r = cls(pr({ statusCheckRollup: [dp("COMPLETED", conclusion)] }));
		t(`a named check that finished ${conclusion} is manual`, r.state === "manual" && r.reason.includes(conclusion.toLowerCase()), JSON.stringify(r));
	}
	const status = (state) => ({ __typename: "StatusContext", context: "Darkplane auto-approval", state });
	t("a commit status PENDING is pending", cls(pr({ statusCheckRollup: [status("PENDING")] })).state === "pending");
	t("a commit status SUCCESS waits for the review decision", cls(pr({ statusCheckRollup: [status("SUCCESS")] })).state === "pending");
	t("a commit status ERROR is manual", cls(pr({ statusCheckRollup: [status("ERROR")] })).state === "manual");
	t("other checks are not the named one", cls(pr({ statusCheckRollup: [run("Run E2E tests", "COMPLETED", "SUCCESS")] })).state === "pending");
	t("a named check that has not shown up waits through the grace", cls(pr(), { sinceStartMs: 60_000 }).state === "pending");
	t("a named check that never shows up is manual after the grace", (() => { const r = cls(pr(), { sinceStartMs: 6 * 60_000 }); return r.state === "manual" && /did not appear/.test(r.reason); })());
	t("the grace is configurable", cls(pr(), { sinceStartMs: 60_000, graceMs: 30_000 }).state === "manual");

	const two = [/darkplane auto-approval/i, /policy-bot/i];
	const both = [dp("COMPLETED", "SUCCESS"), run("policy-bot", "COMPLETED", "SUCCESS")];
	t("several named checks: all passed, decision APPROVED, approves", classify(pr({ reviewDecision: "APPROVED", statusCheckRollup: both }), { checks: two }).state === "approved");
	t("several named checks: all passed, review not yet APPROVED, waits", classify(pr({ statusCheckRollup: both }), { checks: two }).state === "pending");
	t("several named checks: one failing is manual even while another runs", classify(pr({ statusCheckRollup: [dp("COMPLETED", "FAILURE"), run("policy-bot", "IN_PROGRESS", null)] }), { checks: two }).state === "manual");
	t("several named checks: one still running is pending", classify(pr({ statusCheckRollup: [dp("COMPLETED", "SUCCESS"), run("policy-bot", "IN_PROGRESS", null)] }), { checks: two }).state === "pending");
	t("several named checks: one missing after the grace is manual", classify(pr({ statusCheckRollup: [dp("COMPLETED", "SUCCESS")] }), { checks: two, sinceStartMs: 6 * 60_000 }).state === "manual");
	t("a regex names the check, whatever the repo calls it", classify(pr({ statusCheckRollup: [run("Other bot", "COMPLETED", "SUCCESS")] }), { checks: [/other bot/i] }).reason.startsWith("Other bot passed"));

	t("--check flags are all collected, in order", JSON.stringify(checkFlags(["--pr", "x", "--check", "a", "--max-wait", "1", "--check", "b"])) === '["a","b"]');
	t("a --check with no value is ignored", checkFlags(["--check"]).length === 0 && checkFlags(["--check", "--pr", "x"]).length === 0);

	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const repo = mkdtempSync(join(tmpdir(), "approval-wait-"));
	t("no merge.yml means no config", Object.keys(await loadApprovalConfig(repo)).length === 0);
	mkdirSync(join(repo, ".agents", "aw"), { recursive: true });
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), 'version: 1\napproval:\n  wait_for:\n    - "Darkplane auto-approval"\n    - policy-bot\n  max_wait_minutes: 10\n  start_grace_minutes: 2\n');
	const cfg = await loadApprovalConfig(repo);
	t("merge.yml names the checks and the timings", JSON.stringify(cfg) === JSON.stringify({ waitFor: ["Darkplane auto-approval", "policy-bot"], maxWaitMinutes: 10, startGraceMinutes: 2 }), JSON.stringify(cfg));
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), "approval:\n  wait_for: policy-bot\n");
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), 'manual_merge_paths: ["infra/**", "**/*.pem"]\n');
	t("merge.yml manual_merge_paths are read", JSON.stringify((await loadApprovalConfig(repo)).manualMergePaths) === '["infra/**","**/*.pem"]');
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), "approval:\n  wait_for: policy-bot\n");
	t("a single wait_for string is one check", JSON.stringify((await loadApprovalConfig(repo)).waitFor) === '["policy-bot"]');
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), "approval:\n  max_wait_minutes: soon\n");
	let bad = "";
	try { await loadApprovalConfig(repo); } catch (e) { bad = e.message; }
	t("a bad number in merge.yml is an error, not a silent default", /max_wait_minutes must be a non-negative number/.test(bad), bad);
	// autonomy: who starts the merge once it is approved.
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), "version: 1\nautonomy: ask\n");
	t("merge.yml autonomy: ask is read", (await loadApprovalConfig(repo)).autonomy === "ask");
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), "version: 1\nautonomy: sometimes\n");
	bad = "";
	try { await loadApprovalConfig(repo); } catch (e) { bad = e.message; }
	t("✗ an unknown autonomy value is an error, never a silent auto", /autonomy must be auto or ask, got sometimes/.test(bad), bad);
	const granted = { state: "approved", reason: "the review decision is APPROVED", head: "abc1234" };
	t("autonomy auto (the default) merges on an approval", applyAutonomy(granted).state === "approved" && applyAutonomy(granted, { autonomy: "auto" }).state === "approved");
	const asked = applyAutonomy(granted, { autonomy: "ask" });
	t("autonomy ask turns an approval into ask, naming the setting", asked.state === "ask" && /autonomy: ask \(\.agents\/aw\/merge\.yml\): waiting for your go$/.test(asked.reason) && asked.head === "abc1234", JSON.stringify(asked));
	t("--stop-before merge asks on one run, whatever the repo's default", applyAutonomy(granted, { autonomy: "auto", stopBefore: "merge" }).state === "ask" && /--stop-before merge: waiting for your go$/.test(applyAutonomy(granted, { stopBefore: "merge" }).reason));
	t("--merge is the go: an approval merges even under autonomy ask or --stop-before", applyAutonomy(granted, { autonomy: "ask", go: true }).state === "approved" && applyAutonomy(granted, { stopBefore: "merge", go: true }).state === "approved");
	t("✗ only an approval becomes ask: manual, pending, moved, and merged keep their own state", ["manual", "pending", "moved", "merged"].every((state) => applyAutonomy({ ...granted, state }, { autonomy: "ask" }).state === state));
	t("ask has its own exit code", EXIT_CODES.ask === 5 && new Set(Object.values(EXIT_CODES)).size === 5 && !Object.values(EXIT_CODES).includes(2));
	// .agents/aw/atelier.yml wins over merge.yml and carries its human rules.
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), 'manual_merge_paths: ["secrets/**"]\n');
	writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), "version: 1\n");
	t("merge.yml manual_merge_paths still apply when atelier.yml exists", JSON.stringify((await loadApprovalConfig(repo)).manualMergePaths) === '["secrets/**"]');
	writeFileSync(join(repo, ".agents", "aw", "merge.yml"), "approval:\n  wait_for: legacy-bot\nautonomy: ask\n");
	writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), 'version: 1\nstages:\n  merge:\n    approval:\n      wait_for: ["Darkplane auto-approval"]\nhuman:\n  - name: infra\n    when:\n      paths: ["infra/**"]\n    need: approve\n');
	const fromAtelier = await loadApprovalConfig(repo);
	t("atelier.yml approval wins over merge.yml, with the defaults filled in", fromAtelier.source === "atelier.yml" && JSON.stringify(fromAtelier.waitFor) === '["Darkplane auto-approval"]' && fromAtelier.maxWaitMinutes === 5 && fromAtelier.startGraceMinutes === 5 && fromAtelier.humanRules[0]?.name === "infra", JSON.stringify(fromAtelier));
	t("merge.yml autonomy: ask still applies when atelier.yml sets no autonomy, naming merge.yml", fromAtelier.autonomy === "ask" && fromAtelier.autonomySource === "merge.yml", JSON.stringify(fromAtelier));
	writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), "version: 1\nautonomy: auto\n");
	t("an atelier.yml autonomy wins over merge.yml", (await loadApprovalConfig(repo)).autonomy === "auto");
	t("autonomy ask from atelier.yml names atelier.yml", /autonomy: ask \(\.agents\/aw\/atelier\.yml\)/.test(applyAutonomy(granted, { autonomy: "ask", source: "atelier.yml" }).reason));
	writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), "version: 1\nautonomy: sometimes\n");
	bad = "";
	try { await loadApprovalConfig(repo); } catch (e) { bad = e.message; }
	t("✗ an invalid atelier.yml is an error, never a fall back to merge.yml", /atelier\.yml is invalid: autonomy/.test(bad), bad);
	const rule = (need) => ({ name: `r-${need}`, when: { paths: ["x"] }, need, why: `because ${need}` });
	t("human approve: an approval becomes ask, naming the rule", (() => { const r = applyHumanRules(granted, { matched: [rule("approve")] }); return r.state === "ask" && /human rule r-approve \(because approve\): waiting for your go/.test(r.reason); })());
	t("human approve: --merge is the go", applyHumanRules(granted, { matched: [rule("approve")], go: true }).state === "approved");
	t("human review: manual until a person approved", applyHumanRules(granted, { matched: [rule("review")] }).state === "manual" && applyHumanRules(granted, { matched: [rule("review")], personApproved: true }).state === "approved");
	t("human review: --merge is not a review", applyHumanRules(granted, { matched: [rule("review")], go: true }).state === "manual");
	t("human verify: manual until a live human-verified record", applyHumanRules(granted, { matched: [rule("verify")] }).state === "manual" && applyHumanRules(granted, { matched: [rule("verify")], humanVerified: { valid: true } }).state === "approved");
	t("human verify: a stale record is named and does not count", /stale: the diff since/.test(applyHumanRules(granted, { matched: [rule("verify")], humanVerified: { valid: false, stale: "the diff since abc touches a UI file" } }).reason));
	t("human: verify beats review beats approve", applyHumanRules(granted, { matched: [rule("approve"), rule("review"), rule("verify")], personApproved: true }).reason.includes("r-verify") && applyHumanRules(granted, { matched: [rule("approve"), rule("review")] }).state === "manual");
	t("human: only an approval is changed; pending, manual and moved keep theirs", ["pending", "manual", "moved", "merged"].every((state) => applyHumanRules({ ...granted, state }, { matched: [rule("verify")] }).state === state));
	t("human: no matched rule leaves the approval", applyHumanRules(granted, { matched: [] }) === granted);
	const HEAD = "abcdef1234567";
	const rv = (login, type, state, commit_id = HEAD) => ({ user: { login, type }, state, commit_id });
	t("a person's APPROVED review of the head counts", personApprovedFrom([rv("ana", "User", "APPROVED")], HEAD));
	t("✗ a bot's APPROVED review does not", !personApprovedFrom([rv("darkplane[bot]", "Bot", "APPROVED")], HEAD));
	t("✗ an approval of an older commit does not", !personApprovedFrom([rv("ana", "User", "APPROVED", "0123456789abc")], HEAD) && !personApprovedFrom([rv("ana", "User", "APPROVED")], null));
	t("a later CHANGES_REQUESTED replaces the person's approval; a later comment does not", !personApprovedFrom([rv("ana", "User", "APPROVED"), rv("ana", "User", "CHANGES_REQUESTED")], HEAD) && personApprovedFrom([rv("ana", "User", "APPROVED"), rv("ana", "User", "COMMENTED")], HEAD));
	rmSync(repo, { recursive: true, force: true });

	const clock = () => {
		let ms = 0;
		return { now: () => ms, sleep: async (d) => { ms += d; } };
	};
	const sequence = (...states) => {
		let i = 0;
		return async () => {
			const s = states[Math.min(i++, states.length - 1)];
			return typeof s === "string" ? { state: s, reason: s, head: sha } : s;
		};
	};
	const wait = (check, opts = {}) => waitForApproval({ check, maxWaitMs: 10 * 60_000, intervalMs: 30_000, ...clock(), ...opts });

	const ok = await wait(sequence("approved"));
	t("approved ends at once", ok.state === "approved" && ok.polls === 1 && ok.waited_s === 0);
	const later = await wait(sequence("pending", "pending", "approved"));
	t("pending keeps waiting until approved", later.state === "approved" && later.polls === 3 && later.waited_s === 60, JSON.stringify(later));
	const declined = await wait(sequence("pending", "manual"));
	t("manual ends the wait", declined.state === "manual" && declined.polls === 2);
	const stuck = await wait(sequence("pending"));
	t("pending past --max-wait ends as pending", stuck.state === "pending" && stuck.waited_s === 600, JSON.stringify(stuck));
	const seen = [];
	await wait(async (_since, g) => { seen.push(g); return { state: "approved", reason: "a", head: sha }; }, { maxWaitMs: 60_000, graceMs: 300_000 });
	t("the grace never exceeds --max-wait", seen[0] === 60_000, JSON.stringify(seen));
	const zero = await wait(sequence("pending", "approved"), { maxWaitMs: 0 });
	t("--max-wait 0 reads once and never sleeps", zero.state === "pending" && zero.polls === 1 && zero.waited_s === 0);
	const merged = await wait(sequence("merged"));
	t("an already merged PR ends as merged", merged.state === "merged");
	const moved = await wait(sequence({ state: "approved", reason: "a", head: "b".repeat(40) }), { expectedHead: sha });
	t("an approval of another head is `moved`, never approved", moved.state === "moved" && /head moved/.test(moved.reason), JSON.stringify(moved));
	const grace = [];
	await wait(async (sinceStart, graceMs) => { grace.push([sinceStart, graceMs]); return sinceStart >= 90_000 ? { state: "approved", reason: "a", head: sha } : { state: "pending", reason: "p", head: sha }; });
	t("the check receives the elapsed time and the grace", grace.length === 4 && grace[3][0] === 90_000 && grace[0][1] === 300_000, JSON.stringify(grace));
	let calls = 0;
	const flaky = async () => { if (++calls < 3) throw new Error("HTTP 502"); return { state: "approved", reason: "a", head: sha }; };
	t("a transient read error is retried", (await wait(flaky)).state === "approved" && calls === 3);
	let threw = "";
	try { await wait(async () => { throw new Error("HTTP 401"); }); } catch (e) { threw = e.message; }
	t("a persistent read error fails after three tries", threw === "HTTP 401");
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	try {
		if (!a.pr || typeof a.pr !== "string") throw new Error("pass --pr <url>");
		if (a["stop-before"] !== undefined && a["stop-before"] !== "merge") throw new Error(`--stop-before takes "merge", got ${a["stop-before"]}`);
		const interval = minutes(a.interval, DEFAULT_INTERVAL_SECONDS, "--interval (seconds)");
		const cfg = await loadApprovalConfig(typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd());
		const named = checkFlags(process.argv.slice(2));
		const checks = (named.length ? named : cfg.waitFor ?? []).map((re) => new RegExp(re, "i"));
		const maxWait = minutes(a["max-wait"], cfg.maxWaitMinutes ?? DEFAULT_MAX_WAIT_MINUTES, "--max-wait (minutes)");
		const graceMs = (cfg.startGraceMinutes ?? START_GRACE_MINUTES) * 60_000;
		const waited = await waitForApproval({
			check: async (sinceStartMs, grace) => classify(readPr(a.pr), { checks, sinceStartMs, graceMs: grace, manualMergePaths: cfg.manualMergePaths ?? [] }),
			expectedHead: typeof a.head === "string" ? a.head : null,
			maxWaitMs: maxWait * 60_000,
			intervalMs: Math.max(1, interval) * 1000,
			graceMs,
			sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		});
		const autonomy = cfg.autonomy ?? "auto";
		const go = !!a.merge;
		const rules = cfg.humanRules ?? [];
		const repoDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
		const matched = rules.length && waited.state === "approved" ? matchHumanRules(rules, prFacts(a.pr, { gateFile: typeof a["gate-file"] === "string" ? a["gate-file"] : null, needGate: rules.some((r) => needsGateFacts(r.when)), repoDir })) : [];
		const humanVerified = matched.some((r) => r.need === "verify") ? await liveHumanVerified(a.pr, waited.head, repoDir) : null;
		const personApproved = matched.some((r) => r.need === "review") ? personApprovedFrom(readReviews(a.pr), waited.head) : false;
		const ruled = applyHumanRules(waited, { matched, personApproved, humanVerified, go });
		const result = applyAutonomy(ruled, { autonomy, stopBefore: a["stop-before"] ?? null, go, source: cfg.autonomySource ?? cfg.source ?? "merge.yml" });
		console.log(JSON.stringify({ ...result, autonomy, max_wait_minutes: maxWait, human: matched.map((r) => ({ name: r.name, need: r.need })) }, null, 2));
		console.log(`APPROVAL_WAIT: ${result.state} — ${result.reason}`);
		process.exit(EXIT_CODES[result.state] ?? 2);
	} catch (e) {
		console.error(`approval-wait.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
