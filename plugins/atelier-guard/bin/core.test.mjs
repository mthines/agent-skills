#!/usr/bin/env node
// core.test.mjs — self-test for the logic shared by guard.mjs (Claude Code) and index.ts (Amp).
//
//   node core.test.mjs

import { chmodSync, existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rmSync } from "node:fs";

// Unresolved by default: every existing test below assumes a bare PR number's repo cannot be learned
// (the pre-cwd-resolution behavior), so this fixture is set once, here, before any test runs; only the
// resolveCwdRepo/qualifyBareNumber tests toggle it briefly to a real value and restore it afterward.
process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "";

import {
	DRIFT_MIN_TOOL_CALLS,
	bashDecision,
	buildContextLines,
	classify,
	contractChanges,
	driftDecision,
	noteNextResult,
	extractOutputText,
	gateVerdict,
	isAtelierPrompt,
	isAtelierScriptCall,
	isAtelierSkill,
	isAwSkill,
	isGhPrCreate,
	isRealGateCall,
	markerPath,
	noteBashCall,
	noteBashResult,
	noteApprovalResult,
	noteGateResult,
	noteSkillCall,
	prCreateDecision,
	prFrom,
	prFromPrompt,
	prTarget,
	readMarker,
	resealSummary,
	resolveCwdRepo,
	sealOfRegion,
	stageOf,
	startSession,
	stopThreadsDecision,
	writeMarker,
	pendingStage,
	runFlags,
	STAGE_STOP_BOUND,
	stageStop,
	stageStopDecision,
	recordOf,
	lookupStage,
	recordAbandoned,
} from "./core.mjs";
import { parseIntent, sealOf } from "../../../skills/workflow/intent/scripts/intent.mjs";

let pass = 0;
let fail = 0;
const t = (name, ok, detail = "") => {
	if (ok) pass++;
	else {
		fail++;
		console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
	}
};

const U = "https://github.com/acme/web/pull/41";
const U2 = "https://github.com/acme/web/pull/42";
const OPEN = { state: "open", head: "a1", reason: "1 unresolved at a1: cursor card.tsx:45" };
const CLEAR = { state: "clear", head: "a1", reason: "every review thread resolved at a1 (1)" };

// classify / prFrom / stageOf / isGhPrCreate
t("classify: gh pr merge", classify(`gh pr merge ${U} --squash`) === "merge");
t("classify: the REST merge route", classify("gh api -X PUT repos/acme/web/pulls/41/merge") === "merge");
t("classify: a Ready proceed record", classify(`node state.mjs --record --stage ready --decision proceed --head abc --pr ${U}`) === "ready-proceed");
t("classify: a Merge proceed record is not blocked (written after the merge)", classify(`node state.mjs --record --stage merge --decision proceed --head abc --pr ${U}`) === null);
t("classify: a Ready hold record is not blocked", classify(`node state.mjs --record --stage ready --decision hold --head abc`) === null);
t("classify: gh pr view is not a merge", classify(`gh pr view ${U}`) === null);
t("✗ classify: a commit with hooks bypassed", classify("git -c core.hooksPath=/dev/null commit -m x") === "hook-bypass" && classify("git push --no-verify") === "hook-bypass");
t("✓ classify: a plain commit is allowed", classify("git commit -m x") === null);
t("✗ classify: an agent-run reseal", classify("node intent.mjs --seal --reseal --after-build --body-file i.md") === "reseal");
t("✓ classify: an appending --seal is allowed", classify("node intent.mjs --seal --body-file i.md") === null);
t("a hook bypass is denied with the fix-env route", /fix-env/.test(bashDecision({ command: "git commit --no-verify -m x", threads: null })?.reason ?? ""));
t("a reseal requires human confirmation, never chat approval alone", /person must approve/.test(bashDecision({ command: "node intent.mjs --seal --reseal --body-file i.md", threads: null })?.reason ?? ""));
t("a reseal's denial tells the agent to pass --was, --behavior and --reason", /--was .*--behavior .*--reason/.test(bashDecision({ command: "node intent.mjs --seal --reseal --body-file i.md", threads: null })?.reason ?? ""));
// The reseal summary: what a person reads before approving.
const regionOf = (rows) => `<!-- intent:v1 -->\nDone when: x works\nSealed: 000000000000\nDoor: two-way — revert\n${rows.join("\n")}\n<!-- /intent -->\n`;
const longRow = (tail) => `- AC-2 [ui:/a]{src/**} ${"The card keeps its layout across every width and state we ship, ".repeat(5)}${tail} — proof: test \`pnpm t\``;
const wasRegion = regionOf(["- AC-1 [lib:a] One — proof: human", longRow("old ending")]);
const nowRegion = regionOf(["- AC-1 [lib:a] One — proof: human", longRow("new ending"), "- AC-3 [lib:b] Three — proof: human"]);
const changes = contractChanges(wasRegion, nowRegion);
t("contractChanges: a reworded row is changed, a new row added, an untouched row counted", changes.changed.length === 1 && changes.changed[0].key === "AC-2" && changes.added.length === 1 && changes.added[0].key === "AC-3" && changes.removed.length === 0 && changes.unchanged === 1, JSON.stringify(changes));
t("contractChanges: a long changed row shows only the differing end, with an ellipsis", /^…/.test(changes.changed[0].was) && /old ending/.test(changes.changed[0].was) && /new ending/.test(changes.changed[0].now) && changes.changed[0].was.length < 120);
t("contractChanges: the Sealed and Bound lines are never content", contractChanges(wasRegion.replace("000000000000", "aaaaaaaaaaaa"), wasRegion).changed.length === 0);
const summary = resealSummary({ behavior: "Cards open inline", reason: "It was asked for late", wasText: wasRegion, nowText: nowRegion, file: "/n.md", was: "/w.md", script: "/s/intent.mjs" });
t("resealSummary: behavior, then why, then the edits, then the script that runs", summary.message.indexOf("What changes: Cards open inline") === 0 && summary.message.indexOf("Why it is needed:") < summary.message.indexOf("Exact contract edits (1 added, 1 changed, 0 removed; 1 criteria unchanged):") && /Runs: node \/s\/intent\.mjs/.test(summary.message), summary.message);
const real = parseIntent(wasRegion);
t("sealOfRegion matches intent.mjs's sealOf for the same region", sealOfRegion(wasRegion) === sealOf({ done: real.done, criteria: real.criteria }) && sealOfRegion(wasRegion) !== sealOfRegion(nowRegion));
t("sealOfRegion ignores the seal, the Door and the checkbox, as the seal does", sealOfRegion(wasRegion.replace("Door: two-way — revert", "Door: two-way — other").replace("- AC-1", "- [x] AC-1")) === sealOfRegion(wasRegion));
t("prFrom: REST path → pull URL", prFrom("gh api -X PUT repos/acme/web/pulls/41/merge") === U);
t("stageOf: a Build record names build", stageOf(`node state.mjs --record --stage build --decision proceed --head a1`) === "build");
t("stageOf: a quoted stage still parses", stageOf(`node state.mjs --record --stage "ready" --decision proceed`) === "ready");
t("stageOf: a non-record command is not a stage", stageOf(`gh pr create --title x`) === null);
t("isGhPrCreate: matches, gh pr view does not", isGhPrCreate(`gh pr create --title x`) && !isGhPrCreate(`gh pr view ${U}`));
// The REST bypass a pr-reviewer finding caught: gh api defaults to POST once any -f/-F field is
// given, so `gh api repos/o/r/pulls -f title=x -f head=branch` creates a PR with no `gh pr create`
// and no explicit -X/--method at all — the same shape the merge guard already learned to catch
// for the merge route.
t("isGhPrCreate: gh api POST to the pulls collection (implied by -f, no -X) is a create", isGhPrCreate(`gh api repos/acme/web/pulls -f title=x -f head=branch -f base=main`));
t("isGhPrCreate: gh api with an explicit -X POST to pulls is a create", isGhPrCreate(`gh api -X POST repos/acme/web/pulls -f title=x`));
t("isGhPrCreate: gh api GET on pulls (listing, no body fields) is never a create", !isGhPrCreate(`gh api repos/acme/web/pulls`));
t("isGhPrCreate: gh api on a specific PR's own path (merge, or just viewing it) is never a create", !isGhPrCreate(`gh api -X PUT repos/acme/web/pulls/41/merge`) && !isGhPrCreate(`gh api repos/acme/web/pulls/41`));
t("isGhPrCreate: an explicit -X GET on pulls with -f fields present is still never a create", !isGhPrCreate(`gh api -X GET repos/acme/web/pulls -f per_page=100`));
t("isAtelierPrompt: /atelier <pr> yes, /atelier setup no, other text no", isAtelierPrompt(`/atelier ${U}`) && !isAtelierPrompt("/atelier setup") && !isAtelierPrompt("fix the bug"));
t("isAtelierPrompt: /atelier mid-sentence starts a session", isAtelierPrompt("Implement this change in 1 pr using /atelier") && !isAtelierPrompt("see docs/atelier/README.md"));
t("isAtelierSkill: atelier and ns:atelier yes, aw no", isAtelierSkill("atelier") && isAtelierSkill("agent-skills:atelier") && !isAtelierSkill("aw"));
t("isAwSkill: aw and ns:aw yes, atelier and autonomous-workflow no", isAwSkill("aw") && isAwSkill("agent-skills:aw") && !isAwSkill("atelier") && !isAwSkill("autonomous-workflow"));

