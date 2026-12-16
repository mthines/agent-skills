#!/usr/bin/env node
// proof-carry.test.mjs — a verify report run on an older commit carries to the PR head for every criterion
// the diff since then left alone, through verify-comment.mjs's own exports.
//
//   node proof-carry.test.mjs                 run every case
//   node proof-carry.test.mjs <case> [...]    run the named cases; an unknown name fails
//   node proof-carry.test.mjs --self-test     every case (L1 G114)
//
// Exit 0 when every case run printed what it expects, 1 otherwise.

import { browserProblems, provenProblems, splice, withBlock } from "./verify-comment.mjs";

const OLD = "3e8b1d2";
const HEAD = "9f0a4c1bbbb";
const INTENT = "<details open><summary>📋 Acceptance criteria — 2 criteria</summary>\n\n| | Criterion | Proven by |\n| :-- | :-- | :-- |\n| ✅&nbsp;AC‑1 | does a | ui:/a · seen |\n| ✅&nbsp;AC‑2 | does b | ui:/b · seen |\n\n</details>";
const AGG = (env = "preview") => `## ✅ Verified — does a and b\n\nBoth work end to end on the preview. **Nothing needs your attention.**\n\n<details><summary>Details</summary>\n\nmore\n\n</details>\n\n<sub>\`${OLD}\` · ${env} · 0 findings · updated {{UPDATED}}</sub>`;
const block = (env) => splice(splice("", "intent", INTENT), "aggregate", AGG(env), { head: OLD });
const body = (env) => withBlock("t", block(env));

// What intent.mjs's affected() returns, fixed per case; `seen` records the commit each callback was asked about.
const fixed = (r) => { const seen = []; return { seen, fn: (sha) => { seen.push(sha); return r; } }; };
const NONE = { ids: [], all: false, reason: "no criterion's files changed" };
const SOME = { ids: ["AC-2"], all: false, reason: "AC-2 b/y.ts changed" };
const ALL = { ids: ["AC-1", "AC-2"], all: true, reason: "pnpm-lock.yaml is owned by no criterion" };
const THROWS = () => { throw new Error("no checkout at /nowhere"); };

const CASES = {
	// AC-4: none passes, some names only those, all names the reason, a throw refuses, and no callback refuses as before.
	"proven-carry": () => {
		const none = fixed(NONE);
		const p = (affectedSince) => provenProblems(body(), [], { head: HEAD, affectedSince });
		const b = (affectedSince) => browserProblems(body("preview"), [], { head: HEAD, affectedSince });
		const some = p(fixed(SOME).fn);
		const all = p(fixed(ALL).fn);
		return ["none-passes asked-old some-only-AC-2 all-reason throw-refuses no-callback-refuses browser-none browser-some", [
			p(none.fn).length === 0 ? "none-passes" : `none:${p(none.fn)}`,
			none.seen[0] === OLD ? "asked-old" : `asked:${none.seen[0]}`,
			some.length === 1 && /re-verify AC-2 on the head 9f0a4c1/.test(some[0]) && !/AC-1/.test(some[0]) ? "some-only-AC-2" : `some:${some}`,
			all.length === 1 && /every criterion/.test(all[0]) && /pnpm-lock\.yaml/.test(all[0]) ? "all-reason" : `all:${all}`,
			p(THROWS).some((x) => /cannot be read/.test(x) && x.includes(OLD)) ? "throw-refuses" : `throw:${p(THROWS)}`,
			p(null).some((x) => x.includes(OLD) && x.includes(HEAD.slice(0, 7))) ? "no-callback-refuses" : `bare:${p(null)}`,
			b(fixed(NONE).fn).length === 0 ? "browser-none" : `bnone:${b(fixed(NONE).fn)}`,
			b(fixed(SOME).fn).some((x) => /AC-2/.test(x)) ? "browser-some" : `bsome:${b(fixed(SOME).fn)}`,
		]];
	},
	// AC-5: the banner over an older aggregate names the affected criteria, or says the verdict holds.
	banner: () => {
		const rewrite = (affectedSince) => splice(block(), "intent", INTENT, { head: HEAD, affectedSince });
		const line = (text) => text.split("\n").find((l) => /Tested on/.test(l)) ?? "";
		return ["holds names-AC-2 all-reason generic", [
			/No criterion's files changed since, so this verdict still holds/.test(line(rewrite(fixed(NONE).fn))) ? "holds" : `none:${line(rewrite(fixed(NONE).fn))}`,
			/re-verify AC-2\./.test(line(rewrite(fixed(SOME).fn))) && !/AC-1/.test(line(rewrite(fixed(SOME).fn))) ? "names-AC-2" : `some:${line(rewrite(fixed(SOME).fn))}`,
			/Every criterion needs re-verifying because pnpm-lock\.yaml/.test(line(rewrite(fixed(ALL).fn))) ? "all-reason" : `all:${line(rewrite(fixed(ALL).fn))}`,
			/Check the open findings against the newer commits/.test(line(rewrite(null))) ? "generic" : `bare:${line(rewrite(null))}`,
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
		const [expected, got] = CASES[name]();
		line = got.join(" ") === expected ? `ok   ${name}: ${expected}` : `FAIL ${name}: expected "${expected}", got "${got.join(" ")}"`;
	} catch (e) {
		line = `FAIL ${name}: ${String(e.message).split("\n")[0].slice(0, 200)}`;
	}
	if (line.startsWith("FAIL")) failed++;
	console.log(line);
}
console.log(`proof-carry acceptance: ${selected.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
