#!/usr/bin/env node
// The verify report's layout, one named case per promise it makes to a reader.
//   node report-layout.test.mjs            run every case (also with --self-test, which L1 runs on every PR)
//   node report-layout.test.mjs <case>     run one; exit 1 on a mismatch, 2 on an unknown case
import { readFileSync } from "node:fs";
import * as vc from "./verify-comment.mjs";

const { splice, parseRegions, parseIntent, checkReport, provenProblems, browserProblems, withBlock, bodyBlock, intentTable, applyMarks, renderResults, titleOf } = vc;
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
    t(tpl.trimEnd().split("\n").at(-3).startsWith("<sub>`{{HEAD_SHA7}}`") && tpl.trimEnd().endsWith("</details>") && count(tpl, "<sub>") === 1 && tpl.indexOf("{{MEDIA_STRIP}}") < tpl.indexOf("<details>"), "the report template ends Details with the metadata line");
    t(block.includes("**Guardrails**") && block.includes("<details open><summary>📋 Acceptance criteria · ") && !block.includes("| Proof |"), "the criteria template has the collapsed rows and the group lines");
    t(intent.includes("`**<requirement>**`") && intent.includes("**Guardrails**"), "the publish step describes the group lines");
  },
  "collapsed-rows": (t) => {
    const crit = [
      { id: "AC-1", kind: "ui", target: "/x", statement: "Saving shows a toast. Then it fades.", proof: "ui" },
      { id: "AC-2", kind: "api", target: "PUT /api/x", statement: "A bad body gets a 400 (base: 200)", proof: "api" },
      { id: "AC-3", kind: "lib", target: "y", statement: "Retry waits for Retry-After", proof: "test" },
    ];
    const results = { "AC-1": { status: "✅", how: "seen in the browser at 320 px", evidence: "[video](https://github.com/user-attachments/assets/aaaa)" }, "AC-2": { status: "⏭️", how: "tests only", reason: "The live endpoint was not called." }, "AC-3": { status: "✅", how: "test: fails → passes" } };
    const out = intentTable(crit, results);
    t(out.startsWith("<details open><summary>📋 Acceptance criteria · 2 ✅ · 1 ⏭️</summary>\n\n<br>\n\n"), "the heading counts the marks, has no total, and is followed by a line break");
    t(count(out, "<details><summary>") === 3 && !out.includes("| Criterion |") && !/\d+ criteri/.test(out.split("\n")[0]), "each criterion is one collapsed row, and no table is left");
    t(out.includes("<details><summary>✅ <b>AC‑1</b> Saving shows a toast</summary>\n\nSaving shows a toast. Then it fades.\n\n**Checked:** ui:/x · seen in the browser at 320 px\n\n"), "a row holds the title, the full criterion, then Checked starting with the kind");
    t(out.includes("**Checked:** api:PUT /api/x · tests only") && out.includes("A bad body gets a 400\n\n"), "an api row names its target and the sealed (base: …) clause is dropped");
    t(count(out, "**Not checked:**") === 1 && out.includes("**Not checked:** The live endpoint was not called."), "Not checked shows on the ⏭️ row only");
    t(count(out, "Evidence:") === 1 && out.includes("<sub>Evidence: [video](https://github.com/user-attachments/assets/aaaa)</sub>"), "Evidence shows only where something links");
    t(intentTable(crit).startsWith("<details open><summary>📋 Acceptance criteria · 3 ⬜</summary>"), "an unrun set reads 3 ⬜");
    t(intentTable(crit.slice(0, 1), { "AC-1": { status: "✅", how: "ui:/x · seen" } }).includes("**Checked:** ui:/x · seen\n") && !intentTable(crit.slice(0, 1), { "AC-1": { status: "✅", how: "ui:/x · seen" } }).includes("ui:/x · ui:/x"), "a ui row names its target, and a how that already starts with the surface is not doubled");
    const agg = "## ✅ Verified\n\n### Saving works\n\n<details><summary>Details</summary>\n\nmore\n\n</details>";
    const broken = intentTable(crit.slice(0, 2), { "AC-1": { status: "✅" }, "AC-2": { status: "✅" } }).replace(/\*\*Checked:\*\* ui[^\n]*\n\n/, "");
    t(checkReport(withBlock("t", splice(splice("", "intent", broken), "aggregate", agg))).some((p) => p.includes("no readable")), "a row with no Checked line is reported, never silently dropped");
    t(checkReport(withBlock("t", splice(splice("", "intent", intentTable(crit.slice(0, 1), { "AC-1": { status: "✅" } })), "aggregate", agg))).length === 0, "a complete set of rows passes");
    t(intentTable([...crit, { id: "AC-4", kind: "lib", target: "z", statement: "More", proof: "test" }], { ...results, "AC-4": { status: "❌" } }).split("\n")[0].includes("2 ✅ · 1 ❌ · 1 ⏭️"), "failures are counted");
  },
  "marks-roundtrip": (t) => {
    const crit = [{ id: "AC-1", kind: "ui", target: "/x", statement: "Saving shows a toast", proof: "ui" }, { id: "AC-2", kind: "api", target: "PUT /api/x", statement: "A bad body gets a 400", proof: "api" }];
    const region = intentTable(crit);
    const rows = parseIntent(region);
    t(rows.length === 2 && rows[0].id === "AC-1" && rows[0].kind === "ui" && rows[0].target === "/x" && rows[0].text === "Saving shows a toast" && rows[0].status === "⬜" && !rows[0].prod && rows[1].kind === "api" && rows[1].target === "PUT /api/x", "rows read back with id, kind, target, text and mark");
    const withGuard = region.replace("</details>\n", "</details>\n").replace(/<\/details>$/, "<details><summary>🛡️ <b>G‑1</b> Keep the temp path</summary>\n\nKeep unchanged: the macOS and Linux temp path\n\n**Checked:** guardrail\n\n</details>\n</details>");
    const g = parseIntent(withGuard).find((c) => c.id === "G-1");
    t(g?.kind === "guardrail" && g.text === "Keep unchanged: the macOS and Linux temp path", "a guardrail row reads as a guardrail");
    const marked = applyMarks(withGuard, { "AC-1": { status: "✅" }, "AC-2": { status: "⏭️", prod: true } });
    const m = parseIntent(marked);
    t(m[0].status === "✅" && m[1].status === "⏭️" && m[1].prod && m[2].status === null, "marks land on the right rows, 🚀 included");
    t(marked.split("\n")[0] === "<details open><summary>📋 Acceptance criteria · 1 ✅ · 1 ⏭️ · 1 guardrail</summary>", "the heading counts are refreshed");
    const strip = (x) => x.replace(/^(<details(?: open)?><summary>)(?:(?:⬜|✅|❌|⏭️) )?(?:🚀 )?/gm, "$1").split("\n").slice(1).join("\n");
    t(strip(marked) === strip(withGuard), "only the leading marks and the heading changed: titles, criterion text and Checked lines are untouched");
    t(applyMarks(marked, { "AC-1": { status: "⬜" } }).includes("<summary>⬜ <b>AC‑1</b> Saving shows a toast</summary>"), "a mark can be reset");
    const odd = intentTable([{ id: "AC-1", kind: "lib", target: "x", statement: "**Checked:** y is shown", proof: "test" }], { "AC-1": { status: "❌", how: "ran", title: "🛡️ Shield" } });
    t(parseIntent(odd).length === 1 && parseIntent(odd)[0].text === "**Checked:** y is shown" && parseIntent(odd)[0].status === "❌" && parseIntent(odd)[0].kind === "lib", "a criterion whose text starts with a row marker still reads as that criterion");
    t(applyMarks(odd, { "AC-1": { status: "✅" } }).includes("<summary>✅ <b>AC‑1</b> 🛡️ Shield</summary>"), "a mark on a row whose title holds a shield adds no second shield");
    let threw = false; try { applyMarks(region, { "AC-9": { status: "✅" } }); } catch { threw = true; }
    t(threw, "a mark for a criterion the region lacks is refused");
    t(vc.stripMarks(marked).includes("<summary><b>AC‑1</b> Saving shows a toast</summary>") && vc.stripMarks(marked).includes("<summary><b>AC‑2</b> A bad body gets a 400</summary>") && vc.stripMarks(marked).includes("<summary>🛡️ <b>G‑1</b>"), "stripMarks leaves a bare ID, a guardrail keeps its shield");
  },
  "legacy-reads": (t) => {
    const table = "<details><summary>📋 Acceptance criteria — 2 criteria · 1 guardrail</summary>\n\n| | Criterion | Proven by |\n| :-- | :-- | :-- |\n| ✅&nbsp;AC‑1 | does x | ui:/x · seen in the browser |\n| ⏭️&nbsp;AC‑2 | does y | api:PUT /y · tests only |\n| 🛡️&nbsp;G‑1 | keep z | guardrail |\n\n</details>";
    const lines = "<details><summary>📋 Acceptance criteria</summary>\n\n- ✅ AC-1 [ui:/x] does x\n- ⏭️ AC-2 [api:PUT /y] does y\n- G-1 [guardrail] keep z\n\n</details>";
    const a = parseIntent(table), b = parseIntent(lines);
    t(JSON.stringify(a) === JSON.stringify(b) && a.length === 3 && a[1].target === "PUT /y", "the older table and line forms read to the same criteria");
    const marked = applyMarks(table, { "AC-2": { status: "✅" } });
    t(parseIntent(marked)[1].status === "✅" && marked.includes("| ✅&nbsp;AC‑2 | does y |"), "marks still apply to an older table, rewriting only its first cell");
    const aggregate = "## ✅ Verified — does x\n\nThe flow works end to end on the preview, as checked.\n\n<details><summary>Details</summary>\n\nmore\n\n</details>";
    const body = withBlock("t", splice(splice("", "intent", table), "aggregate", aggregate));
    t(checkReport(body).length === 0, `an older report passes the completeness check (${checkReport(body).join("; ")})`);
    t(provenProblems(withBlock("t", splice(splice("", "intent", applyMarks(table, { "AC-2": { status: "✅" } })), "aggregate", aggregate))).length === 0, "an older report passes the merge check");
    const rows = intentTable([{ id: "AC-1", kind: "ui", target: "/x", statement: "does x", proof: "ui" }], { "AC-1": { status: "✅", how: "seen" } });
    const fresh = withBlock("t", splice(splice("", "intent", rows), "aggregate", renderResults({ headline: "does x", summary: "s", approach: "a", env: "preview", head: "abcdef1234", criteria: { "AC-1": { status: "✅" } } }, [{ id: "AC-1", kind: "ui", target: "/x", statement: "does x", proof: "ui" }])));
    t(checkReport(fresh).length === 0 && provenProblems(fresh, [], { head: "abcdef1234" }).length === 0, "a report in the new rows passes both checks");
  },
  "verified-headline": (t) => {
    const crit = [{ id: "AC-1", kind: "lib", target: "x", statement: "does x", proof: "test" }, { id: "AC-2", kind: "lib", target: "y", statement: "does y", proof: "test" }];
    const base = { headline: "a maintainer can publish a merged record", summary: "All 2 sealed test commands pass on this commit.", approach: "ran them", env: "local", head: "abcdef1234" };
    const pass = renderResults({ ...base, criteria: { "AC-1": { status: "✅" }, "AC-2": { status: "✅" } } }, crit);
    const lines = pass.split("\n");
    t(lines[0] === "## ✅ Verified" && lines[2] === "### A maintainer can publish a merged record", "a pass opens with the verdict, then the done line as a ### heading");
    t(!pass.split("<details>")[0].includes("All 2 sealed test commands"), "a pass does not repeat the passing-commands sentence above Details");
    const open = renderResults({ ...base, summary: "AC-2 was not run on the target.", criteria: { "AC-1": { status: "✅" }, "AC-2": { status: "⏭️", reason: "Not run on the target." } } }, crit);
    t(open.split("\n")[0] === "## ⚠️ Verified with open items" && open.includes("### A maintainer can publish a merged record\n\nAC-2 was not run on the target."), "a non-pass keeps its summary under the done line");
    const page = (agg) => withBlock("t", splice(splice("", "intent", intentTable(crit, { "AC-1": { status: "✅" }, "AC-2": { status: "✅" } })), "aggregate", agg));
    t(checkReport(page(pass)).length === 0, "the completeness check accepts the new headline");
    t(checkReport(page(pass.replace("### A maintainer can publish a merged record\n\n", ""))).some((p) => p.includes("###")), "a bare verdict with no done line under it is refused");
    t(checkReport(page(pass.replace("## ✅ Verified\n\n### A maintainer can publish a merged record", "## ✅ Verified — a maintainer can publish a merged record\n\nBoth criteria hold on the target, checked end to end."))).length === 0, "the older one-line headline is still accepted");
    t(provenProblems(page(pass), [], { head: "abcdef1234" }).length === 0 && vc.verdictOf(pass) === "✅", "the merge check and the verdict reader accept it");
    const first = splice(splice("", "intent", intentTable(crit, { "AC-1": { status: "✅" }, "AC-2": { status: "✅" } })), "aggregate", pass, { head: "abcdef1234", now: NOW });
    const hist = splice(first, "aggregate", pass.replace("A maintainer", "Someone"), { head: "abcdef1234", now: NOW, replaceAll: true });
    t(/✅ Verified — A maintainer can publish a merged record · replaced/.test(hist) , "a replaced run is recorded with its verdict and done line");
  },
  "titles": (t) => {
    t(titleOf("Saving shows a toast. Then it fades.") === "Saving shows a toast", "the title is the first sentence");
    const long = titleOf("Publishing a record whose key already exists with different, non-conflicting content writes the merged record");
    t(long.length <= 60 && long.endsWith("…") && !/\s…$/.test(long) && long.startsWith("Publishing a record whose key already exists"), `a long first sentence is cut at a word under 60 characters (${long})`);
    t(titleOf("Writes <github-login> into the tag") === "Writes &lt;github-login> into the tag", "an angle bracket is escaped so the summary renders it");
    const statement = "Every new or merged record carries a contributor::<github-login> tag set from the PR author, several contributors accumulate";
    const none = intentTable([{ id: "AC-1", kind: "lib", target: "x", statement, proof: "test" }]);
    t(none.includes(`\n\n${statement}\n\n`), "the criterion text under the title is the sealed text word for word");
    const hostile = intentTable([{ id: "AC-1", kind: "lib", target: "x", statement: "x works", proof: "test" }], { "AC-1": { status: "✅", title: "a</summary><b>AC-9</b>\nsecond line", how: "one\ntwo" } });
    t(!hostile.includes("</summary><b>AC-9") && parseIntent(hostile).length === 1 && parseIntent(hostile)[0].id === "AC-1" && hostile.includes("**Checked:** lib:x · one two"), "a supplied title or Checked text is escaped and kept on one line, so it cannot add or break a row");
    const given = intentTable([{ id: "AC-1", kind: "lib", target: "x", statement, proof: "test" }], { "AC-1": { status: "✅", title: "Every record carries a contributor tag" } });
    t(given.includes("<b>AC‑1</b> Every record carries a contributor tag</summary>") && given.includes(`\n\n${statement}\n\n`), "a title from the results file wins and the text is unchanged");
  },
  "evidence-links-only": (t) => {
    const crit = [{ id: "AC-1", kind: "ui", target: "/x", statement: "x works", proof: "ui" }];
    const at = (evidence) => intentTable(crit, { "AC-1": { status: "✅", how: "seen", evidence } });
    t(!at("colors-final/verdict.yml, terminal-*.json").includes("Evidence"), "bare file names are not rendered");
    t(!at([".agent/feat/x/verify/verdict.yml", "/Users/me/run/log.txt"]).includes("Evidence"), "local paths are not rendered");
    t(!at(["[shot](out/shot.png)", "![s](shot.png)", "<img src=\"shot.png\">"]).includes("Evidence"), "a relative link or image is not rendered");
    t(at("[video](https://github.com/user-attachments/assets/aaaa)").includes("<sub>Evidence: [video](https://github.com/user-attachments/assets/aaaa)</sub>"), "a Markdown link is rendered");
    t(at("https://example.com/trace/1").includes("Evidence: https://example.com/trace/1"), "a bare URL is rendered");
    t(at(["verdict.yml", "[test](https://github.com/o/r/blob/abc1234/t.mjs)"]).includes("Evidence: [test](https://github.com/o/r/blob/abc1234/t.mjs)</sub>") && !at(["verdict.yml", "[test](https://github.com/o/r/blob/abc1234/t.mjs)"]).includes("verdict.yml"), "a list keeps only its linked items");
  },
  "docs-collapsed": (t) => {
    const layout = read("../rules/pr-comment.md"), intent = read("../rules/intent.md"), block = read("../templates/intent-block.md.template"), tpl = read("../templates/report.md.template");
    const createPr = read("../../../delivery/create-pr/SKILL.md");
    t(block.includes("<summary>⬜ <b>AC‑1</b> {{short title}}</summary>") && block.includes("**Checked:** ") && block.includes("**Not checked:** ") && block.includes("<sub>Evidence: "), "the criteria template shows the collapsed row with Checked, Not checked and Evidence");
    t(!block.includes("| | Criterion |") && !intent.includes("| | Criterion | Proven by |") && !layout.includes("| | Criterion | Proven by |"), "no rule or template still shows the three-column table");
    t(/Checked.{0,80}only what was observed/is.test(intent) && /Evidence.{0,120}(clickable|link)/is.test(intent) && /Not checked/.test(intent), "the intent rule says what Checked, Not checked and Evidence hold");
    t(/short title/i.test(intent) && /60 characters/.test(intent), "the intent rule asks for a short title under 60 characters");
    t(tpl.includes("## {{VERDICT}}") && /###\s*\{\{HEADLINE\}\}|### \{\{/.test(tpl) && !/sealed test commands pass/.test(tpl + layout + intent), "the report template opens with the verdict and the done line, and no rule asks for the passing-commands sentence");
    t(!/\| ⬜&nbsp;AC/.test(createPr) , "create-pr no longer shows the table row");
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
