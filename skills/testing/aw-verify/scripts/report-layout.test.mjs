#!/usr/bin/env node
// The verify report's layout, one named case per promise it makes to a reader.
//   node report-layout.test.mjs            run every case (also with --self-test, which L1 runs on every PR)
//   node report-layout.test.mjs <case>     run one; exit 1 on a mismatch, 2 on an unknown case
import { readFileSync } from "node:fs";
import * as vc from "./verify-comment.mjs";

const { splice, parseRegions, parseIntent, applyMarks, intentFromPlan, checksReport, checkReport, provenProblems, browserProblems, withBlock, bodyBlock, PROVEN_BY_LEGEND } = vc;
const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

const PLAN = `## Requirements

1. A view can be renamed in place — [user-stated] — "let me rename a view"
2. The new name survives a reload — [inferred] — a rename nobody can find again is not a rename

### Out of Scope

1. Renaming a folder — not asked for.

## Guardrails

- Keep unchanged: the order of the views list — the ticket

## Acceptance Criteria (Definition of Done)

- [ ] AC-1 (covers: R1) [ui:/views] — When the user presses Enter in a name field, the list shall show the new name.
- [ ] AC-2 (covers: R1) [ui:/views] — When the user presses Escape while renaming, the list shall keep the old name.
- [ ] AC-3 (covers: R2) [api:PUT /api/views/:id] — When a rename is saved, the endpoint shall return 200 with the stored name.
`;
const CMD = (c) => `node scripts/views.test.mjs ${c}`;
const run = (c, over = {}) => ({ command: CMD(c), before: "fail", after: "pass", evidence: "base: exit 1 → head: exit 0", by: "run", ...over });
const RUNS = { "AC-1": run("enter"), "AC-2": run("escape"), "AC-3": run("stored") };
const HEAD = "3e8b1d2aaaa";
const NOW = new Date("2026-12-05T08:10:00Z");
const INTENT = "<details><summary>📋 Acceptance criteria — 1 criterion</summary>\n\n| | Criterion | Proven by |\n| :-- | :-- | :-- |\n| ✅&nbsp;AC‑1 | does x | ui:/x · seen in the browser |\n\n</details>";
const AGG = (env = "preview", sha = "3e8b1d2") => `## ✅ Verified — does x\n\nThe checkout flow works end to end on the preview. **Nothing needs your attention.**\n\n<details><summary>Details</summary>\n\nmore\n\n</details>\n\n<sub>\`${sha}\` · ${env} · 0 findings · updated {{UPDATED}}</sub>`;
const META = "<sub>`3e8b1d2` · preview · 0 findings · updated 2026-12-05 08:10 UTC</sub>";
const report = (agg = AGG()) => splice(splice("", "intent", INTENT), "aggregate", agg, { head: HEAD, now: NOW });
const section = (body, name) => { const m = new RegExp(`<!-- verify:section=${name} -->\\n([\\s\\S]*?)\\n<!-- /verify:section=${name} -->`).exec(body); return m ? m[1] : null; };
const detailsOf = (text) => text.slice(text.indexOf("<details><summary>Details</summary>"), text.indexOf("</details>"));
const count = (text, needle) => text.split(needle).length - 1;
const criteria = (region) => parseIntent(region).filter((c) => c.id.startsWith("AC-"));

