#!/usr/bin/env node
// guard.mjs — Claude Code hooks that keep an /atelier session from moving past unresolved review
// threads or a merge gate that has not itself passed, and flag a session that drifts: opens a PR
// by hand and never records a stage.
//
//   node guard.mjs --event UserPromptSubmit|PreToolUse|PostToolUse|Stop   reads the hook input JSON on stdin
//   node guard.mjs --self-test
//
// Every hook is silent in a session that never started /atelier: a marker file per session_id, written when the
// prompt starts with /atelier or the Skill tool runs `atelier`, is what scopes them.
// The decisions (what a command does, whether to deny it, when to block a stop) live in ./core.mjs,
// shared with the Amp plugin (../index.ts) so the two hosts never disagree about what counts as drift.
// Threads come from the prepare skill's scripts/threads.mjs (PREPARE_DIR, ~/.claude/skills/prepare, ~/.agents/skills/prepare).
// Every failure (no prepare skill, gh down, a timeout, bad input) is silent: the scripts' own gates stay the hard stop.
//
// Env: ATELIER_GUARD_DIR      marker directory (default ~/.claude/state/atelier-guard)
//      ATELIER_GUARD_THREADS_FIXTURE=open|clear|error   stub the thread lookup (tests)
//      ATELIER_GUARD_STAGE_FIXTURE=<json>|error   stub the sticky-comment lookup (tests)
//      ATELIER_GUARD_ABANDON_LOG=<file>   append abandoned holds there instead of writing them to the PR (tests)
//      ATELIER_GUARD_CWD_REPO_FIXTURE=<owner/repo>|""   stub resolveCwdRepo, core.mjs's git-remote lookup (tests)

import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { rmSync, writeFileSync } from "node:fs";

import {
	bashDecision,
	buildContextLines,
	classify,
	driftDecision,
	extractOutputText,
	isAtelierPrompt,
	isAtelierScriptCall,
	isAtelierSkill,
	isGhPrCreate,
	isRealGateCall,
	lookupCi,
	lookupStage,
	sealOfRegion,
	lookupThreads,
	markerPath,
	noteBashCall,
	noteBashResult,
	noteApprovalResult,
	noteGateResult,
	noteNextResult,
	noteSkillCall,
	prCreateDecision,
	prFromPrompt,
	prTarget,
	recordAbandoned,
	runFlags,
	stageStop,
	readMarker,
	resealRequest,
	startSession,
	stopThreadsDecision,
	writeMarker,
} from "./core.mjs";

const markerDir = () => process.env.ATELIER_GUARD_DIR || join(homedir(), ".claude", "state", "atelier-guard");

