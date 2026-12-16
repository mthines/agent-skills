#!/usr/bin/env node
// snapshot.test.mjs — acceptance cases for state that goes stale on its own: red CI recorded as a commit-stamped
// hold instead of a failed stage, and an aw-verify report carried to a newer head when the diff since then
// touches no criterion. One case is one criterion, run through the scripts' own exports.
//
//   node snapshot.test.mjs                 run every case
//   node snapshot.test.mjs <case> [...]    run the named cases; an unknown name fails
//   node snapshot.test.mjs --self-test     every case (L1 G114)
//
// Exit 0 when every case run printed what it expects, 1 otherwise.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const load = (name) => import(new URL(name, import.meta.url));
const H = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const U = "https://github.com/acme/web/pull/41";
const at = "2026-12-01T10:00:00.000Z";
const built = (pr = U) => ({ v: 1, pr, stages: { build: { decision: "proceed", at, sha: H, reason: "aw Full" } }, stage: "build", refusal: null });
const tryIt = (fn) => { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, message: String(e.message) }; } };

const RED_LINES = [
	"CI: red — 1 failing: l1",
	"CI_WAIT: red — CI: red — 1 failing: l1",
	"MERGE_GATE: refuse — CI red at a1b2c3d: l1 failed",
	"NEEDS_YOU: decide — loop ready.ci-red stopped: max 3/3",
];

// A sealed region whose criteria own disjoint files, and the aw-verify report the gate reads, run on `sha`.
const sealedBody = (sha) => [
	"Body.",
	"",
	"<!-- intent:v1 -->",
	"Done when: both parts work.",
	"- AC-1 [lib:a]{a/**} A works — proof: ui",
	"- AC-2 [lib:b]{b/**} B works — proof: ui",
	"<!-- /intent -->",
	"",
	"<!-- verify:report -->",
	"",
	"<!-- verify:section=intent -->",
	"<details open><summary>Criteria</summary>",
	"",
	"| | Criterion | Proof |",
	"| :-: | --- | --- |",
	"| ✅&nbsp;AC‑1 | A works | ui:a · local |",
	"| ✅&nbsp;AC‑2 | B works | ui:b · local |",
	"",
	"</details>",
	"<!-- /verify:section=intent -->",
	"",
	"<!-- verify:section=aggregate -->",
	"## ✅ Verified — both parts work",
	"",
	"Both criteria pass on the local stack. **Nothing needs your attention.**",
	"",
	"<details><summary>Details</summary>",
	"",
	"Ran every criterion.",
	"",
	`<sub>\`${sha.slice(0, 7)}\` · local · 0 findings · updated 2026-12-01 10:00 UTC</sub>`,
	"",
	"</details>",
	"<!-- /verify:section=aggregate -->",
	"",
	"<!-- /verify:report -->",
].join("\n");

// A throwaway repo: the report's commit, then one commit per later change, so the diff is real git.
function repo() {
	const dir = mkdtempSync(join(tmpdir(), "atelier-snapshot-"));
	const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-q");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	git("config", "commit.gpgsign", "false");
	const commit = (file, text) => {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), text);
		git("add", "-A");
		git("commit", "-q", "-m", file);
		return git("rev-parse", "HEAD");
	};
	commit("a/x.txt", "a");
	const tested = commit("b/y.txt", "b");
	return { dir, tested, commit };
}