// noteSkillCall / prCreateDecision — the gh-pr-create guard (adherence fix plan § 3, cause 1/3:
// hand-building instead of delegating Build to aw). Claude-only: the Amp plugin has no Skill-call
// visibility to ever call noteSkillCall, so a marker there never gets awDelegated: true from this path;
// prCreateDecision degrades to always-deny in that case, which is why only guard.mjs calls it (README § Gap).
t("noteSkillCall: aw sets awDelegated; an unrelated skill does not", noteSkillCall({ awDelegated: false }, "aw").awDelegated === true && noteSkillCall({ awDelegated: false }, "create-pr").awDelegated === false);
t("noteSkillCall: already delegated stays delegated (idempotent, never un-sets)", noteSkillCall({ awDelegated: true }, "something-else").awDelegated === true);
t("prCreateDecision: denies before aw has run, naming the delegation rule", /Build delegates to aw/.test(prCreateDecision({ awDelegated: false })?.reason ?? ""));
t("prCreateDecision: allows once aw has run in this session", prCreateDecision({ awDelegated: true }) === null);
t("prCreateDecision: a marker-less call (never started) still denies rather than assuming delegation", prCreateDecision(null) !== null);

// extractOutputText
t("extractOutputText: a bare string passes through", extractOutputText("hello") === "hello");
t("extractOutputText: stdout/output/text shapes", extractOutputText({ stdout: "a" }) === "a" && extractOutputText({ output: "b" }) === "b" && extractOutputText({ text: "c" }) === "c");
t("extractOutputText: an unknown shape stringifies rather than throwing", /exitCode/.test(extractOutputText({ exitCode: 0 })));
t("extractOutputText: null/undefined is empty, never throws", extractOutputText(null) === "" && extractOutputText(undefined) === "");

// buildContextLines
{
	const withPr = buildContextLines({ pr: U, th: OPEN, ci: { state: "green", reason: "1 check ran" } });
	t("buildContextLines: with a PR, THREADS/CI lead and the rule is always present", /THREADS: open/.test(withPr.join("\n")) && /CI: green/.test(withPr.join("\n")) && /Atelier rule: Ready runs prepare/.test(withPr.join("\n")));
	t("buildContextLines: always carries the merge-gate rule too", /nothing merges .* until .* merge-gate\.mjs .* MERGE_GATE: pass/.test(withPr.join("\n")) && /Ship it.* never skips or overrides/.test(withPr.join("\n")), withPr.join("\n"));
	const noPr = buildContextLines({ pr: null });
	t("buildContextLines: without a PR, no THREADS/CI, but both rules still present", noPr.length === 2 && !/THREADS/.test(noPr.join("\n")));
}

