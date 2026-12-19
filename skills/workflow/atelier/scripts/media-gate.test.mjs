#!/usr/bin/env node
// media-gate.test.mjs — Ready and the merge gate refuse a UI diff that changes a rendering file and shows no
// screenshots, even when every criterion is a sealed test and no stack ever ran.
//
//   node media-gate.test.mjs                 run every case
//   node media-gate.test.mjs <case> [...]    run the named cases; an unknown name fails
//   node media-gate.test.mjs --self-test     every case (L1 G114)

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gate } from "./merge-gate.mjs";
import { proofCheck, runProof } from "./prove.mjs";
import { splice, withBlock } from "../../../testing/aw-verify/scripts/verify-comment.mjs";

const HEAD = "abc1234";
const OWN = "x\n<!-- intent:v1 -->\nDone when: y.\n- AC-1 [ui:/a]{components/ui/**} The board lists nine states — proof: test `true`\n<!-- /intent -->\n";
const aggregate = (extra, above = "") => `## ✅ Verified — the board lists nine states\n\nThe sealed commands pass.\n\n${above}<details><summary>Details</summary>\n\nmore${extra}\n\n</details>\n\n<sub>\`${HEAD}\` · local · 0 findings · updated {{UPDATED}}</sub>`;
const withReport = (ran, extra = "", above = "") => withBlock(ran, splice("", "aggregate", aggregate(extra, above), { head: HEAD }));
const UI = JSON.stringify({ include: ["components/ui/**"], mode: "replace" });

const repo = () => {
	const dir = mkdtempSync(join(tmpdir(), "media-gate-"));
	mkdirSync(join(dir, ".agents", "aw"), { recursive: true });
	writeFileSync(join(dir, ".agents", "aw", "environments.yml"), "version: 1\nenvironments: {}\n");
	return dir;
};

const CASES = {
	// AC-1: under aw-verify an all-test region still owes media when a rendering file changed.
	"all-test-needs-media": async () => {
		const ran = (await runProof({ body: OWN, head: HEAD, verifier: "aw-verify", exec: () => 0 })).body;
		const p = (body, mediaRequired) => proofCheck({ body, head: HEAD, verifier: "aw-verify", repoDir: null, mediaRequired });
		const none = await p(withReport(ran), true);
		const said = await p(withReport(ran, "\n\nmedia: not needed — the change only moves a keyboard handler"), true);
		const shot = await p(withReport(ran, "", `![Default · AC-1 · ${HEAD}](https://github.com/user-attachments/assets/aaaa)\n\n`), true);
		const optional = await p(withReport(ran), false);
		const early = await proofCheck({ body: withReport(ran), head: HEAD, verifier: "aw-verify", repoDir: null, mediaRequired: true, proven: false });
		return ["none-fails said-passes shot-passes not-required-passes early-skips", [
			none.length === 1 && /screenshot or recording/.test(none[0]) ? "none-fails" : `none:${none}`,
			said.length === 0 ? "said-passes" : `said:${said}`,
			shot.length === 0 ? "shot-passes" : `shot:${shot}`,
			optional.length === 0 ? "not-required-passes" : `opt:${optional}`,
			early.length === 0 ? "early-skips" : `early:${early}`,
		].join(" ")];
	},

	// AC-2: the gate reads the changed paths, not the proof method, to say media is required.
	"gate-says-required": async () => {
		const dir = repo();
		const g = (files, repoDir = dir) => gate({ files, body: OWN, surfaceJson: UI, repoDir }).then((r) => r.media_required);
		const css = await g(["components/ui/src/a.css"]);
		const hook = await g(["components/ui/src/use-a.ts"]);
		const test = await g(["components/ui/src/a.test.tsx"]);
		const unconfigured = await g(["components/ui/src/a.css"], mkdtempSync(join(tmpdir(), "media-gate-")));
		return ["css-required hook-no test-no unconfigured-no", [css === true ? "css-required" : `css:${css}`, hook === false ? "hook-no" : `hook:${hook}`, test === false ? "test-no" : `test:${test}`, unconfigured === false ? "unconfigured-no" : `unc:${unconfigured}`].join(" ")];
	},

	// A repo whose verifier is not aw-verify owes no media: the gate neither asks for it nor loads aw-verify's script.
	"other-verifier-no-media": async () => {
		const dir = repo();
		writeFileSync(join(dir, ".agents", "aw", "atelier.yml"), "version: 1\nadapters:\n  verify: \"command:true\"\n");
		const r = await gate({ files: ["components/ui/src/a.css"], body: OWN, surfaceJson: UI, repoDir: dir });
		return ["false", String(r.media_required)];
	},
};

const names = process.argv.slice(2).filter((a) => a !== "--self-test");
let bad = 0;
for (const name of names.length ? names : Object.keys(CASES)) {
	if (!CASES[name]) { console.log(`FAIL ${name}: unknown case`); bad++; continue; }
	let want, got;
	try { [want, got] = await CASES[name](); } catch (e) { console.log(`FAIL ${name}: ${e.message}`); bad++; continue; }
	if (want === got) console.log(`ok ${name}`); else { console.log(`FAIL ${name}\n  want: ${want}\n  got:  ${got}`); bad++; }
}
process.exit(bad ? 1 : 0);