// Each case returns [what it expects, what it got]; both are space-joined words so a failure reads at a glance.
const CASES = {
	// AC-1: every red-CI line is a ci-red hold that never escalates; failed or refuse with one is refused.
	"red-is-hold": async () => {
		const { record, next } = await load("state.mjs");
		const kinds = RED_LINES.map((reason) => record(built(), { stage: "ready", decision: "hold", head: H, reason }).stages.ready.kind);
		const thrice = [1, 2, 3].reduce((st) => record(st, { stage: "ready", decision: "hold", head: H, reason: RED_LINES[0] }), built());
		const failed = tryIt(() => record(built(), { stage: "ready", decision: "failed", head: H, reason: RED_LINES[0] }));
		const refused = tryIt(() => record(built(), { stage: "ready", decision: "refuse", head: H, reason: RED_LINES[2] }));
		const otherFailed = tryIt(() => record(built(), { stage: "ready", decision: "failed", head: H, reason: "PROOF: fail — AC-1 failed" }));
		return ["ci-red ci-red ci-red ci-red ready failed-refused refuse-refused other-failed-recorded", [
			...kinds,
			next(thrice, H),
			!failed.ok && /hold/.test(failed.message) ? "failed-refused" : `failed:${JSON.stringify(failed).slice(0, 80)}`,
			!refused.ok ? "refuse-refused" : "refuse-recorded",
			otherFailed.ok && otherFailed.value.stages.ready.decision === "failed" ? "other-failed-recorded" : "other-failed-refused",
		]];
	},
	// AC-2: the comment shows a held card and a warning, stamps the commit, and links the live checks.
	"snapshot-comment": async () => {
		const { record, render } = await load("state.mjs");
		const body = render(record(built(), { stage: "ready", decision: "hold", head: H, reason: RED_LINES[0] }));
		const bare = render(record(built("41"), { stage: "ready", decision: "hold", head: H, reason: RED_LINES[0] }));
		return ["held-card warning stamped live-link no-url-text", [
			/cards\/done-hold-pending-pending-light\.png/.test(body) && !/cards\/[a-z-]*failed/.test(body) ? "held-card" : "wrong-card",
			body.includes("> [!WARNING]") && !body.includes("[!CAUTION]") ? "warning" : "wrong-alert",
			body.includes(`CI was red at \`${H.slice(0, 7)}\``) ? "stamped" : "unstamped",
			body.includes(`(${U}/checks)`) ? "live-link" : "no-link",
			bare.includes("the PR's live checks") && !bare.includes("/checks)") ? "no-url-text" : "wrong-bare",
		]];
	},
	// AC-3: under aw-verify, a report on an older commit stands, narrows, or widens with the real diff since then.
	"proof-carries": async () => {
		const { proofCheck } = await load("prove.mjs");
		const r = repo();
		const check = (head) => proofCheck({ body: sealedBody(r.tested), head, repoDir: r.dir, verifier: "aw-verify" });
		const at = await check(r.tested);
		const touchedA = r.commit("a/x.txt", "a2");
		const afterA = await check(touchedA);
		const orphan = r.commit("c/z.txt", "c");
		const afterOrphan = await check(orphan);
		const noCheckout = await proofCheck({ body: sealedBody(r.tested), head: touchedA, repoDir: join(r.dir, "missing"), verifier: "aw-verify" });
		const names = (ps) => ps.join(" | ");
		return ["at-head-ok only-AC-1 all-named no-checkout-refused", [
			at.length === 0 ? "at-head-ok" : `at-head:${names(at)}`,
			afterA.length === 1 && /AC-1/.test(afterA[0]) && !/AC-2/.test(afterA[0]) ? "only-AC-1" : `afterA:${names(afterA)}`,
			afterOrphan.length === 1 && /every criterion/.test(afterOrphan[0]) && /c\/z\.txt/.test(afterOrphan[0]) ? "all-named" : `orphan:${names(afterOrphan)}`,
			noCheckout.length === 1 && new RegExp(r.tested.slice(0, 7)).test(noCheckout[0]) ? "no-checkout-refused" : `no-checkout:${names(noCheckout)}`,
		]];
	},
};

const names = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const selected = process.argv.includes("--self-test") || !names.length ? Object.keys(CASES) : names;
let failed = 0;
for (const name of selected) {
	let line;
	try {
		if (!CASES[name]) throw new Error(`no such case; the cases are ${Object.keys(CASES).join(", ")}`);
		const [expected, got] = await CASES[name]();
		line = got.join(" ") === expected ? `ok   ${name}: ${expected}` : `FAIL ${name}: expected "${expected}", got "${got.join(" ")}"`;
	} catch (e) {
		line = `FAIL ${name}: ${String(e.message).split("\n")[0].slice(0, 200)}`;
	}
	if (line.startsWith("FAIL")) failed++;
	console.log(line);
}
console.log(`snapshot acceptance: ${selected.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