// prTarget / prFromPrompt — a bare PR number is as real a reference as a URL, but only where a known
// command or prompt shape marks it as the PR argument, never inside free text (the pr-reviewer finding
// that followed the first merge-gate fix: prFrom alone never recognized `gh pr merge 42` or `--pr 42`,
// the exact forms this codebase's own commands document and use).
t("prTarget: a full URL wins over any bare number in the same text", prTarget(`gh pr merge ${U} --squash`) === U);
t("prTarget: --pr <n> is a real reference", prTarget("node merge-gate.mjs --pr 42") === "42");
t("prTarget: gh pr merge/view's own bare number is a real reference", prTarget("gh pr merge 42 --squash") === "42" && prTarget("gh pr view 42") === "42");
t("prTarget: a standalone #<n> is a real reference", prTarget("merge #42 please") === "42");
t("prTarget: a command with no PR reference at all is null", prTarget("gh pr list") === null);
t("prFromPrompt: a full URL in an /atelier prompt", prFromPrompt(`/atelier ${U}`) === U);
t("prFromPrompt: a bare number is read only as the whole /atelier argument", prFromPrompt("/atelier 42") === "42" && prFromPrompt("/atelier #42") === "42");
t("prFromPrompt: Skill args of just a bare number (no /atelier prefix) still count", prFromPrompt("42") === "42");
t("prFromPrompt: a number anywhere inside a free-text request is never read as a PR", prFromPrompt("/atelier fix issue 42 in the login flow") === null);
t("prFromPrompt: a free-text request with no PR reference is null", prFromPrompt("/atelier add a dark-mode toggle") === null);

