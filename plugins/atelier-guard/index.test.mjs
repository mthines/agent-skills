#!/usr/bin/env node
// index.test.mjs — exercises the Amp plugin (index.ts) against a fake PluginAPI, the way
// bin/guard.mjs --self-test exercises the Claude Code hooks against fake hook input. Both drive
// the same ./bin/core.mjs decisions through their own host's event shapes.
//
//   node --experimental-strip-types index.test.mjs
//
// Env: ATELIER_GUARD_THREADS_FIXTURE=open|clear   stubs ./bin/core.mjs's thread lookup (see core.mjs)

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sealOfRegion } from "./bin/core.mjs";

process.env.ATELIER_GUARD_DIR = mkdtempSync(join(tmpdir(), "atelier-guard-amp-"));
process.env.ATELIER_GUARD_THREADS_FIXTURE = "open";
// The PR's sticky comment is unreadable unless a test sets it, so no test reaches gh; that fails open.
process.env.ATELIER_GUARD_STAGE_FIXTURE = "error";
// Unresolved by default: this process's own git checkout would otherwise leak into a bare-number test,
// making it depend on wherever the test happens to run from. Toggled briefly where noted below.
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

// A minimal fake PluginAPI: amp.on registers a handler per event name (one handler per event in
// this plugin, so overwriting is fine); amp.helpers mirrors the real shellCommandFromToolCall,
// which recognizes both Claude's Bash tool and Amp's shell_command tool.
function fakeAmp() {
	const handlers = {};
	const logs = [];
	return {
		system: { cacheDirectory: process.env.ATELIER_GUARD_DIR },
		helpers: {
			shellCommandFromToolCall(event) {
				if (event.tool !== "shell_command" && event.tool !== "Bash") return null;
				const command = event.input?.command;
				return typeof command === "string" ? { command } : null;
			},
		},
		on(event, handler) {
			handlers[event] = handler;
			return { unsubscribe() {} };
		},
		_handlers: handlers,
		_logs: logs,
	};
}

const ctx = (amp) => ({ logger: { log: (...a) => amp._logs.push(a.join(" ")) } });
const U = "https://github.com/acme/web/pull/41";
const U2 = "https://github.com/acme/web/pull/42";

