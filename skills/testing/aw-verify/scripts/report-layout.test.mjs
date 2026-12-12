#!/usr/bin/env node
// The verify report's layout, one named case per promise it makes to a reader.
//   node report-layout.test.mjs            run every case (also with --self-test, which L1 runs on every PR)
//   node report-layout.test.mjs <case>     run one; exit 1 on a mismatch, 2 on an unknown case
import { readFileSync } from "node:fs";
import * as vc from "./verify-comment.mjs";

const { splice, parseRegions, parseIntent, checkReport, provenProblems, browserProblems, withBlock, bodyBlock } = vc;
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

const HEAD = "3e8b1d2aaaa";
const NOW = new Date("2026-12-05T08:10:00Z");
const INTENT = "<details><summary>📋 Acceptance criteria — 1 criterion</summary>\n\n| | Criterion | Proven by |\n| :-- | :-- | :-- |\n| ✅&nbsp;AC‑1 | does x | ui:/x · seen in the browser |\n\n</details>";
const AGG = (env = "preview", sha = "3e8b1d2") => `## ✅ Verified — does x\n\nThe checkout flow works end to end on the preview. **Nothing needs your attention.**\n\n<details><summary>Details</summary>\n\nmore\n\n</details>\n\n<sub>\`${sha}\` · ${env} · 0 findings · updated {{UPDATED}}</sub>`;
const META = "<sub>`3e8b1d2` · preview · 0 findings · updated 2026-12-05 08:10 UTC</sub>";
const report = (agg = AGG()) => splice(splice("", "intent", INTENT), "aggregate", agg, { head: HEAD, now: NOW });
const section = (body, name) => { const m = new RegExp(`<!-- verify:section=${name} -->\\n([\\s\\S]*?)\\n<!-- /verify:section=${name} -->`).exec(body); return m ? m[1] : null; };
const count = (text, needle) => text.split(needle).length - 1;