// One hook event → the JSON to print, or null for silence.
export async function handle(event, input, { dir = markerDir(), threads = lookupThreads, ci = lookupCi, stage = lookupStage, abandon = recordAbandoned } = {}) {
	const id = input?.session_id;
	if (!id) return null;

	if (event === "UserPromptSubmit") {
		if (!isAtelierPrompt(input.prompt)) return null;
		const marker = startSession(dir, id, prFromPrompt(input.prompt), { ...runFlags(input.prompt), resetStops: true });
		const [th, c] = marker.pr ? await Promise.all([threads(marker.pr), ci(marker.pr)]) : [null, null];
		const lines = buildContextLines({ pr: marker.pr, th, ci: c });
		return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: lines.join("\n") } };
	}

	if (event === "PreToolUse") {
		if (input.tool_name === "Skill") {
			const skill = input.tool_input?.skill;
			if (isAtelierSkill(skill)) {
				const args = input.tool_input?.args ?? "";
				const flags = runFlags(args);
				startSession(dir, id, prFromPrompt(args), { ...flags, fromSession: flags.fromSession || (!args.trim() && (readMarker(dir, id)?.fromSession ?? false)) });
			} else {
				const marker = readMarker(dir, id);
				if (marker) writeMarker(dir, id, noteSkillCall(marker, skill));
			}
			return null;
		}
		if (input.tool_name !== "Bash") return null;
		const command = input.tool_input?.command;
		let marker = readMarker(dir, id);
		if (!marker && isAtelierScriptCall(command)) marker = startSession(dir, id, prTarget(command)); // a run that never typed /atelier
		if (!marker) return null;
		marker = noteBashCall(marker, command);
		writeMarker(dir, id, marker);
		if (classify(command) === "reseal") {
			const request = resealRequest(command);
			const reason = request ? `${request.title}\n\n${request.message}` : bashDecision({ command, threads: null, marker }).reason;
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: request ? "ask" : "deny", permissionDecisionReason: reason } };
		}
		if (isGhPrCreate(command)) {
			const denied = prCreateDecision(marker);
			if (denied) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: denied.reason } };
		}
		const pr = prTarget(command) ?? marker.pr;
		const th = classify(command) ? await threads(pr) : null;
		const denied = bashDecision({ command, threads: th, marker });
		if (denied) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: denied.reason } };
		if (classify(command)) writeMarker(dir, id, { ...marker, pr: pr ?? marker.pr, proceeded: true });
		return null;
	}

	if (event === "PostToolUse") {
		if (input.tool_name !== "Bash") return null;
		let marker = readMarker(dir, id);
		if (!marker) return null;
		const command = input.tool_input?.command;
		const output = extractOutputText(input.tool_response);
		if (isGhPrCreate(command)) marker = noteBashResult(marker, command, output);
		if (isRealGateCall(command)) marker = noteGateResult(marker, command, output);
		marker = noteNextResult(marker, command, output);
		marker = noteApprovalResult(marker, command, output);
		writeMarker(dir, id, marker);
		return null;
	}

	if (event === "Stop") {
		const marker = readMarker(dir, id);
		if (!marker) return null;
		// While Claude continues from a block (stop_hook_active), only the stage runner judges again: its own bound
		// ends the loop, and the one-shot thread and drift checks already spoke.
		if (!input.stop_hook_active) {
			const th = marker.proceeded ? await threads(marker.pr) : null;
			const stopped = stopThreadsDecision(marker, th);
			if (stopped) {
				writeMarker(dir, id, { ...marker, stopBlocked: true });
				return { decision: "block", reason: stopped.reason };
			}
			const drifted = driftDecision(marker);
			if (drifted) {
				writeMarker(dir, id, { ...marker, driftBlocked: true });
				return { decision: "block", reason: drifted.reason };
			}
		}
		const judged = await stageStop(marker, { lookup: stage, abandon });
		writeMarker(dir, id, judged.marker);
		if (judged.decision) return { decision: "block", reason: judged.decision.reason };
		const ended = judged.abandoned ?? judged.abandonFailed;
		if (ended) return { systemMessage: `atelier-guard: ${ended.stage} abandoned on ${marker.pr} at ${ended.head.slice(0, 7)} — ${judged.abandoned ? "an abandoned hold was recorded on the PR" : "the abandoned hold could not be written to the PR"}.` };
		return null;
	}

	return null;
}