async function run() {
	const amp = fakeAmp();
	const mod = await import("./index.ts");
	mod.default(amp);
	t("the plugin registers agent.start, tool.call, tool.result, and agent.end", ["agent.start", "tool.call", "tool.result", "agent.end"].every((e) => typeof amp._handlers[e] === "function"));
	t("description is a short static string", typeof mod.description === "string" && mod.description.length > 0 && mod.description.length <= 300);

	const start = (thread, message) => amp._handlers["agent.start"]({ thread: { id: thread }, message, id: "m1" }, ctx(amp));
	const call = (thread, tool, input) => amp._handlers["tool.call"]({ thread: { id: thread }, toolUseID: "t1", tool, input }, ctx(amp));
	const result = (thread, tool, input, output) => amp._handlers["tool.result"]({ thread: { id: thread }, toolUseID: "t1", tool, input, status: "done", output });
	const end = (thread, message, status = "done") => amp._handlers["agent.end"]({ thread: { id: thread }, message, id: "m1", status, messages: [] }, ctx(amp));

	// A phone approval is a human-only dialog for one command and one contract, never a session waiver.
	await start("T-reseal", "/atelier fix the skeleton");
	const file = join(process.env.ATELIER_GUARD_DIR, "intent with spaces.md");
	const region = (seal, row) => `<!-- intent:v1 -->\nDone when: desktop layout fits\nSealed: ${seal}\nDoor: two-way — revert\n${row}\n<!-- /intent -->\n`;
	const wasRow = "- AC-1 [ui:/chat] Opens at 768px — proof: ui";
	const oldSeal = sealOfRegion(region("000000000000", wasRow));
	const body = region(oldSeal, "- AC-2 [ui:/chat] Fits at 768/1280/1652px — proof: ui");
	writeFileSync(file, body);
	const wasFile = join(process.env.ATELIER_GUARD_DIR, "intent.was.md");
	writeFileSync(wasFile, region(oldSeal, wasRow));
	const command = `node /skills/intent.mjs --seal --reseal --after-build --body-file '${file}' --was '${wasFile}' --behavior 'The chat page must also fit wide screens' --reason 'It only fit narrow screens, so wide-screen users saw it cut off'`;
	let dialog;
	let approve = false;
	let mutate = false;
	const resealCtx = { ...ctx(amp), ui: { async confirm(options) {
		dialog = options;
		if (mutate) writeFileSync(file, body.replace("768/1280/1652", "1280"));
		return approve;
	} } };
	const reseal = (cmd = command) => amp._handlers["tool.call"]({ thread: { id: "T-reseal" }, toolUseID: "reseal", tool: "shell_command", input: { command: cmd } }, resealCtx);
	t("reseal: declining the confirmation rejects execution", (await reseal())?.action === "reject-and-continue");
	t("reseal: dialog requires a human and shows the exact file, contract, and command", dialog?.requireHuman === true && dialog.message.includes(file) && dialog.message.includes(body.trim().split("\n")[4]));
	t("reseal: the dialog opens with the behavior change and why, then the exact edits", dialog.message.startsWith("What changes: The chat page must also fit wide screens\n\nWhy it is needed: It only fit narrow screens, so wide-screen users saw it cut off\n\nExact contract edits (1 added, 0 changed, 1 removed; 0 criteria unchanged):") && /- Removed AC-1\n {4}- AC-1 \[ui:\/chat\] Opens at 768px/.test(dialog.message) && /\+ Added AC-2/.test(dialog.message), dialog.message);
	t("reseal: the title is the behavior change, not criterion ids", dialog.title === "Approve: The chat page must also fit wide screens" && !/AC-/.test(dialog.title), dialog.title);
	t("reseal: the dialog names the script that will run", dialog.message.includes("Runs: node /skills/intent.mjs"), dialog.message);
	t("reseal: a reseal with no --behavior, --reason, or --was, or one naming an AC id, is refused without a dialog", await (async () => {
		dialog = undefined;
		const variants = [command.replace(" --behavior 'The chat page must also fit wide screens'", ""), command.replace(" --reason 'It only fit narrow screens, so wide-screen users saw it cut off'", ""), command.replace(` --was '${wasFile}'`, ""), command.replace("The chat page must", "AC-2 must")];
		const results = await Promise.all(variants.map((v) => reseal(v)));
		return results.every((r) => r.action === "reject-and-continue") && !dialog;
	})());
	t("reseal: a --was file that is not the contract being replaced is refused without a dialog", await (async () => {
		dialog = undefined;
		const forged = join(process.env.ATELIER_GUARD_DIR, "forged.md");
		writeFileSync(forged, body);
		const r = await reseal(command.replace(`'${wasFile}'`, `'${forged}'`));
		return r.action === "reject-and-continue" && !dialog;
	})());
	approve = true;
	t("reseal: confirming allows that invocation even when review threads are open", (await reseal())?.action === "allow");
	const intentScript = fileURLToPath(new URL("../../skills/workflow/intent/scripts/intent.mjs", import.meta.url));
	const sealed = execFileSync(process.execPath, [intentScript, "--seal", "--reseal", "--after-build", "--body-file", file], { encoding: "utf8" });
	const resealed = readFileSync(file, "utf8");
	t("reseal: the real script replaces the seal and preserves the approved criterion", /^SEALED: /.test(sealed) && !resealed.includes(`Sealed: ${oldSeal}`) && resealed.includes("- AC-2 [ui:/chat] Fits at 768/1280/1652px — proof: ui"));
	approve = false;
	t("reseal: approving once never authorizes the next invocation", (await reseal())?.action === "reject-and-continue");
	approve = true;
	mutate = true;
	t("reseal: changing the contract while the dialog is open invalidates approval", (await reseal())?.action === "reject-and-continue");
	mutate = false;
	for (const cmd of [command + "; echo surprise", command + "\necho surprise", command.replace(`'${file}'`, "relative.md"), command.replace(`'${file}'`, '"$FILE"'), command.replace(`'${file}'`, "'/missing/intent.md'")]) {
		dialog = undefined;
		t("reseal: compound commands and unresolved paths stay blocked without a dialog", (await reseal(cmd))?.action === "reject-and-continue" && !dialog, cmd);
	}
	const unavailableCtx = { ...ctx(amp), ui: { async confirm() { throw new Error("UI unavailable"); } } };
	t("reseal: unavailable confirmation fails closed", (await amp._handlers["tool.call"]({ thread: { id: "T-reseal" }, tool: "shell_command", input: { command } }, unavailableCtx))?.action === "reject-and-continue");
	t("reseal: approval never unlocks merging or bypassing hooks", (await call("T-reseal", "shell_command", { command: `gh pr merge ${U}` }))?.action === "reject-and-continue" && (await call("T-reseal", "shell_command", { command: "git commit --no-verify" }))?.action === "reject-and-continue");

	// agent.start: not an /atelier message → no reaction.
	t("a plain message does not start a session", JSON.stringify(await start("T-1", "fix the bug")) === "{}");

	// Working on atelier's own scripts is not an /atelier run: no marker, so no merge denial and no drift block.
	await call("T-dev", "shell_command", { command: "node skills/workflow/atelier/scripts/ready-reviews.mjs --pr 7 --head abc" });
	await call("T-dev", "shell_command", { command: `gh pr create --title "fix atelier"` });
	await result("T-dev", "shell_command", { command: `gh pr create --title "fix atelier"` }, `${U}\n`);
	for (let i = 0; i < 5; i++) await call("T-dev", "shell_command", { command: `echo step ${i}` });
	t("running an atelier script outside /atelier never guards the thread: merge allowed", (await call("T-dev", "shell_command", { command: `gh pr merge ${U} --squash` }))?.action === "allow");
	t("… and a stop with a PR open and no stage recorded is not drift", (await end("T-dev", "opened the PR")) === undefined);

	// agent.start: /atelier <pr> injects THREADS/CI and the rule, same as UserPromptSubmit.
	const started = await start("T-2", `/atelier ${U}`);
	const injected = started?.message?.content ?? "";
	t("agent.start on /atelier <pr> injects THREADS, CI, and the rule, hidden from the user", /THREADS: open/.test(injected) && /never record Ready proceed with open threads/.test(injected) && started.message.display === false, injected);

	// tool.call: a non-shell tool is always allowed (covers Amp's skill/code_exec/etc., which never
	// reach this handler anyway since Amp's host does not fire tool.call for them).
	t("tool.call on a non-shell tool allows", (await call("T-2", "skill", { name: "atelier" }))?.action === "allow");

	// tool.call: with no passing merge-gate.mjs call yet in this session, a merge is denied even before
	// threads are considered — the dash0hq/dash0#31309 failure ran gh pr merge with no gate call at all.
	const gateless = await call("T-2", "shell_command", { command: `gh pr merge ${U} --squash` });
	t("tool.call denies gh pr merge with no passing gate call, naming merge-gate.mjs", gateless?.action === "reject-and-continue" && /merge-gate\.mjs/.test(gateless.message) && /MERGE_GATE: pass/.test(gateless.message), JSON.stringify(gateless));
	t("tool.call denies a Ready proceed record for open threads (not gated — only a merge is)", (await call("T-2", "shell_command", { command: `node state.mjs --record --stage ready --decision proceed --head a1 --pr ${U}` }))?.action === "reject-and-continue");
	t("tool.call allows an unrelated gh command", (await call("T-2", "shell_command", { command: `gh pr view ${U}` }))?.action === "allow");

	// tool.result: an --early gate call's own MERGE_GATE: pass never unlocks the merge — it judges the
	// contract and report shape only, right after Build, before CI or review threads are read.
	await result("T-2", "shell_command", { command: `node merge-gate.mjs --pr ${U} --early` }, "MERGE_GATE: pass — contract and report shape ok\n");
	const stillGated = await call("T-2", "shell_command", { command: `gh pr merge ${U}` });
	t("tool.result: an --early pass does not unlock merging", stillGated?.action === "reject-and-continue" && /merge-gate\.mjs/.test(stillGated.message), JSON.stringify(stillGated));

	// tool.result: a real gate call's own MERGE_GATE: pass unlocks the merge — then open threads deny it.
	await result("T-2", "shell_command", { command: `node merge-gate.mjs --pr ${U}` }, "MERGE_GATE: pass — every check is green\n");
	const denied = await call("T-2", "shell_command", { command: `gh pr merge ${U} --squash` });
	t("tool.call: gated, open threads now deny the merge, naming them and the fix", denied?.action === "reject-and-continue" && /THREADS: open/.test(denied.message), JSON.stringify(denied));

	// tool.result: a later refusal re-locks the merge, even though an earlier call passed.
	await result("T-2", "shell_command", { command: `node merge-gate.mjs --pr ${U}` }, "MERGE_GATE: refuse — no proof the criteria hold\n");
	const relocked = await call("T-2", "shell_command", { command: `gh pr merge ${U}` });
	t("tool.call: a later gate refusal re-locks the merge", relocked?.action === "reject-and-continue" && /merge-gate\.mjs/.test(relocked.message), JSON.stringify(relocked));

	// A pass for one PR must never cover a merge of another — the pr-reviewer finding against this exact
	// guard: a session that checked U and then moved on to U2 (a later /atelier <U2>) is still denied.
	await result("T-2", "shell_command", { command: `node merge-gate.mjs --pr ${U}` }, "MERGE_GATE: pass — every check is green\n");
	await start("T-2", `/atelier ${U2}`);
	const otherPr = await call("T-2", "shell_command", { command: `gh pr merge ${U2}` });
	t("tool.call: a session that moves to a second PR is still denied: the first PR's pass does not carry over", otherPr?.action === "reject-and-continue" && otherPr.message.includes(U2), JSON.stringify(otherPr));

	// Same leak, with bare PR numbers (SKILL.md's own <pr-url|#n> form) — the pr-reviewer finding that
	// followed the first fix: prFrom never read a bare number, so a session switched via /atelier
	// <bare-number> kept a stale marker.pr and a bare-number merge slipped through. Threads are the open
	// fixture throughout this file, so even a passing gate still denies on threads next — the point here
	// is which reason denies: the gate's, naming the PR, once no gate call was ever made for it.
	await start("T-3b", "/atelier 41");
	await result("T-3b", "shell_command", { command: "node merge-gate.mjs --pr 41" }, "MERGE_GATE: pass — every check is green\n");
	const gatedBare = await call("T-3b", "shell_command", { command: "gh pr merge 41 --squash" });
	t("tool.call: bare numbers — gh pr merge 41 denies on threads, not the gate, once the gate passed for 41 by bare number", gatedBare?.action === "reject-and-continue" && /THREADS: open/.test(gatedBare.message), JSON.stringify(gatedBare));
	await start("T-3b", "/atelier 42");
	const bareLeak = await call("T-3b", "shell_command", { command: "gh pr merge 42 --squash" });
	t("tool.call: bare numbers — moving to PR 42 and merging it bare (zero gate calls for 42) denies on the gate", bareLeak?.action === "reject-and-continue" && /merge-gate\.mjs/.test(bareLeak.message), JSON.stringify(bareLeak));

	// A third round: once the cwd's real repo is resolvable, a bare-number merge must still be held to the
	// repo the gate pass was actually recorded for, not just the number — otherwise a gate pass for one
	// repo's PR #41 covers a bare "gh pr merge 41" in an entirely different repo in the same session.
	// Threads switch to clear here so the gate reason, not the threads reason, is what's under test.
	process.env.ATELIER_GUARD_THREADS_FIXTURE = "clear";
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "acme/web";
	await start("T-3c", `/atelier ${U}`);
	await result("T-3c", "shell_command", { command: `node merge-gate.mjs --pr ${U}` }, "MERGE_GATE: pass — every check is green\n");
	t("tool.call: cwd repo resolvable — a bare-number merge for the matching repo still passes", (await call("T-3c", "shell_command", { command: "gh pr merge 41 --squash" }))?.action === "allow");
	const crossRepoLeak = await call("T-3c", "shell_command", { command: "gh pr merge https://github.com/other-org/other-repo/pull/41 --squash" });
	t("tool.call: cwd repo resolvable — a full-URL merge for a DIFFERENT repo sharing the same number is denied", crossRepoLeak?.action === "reject-and-continue" && /merge-gate\.mjs/.test(crossRepoLeak.message), JSON.stringify(crossRepoLeak));
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "";
	process.env.ATELIER_GUARD_THREADS_FIXTURE = "open";

	// A thread that never started /atelier is untouched by tool.call.
	t("tool.call on a thread with no atelier session allows and tracks nothing", (await call("T-9", "shell_command", { command: `gh pr merge ${U}` }))?.action === "allow");
	t("agent.end on that same untouched thread does not block", (await end("T-9", "done")) === undefined);

	// Drift: a plain message (no /atelier) opens a PR by hand via a shell command, the plugin
	// records nothing, and the thread's turn ends — agent.end should flag it, the same gap the
	// mthines/mainline PR #94 thread hit.
	await start("T-3", "/atelier add SSO for admins");
	for (let i = 0; i < 3; i++) await call("T-3", "shell_command", { command: `echo step ${i}` });
	t("before a PR exists, agent.end never flags drift", (await end("T-3", "working on it")) === undefined);
	await result("T-3", "shell_command", { command: "gh pr create --title x --body y" }, `Creating pull request for feat-sso into main in acme/web\n${U}\n`);
	await call("T-3", "shell_command", { command: "echo one more" });
	const drifted = await end("T-3", "I opened the PR; stopping here");
	t("agent.end flags a session that opened a PR and recorded no stage: continue, naming the PR", drifted?.action === "continue" && drifted.userMessage.includes(U) && /never recorded Build, Ready, or Merge/.test(drifted.userMessage), JSON.stringify(drifted));
	t("agent.end flags drift only once", (await end("T-3", "still here")) === undefined);

	// A session that did record a stage is never flagged as drift.
	await start("T-4", `/atelier ${U}`);
	for (let i = 0; i < 4; i++) await call("T-4", "shell_command", { command: `echo step ${i}` });
	await call("T-4", "shell_command", { command: `node state.mjs --record --stage build --decision proceed --head abc --pr ${U}` });
	t("a recorded Build stage is never drift", (await end("T-4", "built it")) === undefined);

	// tool.result: APPROVAL_WAIT: ask leaves the merge to a person; the gate has passed and the merge is
	// still denied until an approved line for that PR follows (the user's /atelier <pr> --merge run).
	const WAIT = `node approval-wait.mjs --pr ${U} --head abc1234`;
	await start("T-ask", `/atelier ${U}`);
	await result("T-ask", "shell_command", { command: `node merge-gate.mjs --pr ${U}` }, "MERGE_GATE: pass \u2014 every check is green\n");
	await result("T-ask", "shell_command", { command: WAIT }, "APPROVAL_WAIT: ask \u2014 autonomy: ask (.agents/aw/merge.yml): waiting for your go\n");
	const askDenied = await call("T-ask", "shell_command", { command: `gh pr merge ${U} --squash` });
	t("tool.call: after APPROVAL_WAIT: ask, a merge is denied for the ask, naming --merge as the go", askDenied?.action === "reject-and-continue" && /APPROVAL_WAIT: ask/.test(askDenied.message) && /--merge/.test(askDenied.message), JSON.stringify(askDenied));
	await result("T-ask", "shell_command", { command: `${WAIT} --merge` }, "APPROVAL_WAIT: approved \u2014 the review decision is APPROVED\n");
	const askLifted = await call("T-ask", "shell_command", { command: `gh pr merge ${U} --squash` });
	t("tool.call: an approved line for that PR lifts the ask: the merge is judged on threads again", askLifted?.action === "reject-and-continue" && /THREADS: open/.test(askLifted.message), JSON.stringify(askLifted));

	// tool.result: state.mjs --next printing `escalated` ends the run with nothing recorded, and that
	// stop is the rule, not drift; commands run after it with no record are drift again.
	const NEXT = "node state.mjs --next --head abc1234 --body-file state.md";
	await start("T-escalated", `/atelier ${U}`);
	for (let i = 0; i < 6; i++) await call("T-escalated", "shell_command", { command: `echo step ${i}` });
	await call("T-escalated", "shell_command", { command: NEXT });
	await result("T-escalated", "shell_command", { command: NEXT }, "escalated\n");
	t("agent.end right after --next printed escalated is not drift", (await end("T-escalated", "escalated; stopping")) === undefined);
	for (let i = 0; i < 4; i++) await call("T-escalated", "shell_command", { command: `echo after ${i}` });
	const ranOn = await end("T-escalated", "did more");
	t("… but commands run after it with nothing recorded are drift again", ranOn?.action === "continue" && /printed escalated/.test(ranOn.userMessage), JSON.stringify(ranOn));

	// The stage runner at agent.end (the same core.mjs decision as Claude's Stop). Amp never reports the skill tool,
	// so a session adopted from finished work is seen only through the scripts it runs; the stop is judged on the
	// PR's sticky comment, which ATELIER_GUARD_STAGE_FIXTURE stands in for here.
	const HEAD = "5cd96c3a0694b9ca2fe1e6a2472b7f0eb0429674";
	const REC = (stage, decision, head) => `node "$A/atelier.mjs" state --record --stage ${stage} --decision ${decision} --head ${head} --pr ${U}`;
	const live = (next, stages) => { process.env.ATELIER_GUARD_STAGE_FIXTURE = JSON.stringify({ head: HEAD, next, state: { v: 1, pr: U, stages } }); };
	const built = { build: { decision: "skipped", sha: HEAD } };
	const abandonLog = join(process.env.ATELIER_GUARD_DIR, "abandoned.jsonl");
	process.env.ATELIER_GUARD_ABANDON_LOG = abandonLog;
	const abandoned = () => { try { return readFileSync(abandonLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
	await start("T-proof", `/Atelier ${U}`);
	await call("T-proof", "shell_command", { command: REC("build", "skipped", "5cd96c3") });
	live("escalated", { ...built, ready: { decision: "hold", sha: HEAD, kind: "needs-review", repeat: 2 } });
	t("agent.end: an escalated hold leaves no stage to run, no block", (await end("T-proof", "done")) === undefined);
	live("ready", built);
	await call("T-proof", "shell_command", { command: "echo next" });
	const unfinished = await end("T-proof", "AC-9 hasn't run");
	t("agent.end: Ready not run on the live head: continue, naming the PR, Ready, and the proof", unfinished?.action === "continue" && unfinished.userMessage.includes(U) && /Ready/.test(unfinished.userMessage) && /aw-verify run/.test(unfinished.userMessage), JSON.stringify(unfinished));
	t("agent.end: it blocks up to three times on one head", (await end("T-proof", "still here"))?.action === "continue" && (await end("T-proof", "still here"))?.action === "continue");
	t("agent.end: the fourth end passes and records an abandoned Ready hold for the live head", (await end("T-proof", "giving up")) === undefined && abandoned().length === 1 && abandoned()[0].stage === "ready" && abandoned()[0].head === HEAD && abandoned()[0].pr === U, JSON.stringify(abandoned()));
	t("agent.end: nothing more is recorded after the abandon", (await end("T-proof", "bye")) === undefined && abandoned().length === 1);
	await start("T-hold", `/atelier ${U}`);
	live("ready", { ...built, ready: { decision: "hold", sha: HEAD.slice(0, 7) } });
	t("agent.end: a Ready hold on the live head, read from the comment, is an honest stop", (await end("T-hold", "needs you")) === undefined);
	await start("T-refused", `/atelier ${U}`);
	await call("T-refused", "shell_command", { command: REC("ready", "hold", "5cd96c3") });
	live("ready", built);
	t("agent.end: a hold the comment does not show (refused by state.mjs) does not excuse the stop", (await end("T-refused", "held"))?.action === "continue");
	const merged = { ...built, ready: { decision: "proceed", sha: HEAD }, merge: { decision: "proceed", sha: HEAD } };
	live("stop", merged);
	await start("T-deliver", `/atelier ${U}`);
	t("agent.end: merged without a Deliver record continues to Deliver", /Deliver/.test((await end("T-deliver", "merged"))?.userMessage ?? ""));
	await start("T-nodeliver", `/atelier ${U} --no-deliver`);
	t("agent.end: merged under --no-deliver ends", (await end("T-nodeliver", "merged")) === undefined);
	await start("T-review", `/atelier review ${U}`);
	live("ready", built);
	t("agent.end: an /atelier review session is never judged", (await end("T-review", "reviewed")) === undefined);
	await call("T-script", "shell_command", { command: `node "$A/atelier.mjs" config --adapters` });
	t("tool.call: a setup command starts no session", (await end("T-script", "done")) === undefined);
	await call("T-script", "shell_command", { command: `node "$A/atelier.mjs" gate --pr ${U} --contract-only` });
	t("tool.call: a read-only gate call (as /atelier review makes) starts no session", (await end("T-script", "done")) === undefined);
	await call("T-script", "shell_command", { command: `node "$A/atelier.mjs" state --init --pr ${U}` });
	t("tool.call: a state-writing driver call starts the session although no /atelier message was seen", (await end("T-script", "done"))?.action === "continue");
	process.env.ATELIER_GUARD_STAGE_FIXTURE = "error";
	await start("T-error", `/atelier ${U}`);
	t("agent.end: an unreadable comment fails open", (await end("T-error", "done")) === undefined);
	process.env.ATELIER_GUARD_STAGE_FIXTURE = "error";
	delete process.env.ATELIER_GUARD_ABANDON_LOG;

	rmSync(process.env.ATELIER_GUARD_DIR, { recursive: true, force: true });
	console.log(`atelier-guard amp plugin self-test: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

run();