const CASES = {
  "verdict-first": (t) => {
    const body = report();
    t(body.indexOf("verify:section=aggregate") > -1 && body.indexOf("verify:section=aggregate") < body.indexOf("verify:section=intent"), "the verdict region is rendered before the criteria region");
    const swapped = splice(splice("", "aggregate", AGG(), { head: HEAD, now: NOW }), "intent", INTENT);
    t(swapped.indexOf("verify:section=aggregate") < swapped.indexOf("verify:section=intent"), "the order holds when the verdict was written first");
    const alone = splice("", "intent", INTENT);
    t(alone.includes("verify:section=intent") && !alone.includes("verify:section=aggregate") && !alone.includes("verify:footer"), "criteria written alone render alone, with no footer");
  },
  "meta-in-details": (t) => {
    const newer = splice(report(), "aggregate", AGG("preview", "4f9c0e3"), { head: "4f9c0e3bbbb", now: new Date("2026-12-05T09:00:00Z") });
    const foot = /<!-- verify:footer -->\n([\s\S]*?)\n<!-- \/verify:footer -->/.exec(newer)?.[1] ?? "";
    t(foot.trimEnd().endsWith("<sub>`4f9c0e3` · preview · 0 findings · updated 2026-12-05 09:00 UTC</sub>\n\n</details>"), "the metadata line is the last line inside the closed Details block, which a reviewer never opens for it");
    t(newer.includes("verify:history") && newer.indexOf("<!-- verify:footer -->") < newer.indexOf("verify:history"), "Previous runs comes after the proof");
    t(newer.indexOf("<!-- /verify:section=intent -->") < newer.indexOf("<!-- verify:footer -->"), "the proof comes after the criteria");
    t(!section(newer, "aggregate").includes("<sub>"), "the verdict region no longer shows the metadata line");
    t(count(newer, "<!-- verify:footer -->") === 1, "there is exactly one footer");
  },
  "footer-roundtrip": (t) => {
    const footerForm = report();
    const legacyForm = `<!-- verify:report -->\n\n<!-- verify:section=intent -->\n${INTENT}\n<!-- /verify:section=intent -->\n\n<!-- verify:section=aggregate -->\n${AGG().replace("{{UPDATED}}", "2026-12-05 08:10 UTC")}\n<!-- /verify:section=aggregate -->\n`;
    for (const [name, block] of [["footer form", footerForm], ["line inside the verdict region", legacyForm]]) {
      const body = withBlock("## Why\n\ntext", block);
      t(parseRegions(block).get("aggregate").split("\n").includes(META), `${name}: the verdict region reads with its metadata line`);
      t(provenProblems(body, [], { head: HEAD }).length === 0, `${name}: the proven gate passes on the matching head`);
      t(provenProblems(body, [], { head: "0000000ffff" }).some((p) => p.includes("3e8b1d2") && p.includes("0000000")), `${name}: the proven gate names a head mismatch`);
      t(browserProblems(body, [], { head: HEAD }).length === 0, `${name}: the browser gate reads the preview environment`);
    }
    t(browserProblems(withBlock("t", report(AGG("local"))), [], { head: HEAD }).some((p) => p.includes("local")), "the browser gate still refuses another environment read from the footer");
    const again = splice(footerForm, "aggregate", AGG(), { head: HEAD, now: NOW });
    t(count(again, META) === 1 && !again.includes("verify:history"), "writing the same report again neither duplicates the line nor records a previous run");
    const noted = AGG().replace("more\n", "more\n\n<sub>Proves AC-1</sub>\n\n```sh\na\n\n\nb\n```\n");
    const withNote = report(noted);
    t(withNote.includes(`${META}\n\n</details>\n<!-- /verify:footer -->`) && parseRegions(withNote).get("aggregate").includes("<sub>Proves AC-1</sub>") && parseRegions(withNote).get("aggregate").includes("a\n\n\nb"), "another <sub> note stays in the report, and a code block keeps its blank lines");
    t(provenProblems(withBlock("t", withNote), [], { head: HEAD }).length === 0 && browserProblems(withBlock("t", withNote), [], { head: HEAD }).length === 0, "the gates read the commit and environment past another <sub> note");
    const upgraded = splice(legacyForm, "intent", INTENT);
    t(upgraded.includes(`${META}\n\n</details>\n<!-- /verify:footer -->`) && count(upgraded, META) === 1, "a report with the line under its Details block moves it inside on its next write");
  },
  "docs-match": (t) => {
    const layout = read("../rules/pr-comment.md"), intent = read("../rules/intent.md");
    const tpl = read("../templates/report.md.template"), block = read("../templates/intent-block.md.template");
    t(layout.includes("## Layout: verdict, criteria, media, then Details") && layout.indexOf("<details open><summary>📋") < layout.indexOf("▶️ ✅"), "the layout rule orders verdict, criteria, media, then Details");
    t(!/above the verdict/.test(layout + intent + block) && !layout.includes("criteria, verdict, media"), "no rule or template still puts the criteria above the verdict");
    t(layout.includes("#### <status> <promise> · <k> of <n> criteria"), "the layout rule gives media one heading per promise");
    t(layout.includes("Show up to six screenshots") && !/up to two (screenshot )?thumbnails/.test(layout), "the layout rule shows up to six screenshots, not two");
    t(layout.includes("<sup> · <provenance></sup>") && /Never `<sub>`/.test(layout), "a recording caption carries its provenance in <sup>, never <sub>");
    t(layout.includes("> [!CAUTION]") && layout.includes("> [!WARNING]") && layout.includes("| | Promise | Proven |"), "the layout rule describes the alert and the promise table");
    t(tpl.trimEnd().split("\n").at(-3).startsWith("<sub>`{{HEAD_SHA7}}`") && tpl.trimEnd().endsWith("</details>") && count(tpl, "<sub>") === 1 && tpl.indexOf("{{MEDIA_STRIP}}") < tpl.indexOf("<details>"), "the report template ends Details with the metadata line");
    t(block.includes("| | Criterion | Proven by |") && block.includes("| | **Guardrails** | |") && block.includes("**Proven by** reads") && !block.includes("| Proof |"), "the criteria template has the Proven by header, group rows, and the legend");
    t(intent.includes("| | Criterion | Proven by |") && intent.includes("| | **<requirement>** | |"), "the publish step describes the Proven by header and group rows");
  },
  "legacy-and-fixtures": async (t) => {
    const gate = await import(new URL("../../../workflow/atelier/scripts/merge-gate.mjs", import.meta.url).href);
    process.env.AW_VERIFY_DIR = new URL("..", import.meta.url).pathname;
    const fixture = read("../../../workflow/atelier/scripts/fixtures/proof-body.md");
    const block = bodyBlock(fixture);
    t(block.indexOf("verify:section=aggregate") < block.indexOf("verify:section=intent") && block.trimEnd().endsWith("<!-- /verify:footer -->") && fixture.trimEnd().endsWith("<!-- /verify:footer -->\n<!-- /verify:report -->"), "atelier's proof fixture is in the new layout");
    t(block.includes("| | Promise | Proven |") && block.includes("| | Criterion | Proven by |"), "the fixture holds the promise table and the Proven by header");
    const fresh = await gate.proofCheck({ body: fixture, head: "abc1234000" });
    t(fresh.length === 0, `the merge gate's proof half passes the fixture (${fresh.join("; ")})`);
    t((await gate.proofCheck({ body: fixture, head: "fffffff000" })).length > 0, "the merge gate's proof half still refuses another head");
    const legacy = read("./fixtures/legacy-report.md");
    const old = await gate.proofCheck({ body: legacy, head: "abc1234000" });
    t(old.length === 0 && checkReport(legacy).length === 0, `a report in the old layout still passes both gates (${old.join("; ")})`);
    const oldBlock = bodyBlock(legacy);
    const marked = splice(oldBlock, "intent", null, { marks: { "AC-2": { status: "❌" } } });
    t(marked.indexOf("verify:section=aggregate") < marked.indexOf("verify:section=intent") && marked.trimEnd().endsWith("<!-- /verify:footer -->"), "an old report re-renders into the new order with a footer");
    const was = parseIntent(parseRegions(oldBlock).get("intent")), now = parseIntent(parseRegions(marked).get("intent"));
    t(now.length === was.length && now.every((c, i) => c.id === was[i].id && c.text === was[i].text && c.kind === was[i].kind) && now[1].status === "❌" && now[0].status === "✅", "every criterion and mark is kept, and the new mark lands");
    const oldAgg = parseRegions(oldBlock).get("aggregate"), META_OLD = "<sub>`abc1234` · checks-only · 0 findings · updated 2026-11-25 14:00 UTC</sub>";
    t(parseRegions(marked).get("aggregate").replace(`\n\n${META_OLD}`, "") === oldAgg.replace(/\n\n<sub>.*<\/sub>/, "") && parseRegions(marked).get("aggregate").includes(`${META_OLD}\n\n</details>`), "the old verdict region is kept word for word, its metadata line moved inside Details");
    const rerun = splice(oldBlock, "aggregate", AGG("checks-only", "def5678"), { head: "def5678000", now: NOW });
    t(/`abc1234` · aggregate · ✅ Verified — 2 of 2 criteria proven by recorded test runs · replaced/.test(rerun), "replacing an old report records its history line");
  },
};

const want = process.argv[2] === "--self-test" ? undefined : process.argv[2];
if (want && !CASES[want]) { console.error(`unknown case "${want}"; cases: ${Object.keys(CASES).join(", ")}`); process.exit(2); }
let failed = 0, passed = 0;
for (const [name, fn] of Object.entries(CASES)) {
  if (want && name !== want) continue;
  const t = (ok, msg) => { if (ok) passed++; else { failed++; console.error(`FAIL ${name}: ${msg}`); } };
  try { await fn(t); } catch (e) { failed++; console.error(`FAIL ${name}: threw ${e.message}`); }
}
console.log(`report-layout: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