async function selfTest() {
	// Unresolved: every test below assumes a bare PR number's repo cannot be learned from cwd (this
	// process's own git checkout, not a fixture, would otherwise leak in and make a bare-number test
	// depend on wherever the test happens to run from).
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "";
	let pass = 0;
	let fail = 0;
	const t = (name, ok, detail = "") => {
		if (ok) pass++;
		else {
			fail++;
			console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
		}
	};
	const dir = join(tmpdir(), `atelier-guard-${process.pid}-${Date.now()}`);
	const U = "https://github.com/acme/web/pull/41";
	const U2 = "https://github.com/acme/web/pull/42";
	let state = { state: "open", head: "abc1234def5678", count: 1, reason: "1 unresolved at abc1234: cursor[bot] card.tsx:45" };
	let liveState = null; // the PR's sticky comment as lookupStage reads it; null = unreadable, which fails open
	const abandons = [];
	const opts = { dir, threads: async () => state, ci: async () => ({ state: "green", reason: "1 check ran" }), stage: async () => liveState, abandon: async (pr, d) => (abandons.push({ pr, ...d }), true) };
	const bash = (s, command) => handle("PreToolUse", { session_id: s, tool_name: "Bash", tool_input: { command } }, opts);
	const bashResult = (s, command, tool_response) => handle("PostToolUse", { session_id: s, tool_name: "Bash", tool_input: { command }, tool_response }, opts);
	const denied = (r) => r?.hookSpecificOutput?.permissionDecision === "deny";

	t("no marker: the Bash hook is silent", (await bash("s0", `gh pr merge ${U}`)) === null);
	t("no marker: Stop is silent", (await handle("Stop", { session_id: "s0", stop_hook_active: false }, opts)) === null);
	t("a prompt that is not /atelier writes no marker and says nothing", (await handle("UserPromptSubmit", { session_id: "s0", prompt: "fix the bug" }, opts)) === null && !readMarker(dir, "s0"));

	const ctx = await handle("UserPromptSubmit", { session_id: "s1", prompt: `/atelier ${U}` }, opts);
	const text = ctx?.hookSpecificOutput?.additionalContext ?? "";
	t("/atelier <pr> injects the THREADS and CI lines and the rule", /THREADS: open/.test(text) && /CI: green/.test(text) && /never record Ready proceed with open threads/.test(text), text);
	t("/atelier <pr> also injects the merge-gate rule", /nothing merges .* until .* merge-gate\.mjs/.test(text) && /Ship it.* never skips or overrides/.test(text), text);
	t("/atelier <pr> writes the session marker with the PR", readMarker(dir, "s1")?.pr === U);
	const regionOf = (seal, row) => `<!-- intent:v1 -->\nDone when: desktop layout fits\nSealed: ${seal}\n${row}\n<!-- /intent -->\n`;
	const wasRow = "- AC-2 [ui:/chat] Fits at 768px — proof: ui";
	const oldSeal = sealOfRegion(regionOf("000000000000", wasRow));
	const intentFile = join(dir, "intent.md");
	writeFileSync(intentFile, regionOf(oldSeal, "- AC-2 [ui:/chat] Fits at 768/1280/1652px — proof: ui"));
	const wasFile = join(dir, "was.md");
	writeFileSync(wasFile, regionOf(oldSeal, wasRow));
	const reseal = `node /skills/intent.mjs --seal --reseal --after-build --body-file '${intentFile}' --was '${wasFile}' --behavior 'The chat page must also fit wide screens' --reason 'It only fit narrow screens, so wide-screen users saw it cut off'`;
	const resealAsk = (await bash("s1", reseal))?.hookSpecificOutput;
	t("reseal asks for native command approval with the proposed contract", resealAsk?.permissionDecision === "ask" && resealAsk.permissionDecisionReason.includes("768/1280/1652") && /^Approve: The chat page must also fit wide screens\n\nWhat changes: The chat page must also fit wide screens\n\nWhy it is needed: It only fit narrow screens/.test(resealAsk.permissionDecisionReason));
	t("a reseal with no behavior is denied, naming the flags it needs", /--behavior/.test((await bash("s1", reseal.replace(" --behavior 'The chat page must also fit wide screens'", "")))?.hookSpecificOutput?.permissionDecisionReason ?? ""));
	t("reseal approval is requested on every invocation, not remembered", (await bash("s1", reseal))?.hookSpecificOutput?.permissionDecision === "ask");
	t("reseal with additional shell commands remains denied", denied(await bash("s1", `${reseal}; echo surprise`)));
	t("open threads, no gate call yet: gh pr merge is denied", denied(await bash("s1", `gh pr merge ${U} --squash`)));
	t("open threads, no gate call yet: the REST merge is denied", denied(await bash("s1", "gh api -X PUT repos/acme/web/pulls/41/merge")));
	t("open threads: a Ready proceed record is denied (not a merge, so threads alone decide it)", denied(await bash("s1", `node state.mjs --record --stage ready --decision proceed --head abc --pr ${U}`)));
	t("open threads: a Merge proceed record is allowed (written after the merge, never classified)", (await bash("s1", `node state.mjs --record --stage merge --decision proceed --head abc --pr ${U}`)) === null);
	t("no gate call yet: the deny reason names merge-gate.mjs, not the threads", /MERGE_GATE: pass/.test((await bash("s1", `gh pr merge ${U}`)).hookSpecificOutput.permissionDecisionReason));
	t("a denied command does not count as proceeded", !readMarker(dir, "s1").proceeded);
	t("--early and --contract-only gate calls never unlock merging, even on MERGE_GATE: pass", (await bashResult("s1", `node merge-gate.mjs --pr ${U} --early`, "MERGE_GATE: pass — contract and report shape ok\n")) === null && readMarker(dir, "s1").gatePassedFor !== U);
	await bashResult("s1", `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: pass — every check is green\n");
	t("a real gate call's MERGE_GATE: pass unlocks the guard for that PR", readMarker(dir, "s1")?.gatePassedFor === U);
	t("the gate passed, so a merge is now denied for the threads reason instead", /THREADS: open/.test((await bash("s1", `gh pr merge ${U}`)).hookSpecificOutput.permissionDecisionReason));
	await bashResult("s1", `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: refuse — no proof the criteria hold\n");
	t("a later refusal re-locks the guard, even though an earlier call passed", readMarker(dir, "s1")?.gatePassedFor === null);
	t("relocked: the merge is denied again for the gate reason", /MERGE_GATE: pass/.test((await bash("s1", `gh pr merge ${U}`)).hookSpecificOutput.permissionDecisionReason));
	// A pass for one PR must never cover a merge of another — the pr-reviewer finding against this exact
	// guard: a session that checked U and then moved on to U2 (a later /atelier <U2>) is still denied.
	await bashResult("s1", `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: pass — every check is green\n");
	await handle("UserPromptSubmit", { session_id: "s1", prompt: `/atelier ${U2}` }, opts);
	t("a session that moves to a second PR is still denied: the first PR's pass does not carry over", denied(await bash("s1", `gh pr merge ${U2}`)));
	t("the deny reason names the new PR, not the one the gate actually checked", (await bash("s1", `gh pr merge ${U2}`)).hookSpecificOutput.permissionDecisionReason.includes(U2));

	// The same leak, through handle() end to end with bare PR numbers (SKILL.md's own <pr-url|#n> form):
	// pr-reviewer's finding on the first fix was that prFrom never read a bare number, so a session that
	// switched via /atelier <bare-number> kept a stale marker.pr and a bare-number merge slipped through.
	state = { state: "clear", head: "abc1234def5678", count: 0, reason: "every review thread resolved at abc1234 (1)" };
	await handle("UserPromptSubmit", { session_id: "s12", prompt: "/atelier 41" }, opts);
	await bashResult("s12", "node merge-gate.mjs --pr 41", "MERGE_GATE: pass — every check is green\n");
	t("bare numbers: gh pr merge 41 is allowed once the gate passed for 41 by bare number", (await bash("s12", "gh pr merge 41 --squash")) === null);
	await handle("UserPromptSubmit", { session_id: "s12", prompt: "/atelier 42" }, opts);
	const bareLeak = await bash("s12", "gh pr merge 42 --squash");
	t("bare numbers: moving to PR 42 and merging it bare (zero gate calls for 42) is still denied", denied(bareLeak) && /merge-gate\.mjs/.test(bareLeak.hookSpecificOutput.permissionDecisionReason));

	// A third round: a bare number carries no repo at all, so once the cwd's real repo IS resolvable, a
	// bare-number merge must still be held to the repo the gate pass was actually recorded for — not just
	// the number. Without this, a gate pass for one repo's PR #41 would cover a bare "gh pr merge 41" in an
	// entirely different repo sharing the same session.
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "acme/web";
	await handle("UserPromptSubmit", { session_id: "s13", prompt: `/atelier ${U}` }, opts);
	await bashResult("s13", `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: pass — every check is green\n");
	t("cwd repo resolvable: a bare-number merge for the matching repo still passes", (await bash("s13", "gh pr merge 41 --squash")) === null);
	const crossRepoLeak = await bash("s13", "gh pr merge https://github.com/other-org/other-repo/pull/41 --squash");
	t("cwd repo resolvable: a full-URL merge for a DIFFERENT repo sharing the same number is denied", denied(crossRepoLeak) && /merge-gate\.mjs/.test(crossRepoLeak.hookSpecificOutput.permissionDecisionReason));
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "";

	await handle("PreToolUse", { session_id: "s4", tool_name: "Skill", tool_input: { skill: "atelier", args: U } }, opts);
	await handle("PreToolUse", { session_id: "s5", tool_name: "Skill", tool_input: { skill: "aw", args: U } }, opts);
	t("the Skill tool starting atelier marks the session", denied(await bash("s4", `gh pr merge ${U}`)));
	t("another skill does not, with no atelier session to attach aw's delegation to", (await bash("s5", `gh pr merge ${U}`)) === null);

	// gh pr create: denied before aw ever ran in this session (hand-building, adherence fix plan § 3),
	// allowed once aw's own Skill call was observed (create-pr's normal path, inside aw's delegation).
	await handle("UserPromptSubmit", { session_id: "s14", prompt: "/atelier add a dark-mode toggle" }, opts);
	const handBuilt = await bash("s14", `gh pr create --title x --body y`);
	t("gh pr create before aw ran in this session is denied, naming the delegation rule", denied(handBuilt) && /Build delegates to aw/.test(handBuilt.hookSpecificOutput.permissionDecisionReason), JSON.stringify(handBuilt));
	await handle("PreToolUse", { session_id: "s14", tool_name: "Skill", tool_input: { skill: "aw", args: "add a dark-mode toggle" } }, opts);
	t("once aw's own Skill call is observed, gh pr create (create-pr's step, inside that delegation) is allowed", (await bash("s14", `gh pr create --title x --body y`)) === null);
	t("a later gh pr merge in the same session is unaffected by the gh-pr-create check (still judged by bashDecision alone)", denied(await bash("s14", `gh pr merge ${U}`)));
	await handle("UserPromptSubmit", { session_id: "adopt", prompt: "/atelier --from-session --stop-before merge" }, opts);
	await handle("PreToolUse", { session_id: "adopt", tool_name: "Skill", tool_input: { skill: "atelier", args: "--from-session --stop-before merge" } }, opts);
	t("session adoption does not authorize hand-opening a PR", denied(await bash("adopt", "gh pr create --title x --body y")));
	await handle("PreToolUse", { session_id: "adopt", tool_name: "Skill", tool_input: { skill: "create-pr", args: "--no-post-review" } }, opts);
	t("a user-selected session route opens its PR through create-pr without aw", (await bash("adopt", "gh pr create --title x --body y")) === null);
	t("adopting a session does not authorize an ungated merge", denied(await bash("adopt", `gh pr merge ${U}`)));
	await handle("PreToolUse", { session_id: "agent-only", tool_name: "Skill", tool_input: { skill: "atelier", args: "--from-session" } }, opts);
	t("automatic adoption still denies a bare PR create before create-pr runs", denied(await bash("agent-only", "gh pr create --title x --body y")));
	await handle("PreToolUse", { session_id: "agent-only", tool_name: "Skill", tool_input: { skill: "create-pr" } }, opts);
	t("the skill can select session adoption without a literal user flag", (await bash("agent-only", "gh pr create --title x --body y")) === null);
	t("automatic adoption does not authorize an ungated merge", denied(await bash("agent-only", `gh pr merge ${U}`)));
	await handle("PreToolUse", { session_id: "agent-only", tool_name: "Skill", tool_input: { skill: "atelier", args: "Add SSO" } }, opts);
	await handle("PreToolUse", { session_id: "agent-only", tool_name: "Skill", tool_input: { skill: "create-pr" } }, opts);
	t("a new skill request also clears adoption without a slash-command prompt", denied(await bash("agent-only", "gh pr create --title x --body y")));
	await handle("UserPromptSubmit", { session_id: "auto", prompt: "/atelier" }, opts);
	await handle("PreToolUse", { session_id: "auto", tool_name: "Skill", tool_input: { skill: "atelier", args: "--from-session --stop-before merge" } }, opts);
	await handle("PreToolUse", { session_id: "auto", tool_name: "Skill", tool_input: { skill: "create-pr" } }, opts);
	t("bare atelier can adopt completed work through the skill-selected route", (await bash("auto", "gh pr create --title x --body y")) === null);
	await handle("UserPromptSubmit", { session_id: "auto", prompt: "/atelier Add SSO" }, opts);
	await handle("PreToolUse", { session_id: "auto", tool_name: "Skill", tool_input: { skill: "atelier", args: "Add SSO" } }, opts);
	await handle("PreToolUse", { session_id: "auto", tool_name: "Skill", tool_input: { skill: "create-pr" } }, opts);
	t("a new request cannot inherit the previous adoption route", denied(await bash("auto", "gh pr create --title x --body y")));

	// Once the gate has passed, a threads-lookup failure (not the gate, which is a local, recorded fact,
	// never a live lookup) still fails open: the gate check is deterministic and never the thing retried here.
	await bashResult("s1", `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: pass — every check is green\n");
	state = null;
	t("gate passed: a threads-lookup error still fails open", (await bash("s1", `gh pr merge ${U}`)) === null);
	state = { state: "clear", head: "abc1234def5678", count: 0, reason: "every review thread resolved at abc1234 (1)" };
	await handle("UserPromptSubmit", { session_id: "s6", prompt: `/atelier ${U}` }, opts);
	t("clear threads: a Ready proceed record is allowed", (await bash("s6", `node state.mjs --record --stage ready --decision proceed --head abc --pr ${U}`)) === null && readMarker(dir, "s6").proceeded === true);
	t("clear threads at Stop: no block", (await handle("Stop", { session_id: "s6", stop_hook_active: false }, opts)) === null);
	state = { state: "open", head: "abc1234def5678", count: 1, reason: "1 unresolved at abc1234: cursor[bot] card.tsx:45" };
	t("stop_hook_active: the one-shot threads check stays silent, and nothing is pending on the stage machine", (await handle("Stop", { session_id: "s6", stop_hook_active: true }, opts)) === null);
	const stop = await handle("Stop", { session_id: "s6", stop_hook_active: false }, opts);
	t("threads opened after a Ready proceed: Stop blocks", stop?.decision === "block" && /THREADS: open/.test(stop.reason), JSON.stringify(stop));
	t("Stop blocks once", (await handle("Stop", { session_id: "s6", stop_hook_active: false }, opts)) === null);
	await handle("UserPromptSubmit", { session_id: "s7", prompt: `/atelier ${U}` }, opts);
	t("a session that allowed no proceed: Stop does not block", (await handle("Stop", { session_id: "s7", stop_hook_active: false }, opts)) === null);
	t("/atelier setup is not a run", (await handle("UserPromptSubmit", { session_id: "s8", prompt: "/atelier setup" }, opts)) === null);
	const ctxNoPr = await handle("UserPromptSubmit", { session_id: "s9", prompt: "/atelier add a dark-mode toggle" }, opts);
	t("/atelier <request> injects the rule without a PR", /never record Ready proceed/.test(ctxNoPr?.hookSpecificOutput?.additionalContext ?? "") && !/THREADS:/.test(ctxNoPr.hookSpecificOutput.additionalContext));

	// Drift: a session that opens a PR by hand and never records a stage, then stops.
	await handle("UserPromptSubmit", { session_id: "s10", prompt: "/atelier add SSO for admins" }, opts);
	for (let i = 0; i < 3; i++) await bash("s10", `echo step ${i}`);
	t("before any PR exists, Stop never blocks on drift", (await handle("Stop", { session_id: "s10", stop_hook_active: false }, opts)) === null);
	await bashResult("s10", "gh pr create --title x --body y", `Creating pull request for feat-sso into main in acme/web\n${U}\n`);
	t("a gh pr create result sets the session's PR", readMarker(dir, "s10")?.pr === U);
	t("a PR now known, but too little work yet: Stop does not block", (await handle("Stop", { session_id: "s10", stop_hook_active: false }, opts)) === null);
	await bash("s10", "echo one more");
	const drifted = await handle("Stop", { session_id: "s10", stop_hook_active: false }, opts);
	t("opened a PR by hand, never recorded a stage, enough work done: Stop blocks and names the PR", drifted?.decision === "block" && drifted.reason.includes(U) && /never recorded Build, Ready, or Merge/.test(drifted.reason), JSON.stringify(drifted));
	t("drift blocks once", (await handle("Stop", { session_id: "s10", stop_hook_active: false }, opts)) === null);

	await handle("UserPromptSubmit", { session_id: "s11", prompt: `/atelier ${U}` }, opts);
	for (let i = 0; i < 6; i++) await bash("s11", `echo step ${i}`);
	await bash("s11", `node state.mjs --record --stage build --decision proceed --head abc --pr ${U}`);
	t("a recorded Build stage is not drift, even with nothing else recorded yet", (await handle("Stop", { session_id: "s11", stop_hook_active: false }, opts)) === null);

	// APPROVAL_WAIT: ask leaves the merge to a person: the gate has passed, and the merge is still denied
	// until an approved line for that PR follows (the user's /atelier <pr> --merge run).
	const WAIT = `node approval-wait.mjs --pr ${U} --head abc1234`;
	await handle("UserPromptSubmit", { session_id: "s-ask", prompt: `/atelier ${U}` }, opts);
	await bashResult("s-ask", `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: pass \u2014 every check is green\n");
	await bashResult("s-ask", WAIT, "APPROVAL_WAIT: ask \u2014 autonomy: ask (.agents/aw/merge.yml): waiting for your go\n");
	const askDenied = await bash("s-ask", `gh pr merge ${U} --squash`);
	t("after APPROVAL_WAIT: ask, a merge is denied for the ask, naming --merge as the go", denied(askDenied) && /APPROVAL_WAIT: ask/.test(askDenied.hookSpecificOutput.permissionDecisionReason) && /--merge/.test(askDenied.hookSpecificOutput.permissionDecisionReason), JSON.stringify(askDenied));
	await bashResult("s-ask", `${WAIT} --merge`, "APPROVAL_WAIT: approved \u2014 the review decision is APPROVED\n");
	t("an approved line for that PR lifts the ask: the merge is judged on threads again", /THREADS: open/.test((await bash("s-ask", `gh pr merge ${U} --squash`)).hookSpecificOutput.permissionDecisionReason));

	// state.mjs --next printing `escalated` ends the run with nothing recorded: that stop is the rule, not drift.
	const NEXT = "node state.mjs --next --head abc1234 --body-file state.md";
	await handle("UserPromptSubmit", { session_id: "s-escalated", prompt: `/atelier ${U}` }, opts);
	for (let i = 0; i < 6; i++) await bash("s-escalated", `echo step ${i}`);
	await bash("s-escalated", NEXT);
	await bashResult("s-escalated", NEXT, "escalated\n");
	t("a --next result of escalated reaches the marker through PostToolUse", readMarker(dir, "s-escalated")?.escalatedAt === readMarker(dir, "s-escalated")?.toolCalls);
	t("stopping right after --next printed escalated is not drift", (await handle("Stop", { session_id: "s-escalated", stop_hook_active: false }, opts)) === null);
	for (let i = 0; i < 4; i++) await bash("s-escalated", `echo after ${i}`);
	const ranOn = await handle("Stop", { session_id: "s-escalated", stop_hook_active: false }, opts);
	t("… but commands run after it with nothing recorded are drift again", ranOn?.decision === "block" && /printed escalated/.test(ranOn.reason), JSON.stringify(ranOn));

	// The stage runner at Stop: the PR's sticky comment, read through state.mjs's own next(), names the stage that
	// is still open. A stop is honest only once that stage carries a hold, failure, refusal, or ask on the live head;
	// otherwise the stop is blocked up to three times per stage and head, and the fourth records an abandoned hold.
	const HEAD = "5cd96c3a0694b9ca2fe1e6a2472b7f0eb0429674";
	const built = { build: { decision: "skipped", sha: HEAD } };
	const comment = (next, stages, head = HEAD) => ({ head, next, state: { v: 1, pr: U, stages } });
	const stopOf = (s, active = false) => handle("Stop", { session_id: s, stop_hook_active: active }, opts);
	const record = (s, stage, decision, head) => bash(s, `node "$A/atelier.mjs" state --record --stage ${stage} --decision ${decision} --head ${head} --pr ${U}`);
	await handle("UserPromptSubmit", { session_id: "p1", prompt: `/Atelier ${U}` }, opts);
	t("a differently cased /Atelier starts the session", readMarker(dir, "p1")?.pr === U);
	await record("p1", "build", "skipped", HEAD.slice(0, 7));
	t("an atelier.mjs state --record call is read as a recorded stage", readMarker(dir, "p1")?.recordedStages?.includes("build") === true);
	liveState = null;
	t("comment unreadable: Stop fails open", (await stopOf("p1")) === null);
	liveState = comment("ready", built);
	await bash("p1", "echo next");
	const blocked = await stopOf("p1");
	t("Ready not run on the live head: Stop blocks and names the PR, Ready, and the proof", blocked?.decision === "block" && blocked.reason.includes(U) && /Ready/.test(blocked.reason) && /aw-verify run/.test(blocked.reason), JSON.stringify(blocked));
	t("the block repeats while Claude continues from it (stop_hook_active), up to the bound", (await stopOf("p1", true))?.decision === "block" && (await stopOf("p1", true))?.decision === "block");
	const fourth = await stopOf("p1", true);
	t("the fourth stop on one head passes, saying the stage, the head, and the recorded abandoned hold", !fourth?.decision && /ready abandoned/.test(fourth?.systemMessage ?? "") && fourth.systemMessage.includes(HEAD.slice(0, 7)) && /abandoned hold was recorded on the PR/.test(fourth.systemMessage), JSON.stringify(fourth));
	t("… and writes an abandoned Ready hold for that head on the PR", abandons.length === 1 && abandons[0].pr === U && abandons[0].stage === "ready" && abandons[0].head === HEAD && /^abandoned: /.test(abandons[0].reason), JSON.stringify(abandons));
	t("a stop after the abandon writes nothing more", (await stopOf("p1")) === null && abandons.length === 1);
	liveState = comment("ready", built, "f".repeat(40));
	await bash("p1", "git push");
	t("a new head is judged again", (await stopOf("p1"))?.decision === "block");
	liveState = comment("ready", { ...built, ready: { decision: "hold", sha: HEAD.slice(0, 7) } });
	await handle("UserPromptSubmit", { session_id: "p2", prompt: `/atelier ${U}` }, opts);
	t("a Ready hold on the live head, read from the comment, is an honest stop", (await stopOf("p2")) === null);
	liveState = comment("ready", { ...built, ready: { decision: "hold", sha: "0123456" } });
	await handle("UserPromptSubmit", { session_id: "p3", prompt: `/atelier ${U}` }, opts);
	t("a hold recorded for an older head does not excuse the live one", (await stopOf("p3"))?.decision === "block");
	liveState = comment("ready", built);
	await handle("UserPromptSubmit", { session_id: "p4", prompt: `/atelier ${U}` }, opts);
	await record("p4", "ready", "hold", HEAD.slice(0, 7));
	t("a hold the session ran but state.mjs refused (absent from the comment) does not excuse the stop", (await stopOf("p4"))?.decision === "block");
	const merged = { ...built, ready: { decision: "proceed", sha: HEAD }, merge: { decision: "proceed", sha: HEAD } };
	liveState = comment("stop", merged);
	await handle("UserPromptSubmit", { session_id: "p5", prompt: `/atelier ${U}` }, opts);
	const deliver = await stopOf("p5");
	t("merged with no Deliver record: Stop blocks and names Deliver", deliver?.decision === "block" && /Deliver/.test(deliver.reason), JSON.stringify(deliver));
	await handle("UserPromptSubmit", { session_id: "p5b", prompt: `/atelier ${U} --no-deliver` }, opts);
	t("merged under --no-deliver: Stop is allowed", (await stopOf("p5b")) === null);
	liveState = comment("stop", { ...merged, deliver: { decision: "proceed", sha: "m" } });
	await bash("p5", `node "$A/atelier.mjs" state --record --stage deliver --decision proceed --head m --pr ${U}`);
	t("a Deliver record ends the run", (await stopOf("p5")) === null);
	liveState = comment("ready", built);
	await handle("UserPromptSubmit", { session_id: "p6", prompt: "/atelier add a toggle" }, opts);
	t("a run with no PR yet has no stage to judge", (await stopOf("p6")) === null);
	await handle("UserPromptSubmit", { session_id: "p6r", prompt: `/atelier review ${U}` }, opts);
	t("an /atelier review session is never judged at Stop", (await stopOf("p6r")) === null);

	// A run the host never reported as /atelier: Amp cannot see the skill tool, and the agent re-enters atelier itself.
	await bash("p7", `node "$A/atelier.mjs" config --adapters`);
	t("setup commands do not start a run", !readMarker(dir, "p7"));
	await bash("p7", `node "$A/atelier.mjs" gate --pr ${U} --contract-only`);
	await bash("p7", `node "$A/atelier.mjs" prove --run --pr ${U} --head ${HEAD}`);
	t("read-only calls (/atelier review makes them) start no session", !readMarker(dir, "p7"));
	await bash("p7", `node "$A/atelier.mjs" state --init --pr ${U}`);
	t("a state-writing driver call starts the session without a /atelier prompt", readMarker(dir, "p7")?.pr === U);
	t("… and its Stop is judged on the stage machine like any other", (await stopOf("p7"))?.decision === "block");
	let lookups = 0;
	const counting = { ...opts, stage: async () => (lookups++, liveState) };
	await handle("UserPromptSubmit", { session_id: "p8", prompt: `/atelier ${U}` }, counting);
	await handle("Stop", { session_id: "p8", stop_hook_active: false }, counting);
	t("a stop with no command run since the last one does not read the comment again, and still blocks", (await handle("Stop", { session_id: "p8", stop_hook_active: true }, counting))?.decision === "block" && lookups === 1);
	await handle("PreToolUse", { session_id: "p8", tool_name: "Bash", tool_input: { command: "echo more" } }, counting);
	await handle("Stop", { session_id: "p8", stop_hook_active: false }, counting);
	t("a command run since the last stop makes the next stop read it again", lookups === 2);

	writeFileSync(join(dir, "old.json"), "{}");
	rmSync(dir, { recursive: true, force: true });
	console.log(`atelier-guard self-test: ${pass} passed, ${fail} failed`);
	return fail === 0 ? 0 : 1;
}

async function main() {
	if (process.argv.includes("--self-test")) process.exit(await selfTest());
	try {
		const i = process.argv.indexOf("--event");
		const event = i > 0 ? process.argv[i + 1] : null;
		let raw = "";
		for await (const chunk of process.stdin) raw += chunk;
		const out = await handle(event, JSON.parse(raw || "{}"));
		if (out) process.stdout.write(JSON.stringify(out));
	} catch {}
	process.exit(0);
}

main();