const CASES = {
  "verdict-first": (t) => {
    const body = report();
    t(body.indexOf("verify:section=aggregate") > -1 && body.indexOf("verify:section=aggregate") < body.indexOf("verify:section=intent"), "the verdict region is rendered before the criteria region");
    const swapped = splice(splice("", "aggregate", AGG(), { head: HEAD, now: NOW }), "intent", INTENT);
    t(swapped.indexOf("verify:section=aggregate") < swapped.indexOf("verify:section=intent"), "the order holds when the verdict was written first");
    const alone = splice("", "intent", INTENT);
    t(alone.includes("verify:section=intent") && !alone.includes("verify:section=aggregate") && !alone.includes("verify:footer"), "criteria written alone render alone, with no footer");
  },
  "footer-last": (t) => {
    const newer = splice(report(), "aggregate", AGG("preview", "4f9c0e3"), { head: "4f9c0e3bbbb", now: new Date("2026-12-05T09:00:00Z") });
    t(newer.trimEnd().endsWith("<!-- verify:footer -->\n<sub>`4f9c0e3` · preview · 0 findings · updated 2026-12-05 09:00 UTC</sub>\n<!-- /verify:footer -->"), "the footer block, holding the metadata line, is the last thing in the report");
    t(newer.includes("verify:history") && newer.indexOf("verify:history") < newer.indexOf("<!-- verify:footer -->"), "the footer comes after Previous runs");
    t(newer.indexOf("<!-- /verify:section=intent -->") < newer.indexOf("<!-- verify:footer -->"), "the footer comes after the criteria");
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
    t(withNote.trimEnd().endsWith(`<!-- verify:footer -->\n${META}\n<!-- /verify:footer -->`) && section(withNote, "aggregate").includes("<sub>Proves AC-1</sub>") && section(withNote, "aggregate").includes("a\n\n\nb"), "another <sub> note stays in the verdict region, and a code block keeps its blank lines");
    t(provenProblems(withBlock("t", withNote), [], { head: HEAD }).length === 0 && browserProblems(withBlock("t", withNote), [], { head: HEAD }).length === 0, "the gates read the commit and environment past another <sub> note");
    const upgraded = splice(legacyForm, "intent", INTENT);
    t(upgraded.trimEnd().endsWith(`<!-- verify:footer -->\n${META}\n<!-- /verify:footer -->`) && count(upgraded, META) === 1, "a report with the line inside the verdict region gains the footer on its next write");
  },
  "grouped-criteria": (t) => {
    const region = intentFromPlan(PLAN);
    const lines = region.split("\n");
    const at = (s) => lines.findIndex((l) => l.includes(s));
    t(lines.includes("| | Criterion | Proven by |"), "the last column is headed Proven by");
    t(lines.includes("| | **A view can be renamed in place** | |") && lines.includes("| | **The new name survives a reload** | |"), "each requirement is a bold group row, cut at its source tag");
    t(at("**A view can be renamed in place**") < at("AC‑1") && at("AC‑1") < at("AC‑2") && at("AC‑2") < at("**The new name survives a reload**") && at("**The new name survives a reload**") < at("AC‑3"), "each group row heads the criteria that cover it, in the brief's order");
    t(at("| | **Guardrails** | |") > at("AC‑3") && at("| | **Guardrails** | |") < at("G‑1"), "guardrails sit under their own group row");
    t(!region.includes("Renaming a folder"), "an out-of-scope item is never a group");
    t(at(PROVEN_BY_LEGEND) > at("G‑1") && at(PROVEN_BY_LEGEND) < at("</details>") && PROVEN_BY_LEGEND.includes("rules/intent.md#step-3"), "a legend line follows the table inside the fold and links to how criteria are written");
    const got = criteria(region).map((c) => [c.id, c.kind, c.target, c.text, c.status]);
    const want = [
      ["AC-1", "ui", "/views", "When the user presses Enter in a name field, the list shall show the new name.", "⬜"],
      ["AC-2", "ui", "/views", "When the user presses Escape while renaming, the list shall keep the old name.", "⬜"],
      ["AC-3", "api", "PUT /api/views/:id", "When a rename is saved, the endpoint shall return 200 with the stored name.", "⬜"],
    ];
    t(JSON.stringify(got) === JSON.stringify(want), `every criterion parses with the same id, kind, target, and text (got ${JSON.stringify(got)})`);
    t(splice("", "intent", region).includes("**Guardrails**"), "the writer accepts the grouped region");
    const loose = intentFromPlan("## Acceptance Criteria\n\n- [ ] AC-1 — one\n- [ ] AC-2 — two\n");
    t(!loose.includes("| | **") && criteria(loose).length === 2, "a brief with no requirements renders its criteria with no group row");
  },
  "groups-survive-marks": (t) => {
    const before = intentFromPlan(PLAN);
    const after = applyMarks(before, { "AC-2": { status: "✅" } });
    const a = before.split("\n"), b = after.split("\n");
    const changed = a.map((l, i) => (l === b[i] ? null : i)).filter((i) => i !== null);
    t(a.length === b.length && changed.length === 2, `only two lines change (changed ${changed.length})`);
    t(changed.every((i) => /<summary>/.test(a[i]) || a[i].includes("AC‑2")), "the changed lines are the summary and the marked row");
    t(b.some((l) => l.startsWith("| ✅&nbsp;AC‑2 |")) && /3 criteria · 1 ✅/.test(after), "the row is ticked and the summary counts it");
    t(["| | **A view can be renamed in place** | |", "| | **The new name survives a reload** | |", "| | **Guardrails** | |", PROVEN_BY_LEGEND].every((l) => b.includes(l)), "every group row and the legend are unchanged");
    t(criteria(after).length === 3 && parseIntent(after).length === 4, "a group row is never read as a criterion or a guardrail");
  },
  "checks-green": (t) => {
    const plain = checksReport(PLAN, RUNS, { head: HEAD });
    const { report: text, intent, verdict } = checksReport(PLAN, RUNS, { head: HEAD, headline: "a saved view can be renamed in place" });
    t(verdict === "✅ Verified" && text.startsWith("## ✅ Verified — a saved view can be renamed in place\n"), "a given headline is used under ✅");
    t(plain.report.startsWith("## ✅ Verified — 3 of 3 criteria proven by recorded test runs\n"), "with no headline the count is the headline");
    t(text.includes("All 3 criteria pass on the branch, and each test fails on the base, so each one catches the change. **Nothing needs your attention.**"), "the result is one sentence, ending with Nothing needs your attention");
    t(!text.includes("> [!"), "a clean pass holds no alert");
    const open = text.slice(0, text.indexOf("<details>"));
    t(open.includes("| | Promise | Proven |") && open.includes("| ✅ | **A view can be renamed in place** | 2 of 2 · AC‑1, AC‑2 |") && open.includes("| ✅ | **The new name survives a reload** | 1 of 1 · AC‑3 |"), "the promise table shows one ✅ row per requirement, above Details");
    t(open.includes("| 🛡️ | Guardrails | 1 declared · G‑1 |"), "the promise table ends with the guardrails row");
    t(intent.includes("| ui:/views · test: fails → passes |") && intent.includes("| api:PUT /api/views/:id · test: fails → passes |"), "each Proven by cell says what the run showed");
    t(criteria(intent).every((c) => c.status === "✅") && criteria(intent)[2].target === "PUT /api/views/:id", "the criteria are ticked and still parse");
    const body = withBlock("## Why\n\ntext", splice(splice("", "intent", intent), "aggregate", text, { head: HEAD, now: NOW }));
    t(checkReport(body).length === 0, `the completeness gate passes (${checkReport(body).join("; ")})`);
    t(provenProblems(body, [], { head: HEAD }).length === 0, `the proven gate passes (${provenProblems(body, [], { head: HEAD }).join("; ")})`);
  },
  "checks-attention": (t) => {
    const runs = { ...RUNS, "AC-1": run("enter", { before: "pass" }), "AC-3": run("stored", { after: "fail" }) };
    const { report: text, intent, verdict } = checksReport(PLAN, runs, { head: HEAD, headline: "a saved view can be renamed in place" });
    t(verdict === "❌ Not verified" && text.startsWith("## ❌ Not verified — 1 of 3 criteria failed their recorded run\n"), "the count headline is kept when the run is not green, whatever headline was given");
    t(!text.includes("Nothing needs your attention"), "a run with open items never says nothing needs attention");
    const alert = text.split("\n").filter((l) => l.startsWith(">"));
    t(alert[0] === "> [!CAUTION]" && alert[1] === "> **Checks need a fix**" && alert[2] === ">", "a failed criterion renders a caution alert naming the failure");
    const bullets = alert.filter((line) => line.startsWith("> - "));
    t(bullets.length === 2 && bullets.every((b) => /^> - \[ \] \*\*[^*]+\*\* \((failed check|blocked|not graded|inconclusive)\) → (fix|needs you): .+/.test(b)), `one checkbox per item, in the rule's shape (${bullets.join(" ")})`);
    t(bullets[0].includes("AC-3 fails on the branch") && bullets[0].includes(CMD("stored")) && bullets[1].includes("AC-1 also passes on the base"), "the failure comes first and names its command; the base-passing test follows");
    const rows = text.split("\n").filter((l) => /^\| (❌|⚠️|✅|⬜|⏭️) \| \*\*/.test(l));
    t(rows.length === 2 && rows[0].startsWith("| ❌ | **The new name survives a reload** | 0 of 1 · AC‑3 fails on the branch |") && rows[1].startsWith("| ⚠️ | **A view can be renamed in place** | 2 of 2 · AC‑1 passes on the base too |"), `the failed promise is listed first, then the ⚠️ one (${rows.join(" ")})`);
    t(intent.includes("api:PUT /api/views/:id · ❌ fails on the branch |") && intent.includes("ui:/views · ⚠️ passes on the base too |"), "the Proven by cells name each deviation");
    const body = withBlock("t", splice(splice("", "intent", intent), "aggregate", text, { head: HEAD, now: NOW }));
    t(provenProblems(body, [], { head: HEAD }).some((p) => p.includes("AC-3")), "the proven gate refuses it, naming the failed criterion");
    const warn = checksReport(PLAN, { ...RUNS, "AC-1": run("enter", { before: "pass" }) }, { head: HEAD, headline: "x" });
    t(warn.verdict === "⚠️ Verified with open items" && warn.report.includes("> [!WARNING]\n> **Verification still needed**") && !warn.report.includes("[!CAUTION]") && !warn.report.startsWith("## ⚠️ Verified with open items — x"), "with only a base-passing test the alert is a warning");
  },
  "checks-details": (t) => {
    const d = detailsOf(checksReport(PLAN, RUNS, { head: HEAD }).report);
    t(d.includes("```sh\nnode scripts/views.test.mjs <case>\n```"), "the words every command shares are printed once");
    t(d.includes("| AC | `<case>` | Base (should fail) | Branch (should pass) | Evidence |\n") && d.includes("| AC‑1 | `enter` | fails | passes | base: exit 1 → head: exit 0 |"), "each row lists only its tail, with no glyph on an expected cell");
    t(count(d, "node scripts/views.test.mjs") === 1, "the shared words are not repeated per row");
    t(!d.includes("Recorded by") && !/[✅❌⚠️⏭️⬜]/u.test(d), "all-script runs show no Recorded by column and no glyph");
    const odd = detailsOf(checksReport(PLAN, { ...RUNS, "AC-1": run("enter", { before: "pass" }), "AC-2": run("escape", { after: "fail" }) }, { head: HEAD }).report);
    t(odd.includes("| AC‑1 | `enter` | ⚠️ passes | passes |") && odd.includes("| AC‑2 | `escape` | fails | ❌ fails |") && odd.includes("| AC‑3 | `stored` | fails | passes |"), "a glyph marks only the deviating cells");
    const hand = detailsOf(checksReport(PLAN, { ...RUNS, "AC-3": { after: "unsatisfiable", evidence: "needs a Windows host", by: "hand" } }, { head: HEAD }).report);
    t(hand.includes("| Evidence | Recorded by |") && hand.includes("| ⏭️ not run | needs a Windows host | hand |") && /\| run \|/.test(hand), "a hand-typed run adds the Recorded by column");
    const quoted = detailsOf(checksReport(PLAN, { "AC-1": run("x", { command: 'pnpm vitest -t "rename on enter"' }), "AC-2": run("x", { command: 'pnpm vitest -t "rename on escape"' }), "AC-3": run("x", { command: 'pnpm vitest -t "stored name"' }) }, { head: HEAD }).report);
    t(quoted.includes("```sh\npnpm vitest -t <case>\n```") && quoted.includes('| AC‑1 | `"rename on enter"` |'), "a shared prefix never ends inside a quoted argument");
    const mixed = detailsOf(checksReport(PLAN, { ...RUNS, "AC-3": run("x", { command: "pytest -k stored" }) }, { head: HEAD }).report);
    t(mixed.includes("| AC | Command | Base (should fail)") && mixed.includes("| AC‑1 | `node scripts/views.test.mjs enter` |") && !mixed.includes("```sh"), "commands with nothing in common are listed whole");
  },
  "docs-match": (t) => {
    const layout = read("../rules/pr-comment.md"), checks = read("../rules/checks-mode.md"), intent = read("../rules/intent.md");
    const tpl = read("../templates/report.md.template"), block = read("../templates/intent-block.md.template");
    t(layout.includes("## Layout: verdict, media, criteria, then the footer") && layout.includes("verify:footer"), "the layout rule orders verdict, media, criteria, then the footer");
    t(!/above the verdict/.test(layout + intent + block) && !layout.includes("criteria, verdict, media"), "no rule or template still puts the criteria above the verdict");
    t(layout.includes("#### <status> <promise> · <k> of <n> criteria"), "the layout rule gives media one heading per promise");
    t(layout.includes("Show up to six screenshots") && !/up to two (screenshot )?thumbnails/.test(layout), "the layout rule shows up to six screenshots, not two");
    t(layout.includes("<sup> · <provenance></sup>") && /Never `<sub>`/.test(layout), "a recording caption carries its provenance in <sup>, never <sub>");
    t(layout.includes("> [!CAUTION]") && layout.includes("> [!WARNING]") && layout.includes("| | Promise | Proven |"), "the layout rule describes the alert and the promise table");
    t(tpl.trimEnd().split("\n").at(-1).startsWith("<sub>`{{HEAD_SHA7}}`") && count(tpl, "<sub>") === 1 && tpl.indexOf("{{MEDIA_STRIP}}") < tpl.indexOf("<details>"), "the report template ends with the metadata line");
    t(block.includes("| | Criterion | Proven by |") && block.includes("| | **Guardrails** | |") && block.includes("**Proven by** reads") && !block.includes("| Proof |"), "the criteria template has the Proven by header, group rows, and the legend");
    t(intent.includes("| | Criterion | Proven by |") && intent.includes("| | **<requirement>** | |"), "the publish step describes the Proven by header and group rows");
    t(checks.includes("--headline") && checks.includes("Base (should fail)") && checks.includes("test: fails → passes"), "the checks rule describes the headline flag, the Details columns, and the Proven by words");
    t(vc.FLAGS.includes("--headline"), "the writer accepts --headline");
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
    t(parseRegions(marked).get("aggregate") === parseRegions(oldBlock).get("aggregate").replace(/\n\n<sub>.*<\/sub>/, "") + "\n\n<sub>`abc1234` · checks-only · 0 findings · updated 2026-11-25 14:00 UTC</sub>", "the old verdict region is kept word for word, its metadata line now last");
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