// isRealGateCall / gateVerdict / noteGateResult
t("isRealGateCall: a plain --pr call is real; --early and --contract-only are not", isRealGateCall(`node merge-gate.mjs --pr ${U}`) && !isRealGateCall(`node merge-gate.mjs --pr ${U} --early`) && !isRealGateCall(`node merge-gate.mjs --pr ${U} --contract-only`));
t("isRealGateCall: an unrelated command is never a gate call", !isRealGateCall(`gh pr merge ${U}`));
t("gateVerdict: reads pass and refuse, and is null on neither", gateVerdict("...\nMERGE_GATE: pass — x\n") === true && gateVerdict("...\nMERGE_GATE: refuse — x\n") === false && gateVerdict("merge-gate: boom\n") === null && gateVerdict("") === null);
t("noteGateResult: a real call's pass sets gatePassedFor to the PR it named", noteGateResult({}, `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: pass — x\n").gatePassedFor === U);
t("noteGateResult: a real call's refuse clears a prior pass, whatever PR it was for", noteGateResult({ gatePassedFor: U }, `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: refuse — x\n").gatePassedFor === null);
t("noteGateResult: a --pr <n> bare number is a real PR reference now too (prTarget), not just a full URL", noteGateResult({}, `node merge-gate.mjs --pr 400`, "MERGE_GATE: pass — x\n").gatePassedFor === "400");
t("noteGateResult: a pass with no PR the command named at all grants nothing — there is no safe PR to credit it to", noteGateResult({}, `node merge-gate.mjs --self-test`, "MERGE_GATE: pass — x\n").gatePassedFor === undefined);
t("noteGateResult: an --early call never sets gatePassedFor, even on MERGE_GATE: pass", noteGateResult({}, `node merge-gate.mjs --pr ${U} --early`, "MERGE_GATE: pass — x\n").gatePassedFor === undefined);
t("noteGateResult: unreadable output leaves gatePassedFor as it was (never defaults to a pass)", noteGateResult({ gatePassedFor: U }, `node merge-gate.mjs --pr ${U}`, "merge-gate: crashed\n").gatePassedFor === U);

// bashDecision
const gated = { gatePassedFor: U };
t("bashDecision: with no passing gate call, a merge is denied even with clear threads", /merge-gate\.mjs/.test(bashDecision({ command: `gh pr merge ${U}`, threads: CLEAR, marker: {} })?.reason ?? ""));
t("bashDecision: \"ship it\" style text in the command changes nothing — the gate check is purely mechanical", /merge-gate\.mjs/.test(bashDecision({ command: `gh pr merge ${U} # ship it`, threads: CLEAR, marker: { gatePassedFor: null } })?.reason ?? ""));
t("bashDecision: once gated, open threads deny a merge, naming them and the way back", /THREADS: open/.test(bashDecision({ command: `gh pr merge ${U}`, threads: OPEN, marker: gated })?.reason ?? "") && /resolve-all/.test(bashDecision({ command: `gh pr merge ${U}`, threads: OPEN, marker: gated })?.reason ?? ""));
t("bashDecision: gated and clear threads allow a merge", bashDecision({ command: `gh pr merge ${U}`, threads: CLEAR, marker: gated }) === null);
t("bashDecision: a non-classified command is always allowed, even with open threads and no gate", bashDecision({ command: `gh pr view ${U}`, threads: OPEN }) === null);
t("bashDecision: gated, a threads-lookup failure (no threads) allows (fails open)", bashDecision({ command: `gh pr merge ${U}`, threads: null, marker: gated }) === null);
t("bashDecision: Ready-proceed is never gated by the merge check, only by threads", bashDecision({ command: `node state.mjs --record --stage ready --decision proceed --head abc --pr ${U}`, threads: CLEAR, marker: {} }) === null);
// A pass for PR A must never cover a merge of PR B — the pr-reviewer finding on this exact guard:
// a session that checked PR A and then moved on to PR B (a later /atelier <PR-B>) must still be denied.
t("bashDecision: a gate pass for a different PR never covers this merge, even naming it in the command", /merge-gate\.mjs/.test(bashDecision({ command: `gh pr merge ${U2}`, threads: CLEAR, marker: { pr: U2, gatePassedFor: U } })?.reason ?? U2) && new RegExp(U2.replace(/\//g, "\\/")).test(bashDecision({ command: `gh pr merge ${U2}`, threads: CLEAR, marker: { pr: U2, gatePassedFor: U } })?.reason ?? ""));
t("bashDecision: a bare 'gh pr merge' with no PR in the command falls back to the session's current PR, not the gate's", /merge-gate\.mjs/.test(bashDecision({ command: `gh pr merge`, threads: CLEAR, marker: { pr: U2, gatePassedFor: U } })?.reason ?? ""));
t("bashDecision: the matching PR, named explicitly in the merge command, passes even if marker.pr lags behind", bashDecision({ command: `gh pr merge ${U}`, threads: CLEAR, marker: { pr: U2, gatePassedFor: U } }) === null);
// A gate pass recorded via a full URL and a merge command naming the bare number of the very same PR
// must still match (and vice versa) — the identity is the PR, not which form named it.
t("bashDecision: a full-URL gate pass covers a bare-number merge of the same PR", bashDecision({ command: `gh pr merge 41`, threads: CLEAR, marker: { gatePassedFor: U } }) === null);
t("bashDecision: a bare-number gate pass covers a full-URL merge of the same PR", bashDecision({ command: `gh pr merge ${U}`, threads: CLEAR, marker: { gatePassedFor: "41" } }) === null);
// The exact reproduction pr-reviewer gave: the real bug survived the first merge-gate fix because prFrom
// never read a bare PR number, so switching sessions via /atelier <bare-number> left marker.pr stale and
// a later bare-number merge command resolved to nothing comparable. Reproduce it end to end with
// prFromPrompt (session start) and prTarget (the merge command), the exact functions the hosts now use.
{
	let marker = { pr: null, gatePassedFor: null };
	marker = { ...marker, pr: prFromPrompt(`/atelier ${U}`) ?? marker.pr }; // session starts on PR 41 (URL)
	marker = noteGateResult(marker, `node merge-gate.mjs --pr ${U}`, "MERGE_GATE: pass — every check is green\n"); // gate passes for 41
	t("reproduction: gh pr merge 41 (bare) is allowed once the gate passed for 41", bashDecision({ command: "gh pr merge 41 --squash", threads: CLEAR, marker }) === null);
	marker = { ...marker, pr: prFromPrompt("/atelier 42") ?? marker.pr }; // session moves to PR 42 (bare number)
	t("reproduction: the session's current PR now tracks 42, not the stale URL for 41", marker.pr === "42");
	t("reproduction: gh pr merge 42 (bare, zero gate calls for 42) is denied — the exact leak pr-reviewer found", /merge-gate\.mjs/.test(bashDecision({ command: "gh pr merge 42 --squash", threads: CLEAR, marker })?.reason ?? ""));
}
// Cross-repo collision (the pr-reviewer finding on the second fix): comparing bare PR numbers alone let a
// gate pass for repo-a's PR #41 unlock merging repo-b's PR #41 in the same session, since both reduced to
// the same number. Two full URLs for the same number in different repos must never match.
const UOther = "https://github.com/other-org/other-repo/pull/41";
t("bashDecision: a gate pass for one repo's PR never covers another repo's PR with the same number", /merge-gate\.mjs/.test(bashDecision({ command: `gh pr merge ${UOther}`, threads: CLEAR, marker: { gatePassedFor: U } })?.reason ?? ""));
t("bashDecision: same repo, same number, still passes (the baseline this guards)", bashDecision({ command: `gh pr merge ${U}`, threads: CLEAR, marker: { gatePassedFor: U } }) === null);
// A bare number on either side carries no repo at all — WITHOUT a resolvable cwd repo (the fixture unset
// above), it is read as the session's own repo, the same assumption every bare gh pr merge <n> already
// makes against cwd's origin; this is not a regression of the bare-number support, only a guard against
// two *full URLs* disagreeing on repo.
t("bashDecision: a bare-number merge still matches a full-URL pass for the matching number (no resolvable cwd repo)", bashDecision({ command: "gh pr merge 41", threads: CLEAR, marker: { gatePassedFor: U } }) === null);

// resolveCwdRepo / qualifyBareNumber — the third-round finding: a bare number paired with a *different*
// repo's full URL slipped past samePr's repo check entirely, because the bare side's repo was always null.
// Once the cwd's real repo is resolvable, a bare number is promoted to a full identity before comparing,
// so it is held to the same repo match as two full URLs — not just a number match.
t("resolveCwdRepo: the fixture is read verbatim, empty string as null", resolveCwdRepo() === null);
t("resolveCwdRepo: a real git lookup parses an SSH or HTTPS remote into owner/repo", (() => {
	const save = process.env.ATELIER_GUARD_CWD_REPO_FIXTURE;
	delete process.env.ATELIER_GUARD_CWD_REPO_FIXTURE;
	const ssh = resolveCwdRepo(() => "git@github.com:acme/web.git\n") === "acme/web";
	const https = resolveCwdRepo(() => "https://github.com/acme/web.git\n") === "acme/web";
	const bad = resolveCwdRepo(() => {
		throw new Error("not a repo");
	}) === null;
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = save;
	return ssh && https && bad;
})());
{
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "acme/web";
	t("bashDecision: with the cwd repo resolvable, a bare-number merge for a DIFFERENT repo's pass is denied — the gap pr-reviewer's third pass found", /merge-gate\.mjs/.test(bashDecision({ command: "gh pr merge 41", threads: CLEAR, marker: { gatePassedFor: UOther } })?.reason ?? ""));
	t("bashDecision: with the cwd repo resolvable, a full URL for a DIFFERENT repo is still denied even when the gate pass was recorded bare", /merge-gate\.mjs/.test(bashDecision({ command: `gh pr merge ${UOther}`, threads: CLEAR, marker: { gatePassedFor: "41" } })?.reason ?? ""));
	t("bashDecision: with the cwd repo resolvable, a bare-number merge for the MATCHING repo's pass still passes", bashDecision({ command: "gh pr merge 41", threads: CLEAR, marker: { gatePassedFor: U } }) === null);
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "";
}
{
	// noteGateResult now bakes the resolved repo into gatePassedFor at record time too, not only at
	// comparison time, so a stored bare-number pass is itself repo-qualified once cwd resolves.
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "acme/web";
	const recorded = noteGateResult({}, "node merge-gate.mjs --pr 41", "MERGE_GATE: pass — x\n");
	t("noteGateResult: with the cwd repo resolvable, a bare-number pass is stored repo-qualified", recorded.gatePassedFor === "https://github.com/acme/web/pull/41");
	process.env.ATELIER_GUARD_CWD_REPO_FIXTURE = "";
}

// noteBashCall / noteBashResult
{
	let m = { toolCalls: 0, recordedStages: [] };
	m = noteBashCall(m, `gh pr create --title x`);
	t("noteBashCall: counts every call, even a non-record one", m.toolCalls === 1 && m.recordedStages.length === 0);
	m = noteBashCall(m, `node state.mjs --record --stage build --decision proceed --head a1`);
	t("noteBashCall: a record call adds its stage once", m.toolCalls === 2 && m.recordedStages.join() === "build");
	m = noteBashCall(m, `node state.mjs --record --stage build --decision proceed --head a1`);
	t("noteBashCall: the same stage is not added twice", m.recordedStages.join() === "build");

	let created = { pr: null };
	created = noteBashResult(created, `gh pr create --title x`, `Creating pull request...\n${U}\n`);
	t("noteBashResult: a gh pr create result sets the PR from its output", created.pr === U);
	const unchanged = noteBashResult({ pr: U }, `gh pr create --title x`, "https://github.com/other/repo/pull/9");
	t("noteBashResult: an already-known PR is never overwritten", unchanged.pr === U);
	const notCreate = noteBashResult({ pr: null }, `gh pr view ${U}`, U);
	t("noteBashResult: a non-create command never sets the PR", notCreate.pr === null);
}

// stopThreadsDecision
t("stopThreadsDecision: no proceed, no block", stopThreadsDecision({ proceeded: false }, OPEN) === null);
t("stopThreadsDecision: proceeded + open threads blocks, naming them", /THREADS: open/.test(stopThreadsDecision({ proceeded: true, pr: U }, OPEN)?.reason ?? ""));
t("stopThreadsDecision: proceeded + clear threads, no block", stopThreadsDecision({ proceeded: true }, CLEAR) === null);
t("stopThreadsDecision: already blocked once, no second block", stopThreadsDecision({ proceeded: true, stopBlocked: true }, OPEN) === null);

// driftDecision
t("driftDecision: no PR known, nothing to flag", driftDecision({ pr: null, toolCalls: 99, recordedStages: [] }) === null);
t("driftDecision: a PR with a stage already recorded is not drift", driftDecision({ pr: U, toolCalls: 99, recordedStages: ["build"] }) === null);
t("driftDecision: too little work yet, no premature nudge", driftDecision({ pr: U, toolCalls: DRIFT_MIN_TOOL_CALLS - 1, recordedStages: [] }) === null);
{
	const d = driftDecision({ pr: U, toolCalls: DRIFT_MIN_TOOL_CALLS, recordedStages: [] });
	t("driftDecision: a PR, real work, and zero recorded stages flags it, naming the PR and the fix", d && d.reason.includes(U) && /resume with \/atelier/i.test(d.reason), JSON.stringify(d));
}
{
	const NEXT = 'node "$A/state.mjs" --next --head abc1234 --body-file state.md';
	const base = { pr: U, toolCalls: 99, recordedStages: [] };
	const esc = noteNextResult(base, NEXT, "escalated\n");
	t("noteNextResult: --next printing escalated marks the session, and its stop is not drift", esc.escalatedAt === 99 && driftDecision(esc) === null && driftDecision({ ...esc, toolCalls: 99 + DRIFT_MIN_TOOL_CALLS - 1 }) === null);
	const ranOn = driftDecision({ ...esc, toolCalls: 99 + DRIFT_MIN_TOOL_CALLS });
	t("✗ real work after escalated with no record is drift again, and the block says a stage must not have run", ranOn && /printed escalated/.test(ranOn.reason) && ranOn.reason.includes(U), JSON.stringify(ranOn));
	t("noteNextResult: --next naming a stage clears the mark, so a silent stop after it is drift again", noteNextResult(esc, NEXT, "ready\n").escalatedAt === null && driftDecision(noteNextResult(esc, NEXT, "ready\n")) !== null);
	t("noteNextResult: the word in another command's output, or inside a longer line, marks nothing", noteNextResult(base, "cat state.md", "escalated\n").escalatedAt === undefined && noteNextResult(base, NEXT, "ready (not escalated)\n").escalatedAt === null);
}
{
	const WAIT = `node "$T" wait review -- node approval-wait.mjs --pr ${U} --head abc1234`;
	const ASK = `{"state":"ask"}\nAPPROVAL_WAIT: ask \u2014 the review decision is APPROVED; autonomy: ask (.agents/aw/merge.yml): waiting for your go\n`;
	const OK = `{"state":"approved"}\nAPPROVAL_WAIT: approved \u2014 the review decision is APPROVED\n`;
	const gatedU = { pr: U, gatePassedFor: U };
	const asked = noteApprovalResult(gatedU, WAIT, ASK);
	const merge = (marker, pr = U) => bashDecision({ command: `gh pr merge ${pr} --squash`, threads: CLEAR, marker });
	t("noteApprovalResult: an ask result marks the PR the call named", asked.askPendingFor === U && asked.gatePassedFor === U);
	t("bashDecision: after ask, a merge is denied even with a passed gate and clear threads, naming --merge as the go", /APPROVAL_WAIT: ask/.test(merge(asked)?.reason ?? "") && /--merge/.test(merge(asked).reason) && merge(asked).reason.includes(U));
	t("\u2026 and a merge that names no PR is denied too, while a gated merge of another PR is not", bashDecision({ command: "gh pr merge --squash", threads: CLEAR, marker: asked }) !== null && merge({ ...asked, gatePassedFor: U2 }, U2) === null);
	t("noteApprovalResult: approved for that PR clears the mark, and the merge is allowed", noteApprovalResult(asked, `${WAIT} --merge`, OK).askPendingFor === null && merge(noteApprovalResult(asked, `${WAIT} --merge`, OK)) === null);
	t("noteApprovalResult: approved for another PR, or a manual, pending, or unreadable result, clears nothing", [noteApprovalResult(asked, `node approval-wait.mjs --pr ${U2}`, OK), noteApprovalResult(asked, WAIT, "APPROVAL_WAIT: manual \u2014 x\n"), noteApprovalResult(asked, WAIT, "APPROVAL_WAIT: pending \u2014 x\n"), noteApprovalResult(asked, WAIT, "")].every((m) => m.askPendingFor === U));
	t("noteApprovalResult: the last APPROVAL_WAIT line decides, and the line in another command's output marks nothing", noteApprovalResult(gatedU, WAIT, `APPROVAL_WAIT: pending \u2014 x\n${ASK}`).askPendingFor === U && noteApprovalResult(gatedU, "cat run.log", ASK).askPendingFor === undefined && noteApprovalResult(gatedU, "node approval-wait.mjs --self-test", ASK).askPendingFor === undefined);
	t("noteApprovalResult: a --pr the guard cannot read names the session's own PR, and a bare number is the same PR", noteApprovalResult(gatedU, 'node approval-wait.mjs --pr "$PR"', ASK).askPendingFor === U && noteApprovalResult({ ...asked, askPendingFor: "41" }, "node approval-wait.mjs --pr 41 --merge", OK).askPendingFor === null);
}
t("driftDecision: already blocked once, no second block", driftDecision({ pr: U, toolCalls: 99, recordedStages: [], driftBlocked: true }) === null);

// Marker file round-trip + pruning (shared by both hosts' marker storage)
{
	const dir = join(tmpdir(), `atelier-guard-core-${process.pid}-${Date.now()}`);
	let s = startSession(dir, "s1", U);
	t("startSession: a fresh session carries the given PR and starts clean", s.pr === U && s.proceeded === false && s.recordedStages.length === 0 && s.toolCalls === 0);
	t("startSession writes a marker readMarker can read back", readMarker(dir, "s1").pr === U);
	s = { ...s, proceeded: true };
	writeMarker(dir, "s1", s);
	const resumed = startSession(dir, "s1", null);
	t("startSession on a resumed id carries forward what was already recorded", resumed.pr === U && resumed.proceeded === true && resumed.stopBlocked === false);
	writeMarker(dir, "s1", { ...resumed, stageBlocks: { [`ready@abc1234`]: 2 } });
	t("startSession without resetStops (the agent's own atelier re-entry) keeps the stop-block count", startSession(dir, "s1", null).stageBlocks[`ready@abc1234`] === 2);
	t("startSession with resetStops (a human prompt) clears the stop-block count", Object.keys(startSession(dir, "s1", null, { resetStops: true }).stageBlocks).length === 0);
	t("readMarker on an unknown id is null, never throws", readMarker(dir, "nope") === null);
	const sessionWork = startSession(dir, "adopt", null, { fromSession: true });
	t("session adoption still denies hand-opening a PR before create-pr delegates", prCreateDecision(sessionWork) !== null);
	const throughCreatePr = noteSkillCall(sessionWork, "agent-skills:create-pr");
	t("explicit session adoption allows create-pr without aw", prCreateDecision(throughCreatePr) === null);
	t("create-pr alone never waives a normal run's builder requirement", prCreateDecision(noteSkillCall(startSession(dir, "normal", null), "create-pr")) !== null);
	t("a later normal invocation clears session adoption permission", prCreateDecision(noteSkillCall(startSession(dir, "adopt", null), "create-pr")) !== null);
	t("session adoption still denies a merge without a passing gate", bashDecision({ command: `gh pr merge ${U}`, marker: throughCreatePr, threads: { state: "clear" } }) !== null);

	// recordOf reads both documented spellings of a state record, with its decision and head.
	t("recordOf reads the driver spelling used by the skill docs", JSON.stringify(recordOf('node "$A/atelier.mjs" state --record --stage ready --decision hold --head abc1234 --pr u')) === JSON.stringify({ stage: "ready", decision: "hold", head: "abc1234" }));
	t("recordOf reads the direct script spelling", recordOf("node state.mjs --record --stage=merge --decision=proceed --head=abc")?.stage === "merge");
	t("recordOf reads no head from a shell variable", recordOf('node "$A/atelier.mjs" state --record --stage ready --decision hold --head "$HEAD"')?.head === null);
	t("recordOf ignores state calls that do not record", recordOf('node "$A/atelier.mjs" state --init --pr u') === null);
	t("/Atelier in any case is a run, /atelier setup is not", isAtelierPrompt("/Atelier") && isAtelierPrompt("/ATELIER u") && !isAtelierPrompt("/Atelier setup"));
	t("state-writing driver commands engage a session, read-only and setup commands do not", isAtelierScriptCall('node "$A/atelier.mjs" state --init --pr u') && isAtelierScriptCall('node "$A/atelier.mjs" state --record --stage build') && isAtelierScriptCall('node "$A/atelier.mjs" handback --write') && !isAtelierScriptCall('node "$A/atelier.mjs" gate --pr u --contract-only') && !isAtelierScriptCall('node "$A/atelier.mjs" prove --run --pr u') && !isAtelierScriptCall('node "$A/atelier.mjs" state --fetch --pr u') && !isAtelierScriptCall("node preflight.mjs --task x") && !isAtelierScriptCall('node "$A/atelier.mjs" init --check') && !isAtelierScriptCall("node other.mjs state"));
	// The stop decision reads the PR's sticky comment, never the command text: `live` is lookupStage's result,
	// the live head, the parsed state, and state.mjs's own next() on that head.
	const H = "5cd96c3a0694b9ca2fe1e6a2472b7f0eb0429674";
	const OLD = "0123456789abcdef0123456789abcdef01234567";
	const st = (stages) => ({ v: 1, pr: U, stages });
	const live = (next, stages) => ({ head: H, next, state: st(stages) });
	const built = { build: { decision: "proceed", sha: H } };
	const merged = { ...built, ready: { decision: "proceed", sha: H }, merge: { decision: "proceed", sha: H } };
	const run = { pr: U, recordedStages: ["build"], toolCalls: 7 };
	t("stage: Ready not run on the live head is pending", pendingStage(run, live("ready", built)) === "ready");
	t("stage: a Ready hold, failure, or Merge ask on the live head is an honest stop", pendingStage(run, live("ready", { ...built, ready: { decision: "hold", sha: H.slice(0, 7) } })) === null && pendingStage(run, live("ready", { ...built, ready: { decision: "failed", sha: H } })) === null && pendingStage(run, live("merge", { ...built, ready: { decision: "proceed", sha: H }, merge: { decision: "ask", sha: H } })) === null);
	t("stage: the guard's own abandoned hold on the live head does not excuse a later stop", pendingStage(run, live("ready", { ...built, ready: { decision: "hold", kind: "abandoned", sha: H } })) === "ready" && pendingStage(run, live("stop", { ...merged, deliver: { decision: "hold", kind: "abandoned", sha: "m" } })) === "deliver");
	t("stage: a hold recorded on an older head does not excuse the live one", pendingStage(run, live("ready", { ...built, ready: { decision: "hold", sha: OLD } })) === "ready");
	t("stage: a hold whose sha is a prefix of under 7 chars does not excuse the live head", pendingStage(run, live("ready", { ...built, ready: { decision: "hold", sha: H.slice(0, 1) } })) === "ready");
	t("stage: a hold the session ran but the comment lacks (a refused record) does not excuse", pendingStage({ ...run, recordedStages: ["build", "ready"], lastRecord: { stage: "ready", decision: "hold", head: H } }, live("ready", built)) === "ready");
	t("stage: escalated, and a PR with no atelier comment, are never pending", pendingStage(run, live("escalated", built)) === null && pendingStage(run, { head: H, next: "build", state: null }) === null && pendingStage(run, null) === null);
	t("stage: merged without a Deliver record is pending Deliver", pendingStage(run, live("stop", merged)) === "deliver");
	t("stage: a Deliver record, or a run with --no-deliver, ends it", pendingStage(run, live("stop", { ...merged, deliver: { decision: "hold", sha: "m" } })) === null && pendingStage({ ...run, noDeliver: true }, live("stop", merged)) === null);
	t("stage: a merge atelier only observed (no Merge proceed) asks for no Deliver", pendingStage(run, { head: H, next: "stop", state: { ...st(built), observedMerge: true } }) === null);
	const pend = { head: H, stage: "ready" };
	const first = stageStopDecision(run, pend);
	t("stage: a pending stage blocks and names the PR, the stage, and the proof to run", first?.action === "block" && first.reason.includes(U) && /Ready/.test(first.reason) && /prove --run/.test(first.reason) && /aw-verify run/.test(first.reason), JSON.stringify(first));
	t(`stage: blocks ${STAGE_STOP_BOUND} times per stage and head, then abandons with an abandoned: reason`, STAGE_STOP_BOUND === 3 && stageStopDecision({ ...run, stageBlocks: { [`ready@${H}`]: 2 } }, pend)?.action === "block" && /^abandoned: /.test(stageStopDecision({ ...run, stageBlocks: { [`ready@${H}`]: 3 } }, pend)?.reason ?? "") && stageStopDecision({ ...run, stageBlocks: { [`ready@${OLD}`]: 3 } }, pend)?.action === "block");
	{
		// Two abandons in one session for one stage and head must share a reason, so state.mjs escalates the second.
		const { record, next } = await import("../../../skills/workflow/atelier/scripts/state.mjs");
		const abandonAt = (n) => stageStopDecision({ ...run, stageBlocks: { [`ready@${H}`]: n } }, pend).reason;
		const hold = (s, reason) => record(s, { stage: "ready", decision: "hold", head: H, reason });
		const twice = hold(hold({ ...st({ build: { decision: "proceed", sha: H, reason: "aw Full" } }), stage: "build", refusal: null }, abandonAt(3)), abandonAt(4));
		t("stage: a second abandon on one head in one session escalates", abandonAt(3) === abandonAt(4) && next(twice, H) === "escalated", `${abandonAt(3)} · ${abandonAt(4)} · ${next(twice, H)}`);
	}
	t("stage: nothing pending never blocks", stageStopDecision(run, { head: H, stage: null }) === null);
	t("runFlags reads review, --no-deliver, and --from-session", JSON.stringify(runFlags(`/atelier review ${U}`)) === JSON.stringify({ fromSession: false, review: true, noDeliver: false }) && runFlags(`/atelier ${U} --no-deliver`).noDeliver && runFlags("--from-session --stop-before merge").fromSession && !runFlags("/atelier add a review page").review);
	{
		// stageStop: the shared driver both hosts call. One lookup per command, bounded blocks, one abandon.
		let lookups = 0;
		const abandons = [];
		const opts = { lookup: async () => (lookups++, live("ready", built)), abandon: async (pr, d) => (abandons.push([pr, d.stage, d.head]), true) };
		let m = { pr: U, recordedStages: ["build"], toolCalls: 7 };
		const outcomes = [];
		for (let i = 0; i < 5; i++) {
			const r = await stageStop(m, opts);
			m = r.marker;
			outcomes.push(r.decision ? "block" : r.abandoned ? "abandon" : "allow");
		}
		t("stageStop: blocks three times, abandons the fourth, then allows", outcomes.join(" ") === "block block block abandon allow", outcomes.join(" "));
		t("stageStop: the comment is read once while no command runs, and the abandon is written once", lookups === 1 && abandons.length === 1 && abandons[0][0] === U && abandons[0][1] === "ready" && abandons[0][2] === H, `${lookups} ${JSON.stringify(abandons)}`);
		const again = await stageStop({ ...m, toolCalls: 8, stageBlocks: {} }, opts);
		{
			let mm = { pr: U, recordedStages: ["build"], toolCalls: 7 };
			for (let i = 0; i < STAGE_STOP_BOUND; i++) mm = (await stageStop(mm, { lookup: async () => live("ready", built), abandon: async () => true })).marker;
			const mergeStop = await stageStop({ ...mm, toolCalls: 8 }, { lookup: async () => live("merge", { ...built, ready: { decision: "proceed", sha: H } }), abandon: async () => true });
			t("stageStop: blocks spent on Ready never count against Merge on the same head", mergeStop.decision?.action === "block" && mergeStop.decision.stage === "merge" && !mergeStop.abandoned, JSON.stringify(mergeStop.decision));
		}
		t("stageStop: a command since the last stop reads the comment again", lookups === 2 && again.decision?.action === "block");
		let reviewLookups = 0;
		const review = await stageStop({ pr: U, review: true, toolCalls: 3 }, { lookup: async () => (reviewLookups++, live("ready", built)), abandon: async () => true });
		t("stageStop: an /atelier review session is never judged", review.decision === null && !review.abandoned && reviewLookups === 0);
		const unread = await stageStop({ pr: U, toolCalls: 3 }, { lookup: async () => null, abandon: async () => true });
		let fm = { pr: U, recordedStages: ["build"], toolCalls: 3, stageBlocks: { [`ready@${H}`]: STAGE_STOP_BOUND } };
		const failed = await stageStop(fm, { lookup: async () => live("ready", built), abandon: async () => false });
		t("stageStop: an abandon whose write fails passes the stop and reports abandonFailed", failed.decision === null && failed.abandoned === null && failed.abandonFailed?.stage === "ready");
		t("stageStop: an unreadable comment fails open", unread.decision === null && !unread.abandoned);
		const noPr = await stageStop({ toolCalls: 3 }, opts);
		t("stageStop: a run with no PR is never judged", noPr.decision === null && lookups === 2);
	}

	{
		// The real comment read and abandon write: lookupStage and recordAbandoned run atelier's own state script
		// (state --fetch, --record, --upsert) against a fake gh on PATH that serves one stored sticky comment.
		const { render, parse } = await import(join(dirname(fileURLToPath(import.meta.url)), "../../../skills/workflow/atelier/scripts/state.mjs"));
		const root = mkdtempSync(join(tmpdir(), "atelier-guard-gh-"));
		const body = render({ v: 1, pr: U, stages: { build: { decision: "skipped", sha: H, reason: "existing PR" } } });
		writeFileSync(join(root, "comment"), JSON.stringify({ id: 1, body }));
		writeFileSync(join(root, "gh"), `#!/bin/sh
case "$*" in
  *viewer*) echo me ;;
  *-X*) echo "$*" >> "${root}/writes"; node -e 'console.log(JSON.stringify({id:1,...JSON.parse(require("fs").readFileSync(0))}))' > "${root}/comment" ;;
  */comments*) cat "${root}/comment" ;;
  */pulls/*) echo ${H} ;;
  "pr view"*headRefOid*) echo ${H} ;;
  *) exit 1 ;;
esac
`);
		chmodSync(join(root, "gh"), 0o755);
		const keys = ["PATH", "ATELIER_DIR", "ATELIER_TELEMETRY", "ATELIER_GUARD_STAGE_FIXTURE", "ATELIER_GUARD_ABANDON_LOG"];
		const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
		process.env.PATH = `${root}:${process.env.PATH}`;
		process.env.ATELIER_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../skills/workflow/atelier");
		process.env.ATELIER_TELEMETRY = "off";
		delete process.env.ATELIER_GUARD_STAGE_FIXTURE;
		delete process.env.ATELIER_GUARD_ABANDON_LOG;
		const cwd = process.cwd();
		process.chdir(dirname(fileURLToPath(import.meta.url))); // state --upsert takes its publisher lock in cwd's git dir
		try {
			const found = await lookupStage(U);
			t("lookupStage: reads the live head and the sticky comment through state --fetch, and next() names Ready", found?.head === H && found.next === "ready" && found.state?.stages?.build?.decision === "skipped", JSON.stringify(found));
			const d = stageStopDecision({ pr: U, stageBlocks: { [`ready@${H}`]: STAGE_STOP_BOUND } }, { head: H, stage: "ready" });
			const ok = await recordAbandoned(U, d);
			const written = parse(JSON.parse(readFileSync(join(root, "comment"), "utf8")).body);
			t("recordAbandoned: state --record and --upsert PATCH the comment with an abandoned Ready hold on the head", ok === true && /-X PATCH/.test(readFileSync(join(root, "writes"), "utf8")) && written?.stages?.ready?.decision === "hold" && written.stages.ready.kind === "abandoned" && written.stages.ready.sha === H, JSON.stringify(written?.stages));
		} finally {
			process.chdir(cwd);
			for (const k of keys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
			rmSync(root, { recursive: true, force: true });
		}
	}

	writeFileSync(join(dir, "old.json"), "{}");
	const old = (Date.now() - 8 * 24 * 3600 * 1000) / 1000;
	utimesSync(join(dir, "old.json"), old, old);
	writeMarker(dir, "s2", {});
	t("markers older than 7 days are pruned on write", !existsSync(join(dir, "old.json")) && existsSync(markerPath(dir, "s2")));
	t("a hostile session id stays inside the marker dir", markerPath(dir, "../../etc/x").startsWith(dir) && !markerPath(dir, "../../etc/x").includes("/../"));

	rmSync(dir, { recursive: true, force: true });
}

console.log(`atelier-guard core self-test: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
