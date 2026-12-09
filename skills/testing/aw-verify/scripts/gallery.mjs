#!/usr/bin/env node
// gallery.mjs — builds scripts/fixtures/report/README.md: the verify report in every state, written by
// verify-comment.mjs from the brief and the regions beside it, so a reader sees each one as GitHub shows it.
//
//   node gallery.mjs              write the README
//   node gallery.mjs --self-test  exit 1 when the README is stale (L1 G114)

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checksReport, intentFromPlan, splice, checkReport, provenProblems, withBlock, END } from "./verify-comment.mjs";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "report");
const OUT = join(DIR, "README.md");
const PLAN = readFileSync(join(DIR, "plan.md"), "utf8");
const SHA = "3e8b1d2", HEAD = `${SHA}aaaa`;
const NOW = new Date("2026-12-05T08:10:00Z");

// A stand-in for an uploaded asset: the report holds the URL, the gallery shows the drawing beside it.
const ASSET = (n) => `https://github.com/user-attachments/assets/0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;
const SHOTS = { rec: 1, light: 2, dark: 3, esc: 4, err: 5, noerr: 6, reload: 7 };
const url = (name) => ASSET(SHOTS[name]);
const img = (name, alt, ac) => `<img src="${url(name)}" width="420" alt="${alt} · ${ac} · ${SHA}">`;

const cmd = (c) => `pnpm vitest run views -t ${c}`;
const run = (c, over = {}) => ({ command: cmd(c), before: "fail", after: "pass", evidence: "1 failed → 1 passed", by: "run", ...over });
const RUNS = { "AC-1": run("enter"), "AC-2": run("escape"), "AC-3": run("empty"), "AC-4": run("stored"), "AC-5": run("reload") };
const HEADLINE = "a saved view can be renamed in place";

const SEEN = "seen in the browser", TRACE = "read from its trace";
const browserIntent = (statuses, proofs) => intentFromPlan(PLAN, { statuses, proofs });
const details = (probes) => `<details><summary>Details</summary>

**How I tested it.** On the PR preview, signed in as the test user, with three saved views. I renamed one, cancelled a rename, saved an empty name, then reloaded.

**Tried to break it** · ${probes}
- A 300-character name → saved, and the row truncates with an ellipsis.
- Two tabs renaming the same view → the last save wins and both tabs show it after a reload.
- Enter pressed twice quickly → one request.

**Telemetry** · consistent
- Rename: \`PUT /api/views/:id\` 200 → views-service \`UPDATE\` (21 ms) → postgres (4 ms)

Re-run: \`/aw-verify run preview\`

</details>`;

const BROWSER_GREEN = `## ✅ Verified — ${HEADLINE}

Renaming a view saves on Enter, cancels on Escape, refuses an empty name, and survives a reload. **Nothing needs your attention.**

▶️ ✅ <b>The whole flow: rename a view, then reload</b> → the new name stays <sup> · AC-1,AC-5 · ${SHA}</sup>

${url("rec")}

#### ✅ A view can be renamed in place · 3 of 3 criteria

| ✅ Enter → the new name shows (light) | ✅ Enter → the new name shows (dark) |
| :---: | :---: |
| ${img("light", "The list shows the new name, light theme", "AC-1")} | ${img("dark", "The list shows the new name, dark theme", "AC-1")} |

| ✅ Escape → the old name is kept | ✅ Empty name → an inline error |
| :---: | :---: |
| ${img("esc", "The row shows the old name again and no request was sent", "AC-2")} | ${img("err", "The field shows Name cannot be empty and the old name stays", "AC-3")} |

#### ✅ The new name survives a reload · 2 of 2 criteria

| ✅ Reload → the new name is still there |
| :---: |
| ${img("reload", "After a reload the list still shows the new name", "AC-5")} |

*Not pictured: the saved name the API returns. Its trace proves it.*

${details("3 probes, nothing broke")}

<sub>\`${SHA}\` · preview · 0 findings · updated {{UPDATED}}</sub>`;

const BROWSER_FAILED = `## ❌ Not verified — ${HEADLINE}

Renaming a view saves on Enter, cancels on Escape, and survives a reload, but an empty name is saved.

> [!CAUTION]
> **Checks need a fix**
>
> - [ ] **Saving an empty name stores a view with no name** (failed check) → fix: reject an empty name in the field and in \`PUT /api/views/:id\`

▶️ ❌ <b>Save an empty name</b> → the view loses its name <sup> · AC-3 · ${SHA}</sup>

${url("rec")}

#### ❌ A view can be renamed in place · 2 of 3 criteria

| ❌ Empty name → saved, no error | ✅ Escape → the old name is kept |
| :---: | :---: |
| ${img("noerr", "The field is empty, no error shows, and the row has no name", "AC-3")} | ${img("esc", "The row shows the old name again and no request was sent", "AC-2")} |

| ✅ Enter → the new name shows (light) | ✅ Enter → the new name shows (dark) |
| :---: | :---: |
| ${img("light", "The list shows the new name, light theme", "AC-1")} | ${img("dark", "The list shows the new name, dark theme", "AC-1")} |

#### ✅ The new name survives a reload · 2 of 2 criteria

| ✅ Reload → the new name is still there |
| :---: |
| ${img("reload", "After a reload the list still shows the new name", "AC-5")} |

*Not pictured: the saved name the API returns. Its trace proves it.*

${details("3 probes, nothing broke")}

<sub>\`${SHA}\` · preview · 1 finding · updated {{UPDATED}}</sub>`;

const write = (intent, aggregate, existing = "", opts = {}) => splice(splice(existing, "intent", intent), "aggregate", aggregate, { head: HEAD, now: NOW, ...opts });
const checks = (runs, opts = {}) => { const r = checksReport(PLAN, runs, { head: HEAD, ...opts }); return write(r.intent, r.report); };
const allSeen = { "AC-1": SEEN, "AC-2": SEEN, "AC-3": SEEN, "AC-4": TRACE, "AC-5": SEEN };
const pass = Object.fromEntries(Object.keys(RUNS).map((id) => [id, "pass"]));

// Gallery order: [anchor name, title, what it shows, the report]. Each report is what the script writes.
const STATES = [
  ["criteria-only", "Criteria published, nothing run yet", "`/aw` opened the PR and published the brief's criteria; no run has reported, so there is no verdict and no footer.",
    () => splice("", "intent", intentFromPlan(PLAN))],
  ["checks-green", "Checks only, all green", "Every criterion's test passes on the branch and fails on the base. `--headline` names what the change does.",
    () => checks(RUNS, { headline: HEADLINE })],
  ["checks-warning", "Checks only, a test that does not show the change", "AC-2's test also passes on the base, so it proves nothing about the change: the verdict is capped at ⚠️ and the count replaces the headline.",
    () => checks({ ...RUNS, "AC-2": run("escape", { before: "pass", evidence: "1 passed → 1 passed" }) }, { headline: HEADLINE })],
  ["checks-failed", "Checks only, a failed criterion", "AC-4 fails on the branch and AC-2 passes on the base too. The failed promise sorts first, and the merge gate refuses this report.",
    () => checks({ ...RUNS, "AC-2": run("escape", { before: "pass", evidence: "1 passed → 1 passed" }), "AC-4": run("stored", { after: "fail", evidence: "1 failed → 1 failed" }) })],
  ["checks-blocked", "Checks only, a criterion with no run", "AC-5 has no recorded run, so the report is ⛔ Blocked until one is recorded.",
    () => checks(Object.fromEntries(Object.entries(RUNS).filter(([id]) => id !== "AC-5")))],
  ["checks-hand", "Checks only, a run typed by hand", "AC-4 cannot run on this machine and was recorded by hand, so **Details** gains the `Recorded by` column and a person is asked to confirm it.",
    () => checks({ ...RUNS, "AC-4": { after: "unsatisfiable", evidence: "needs the staging database", by: "hand" } })],
  ["checks-ui-skipped", "Checks only on a UI diff", "The diff touches a UI file and browser verification was skipped on a named opt-out: the reason is shown and the verdict is capped at ⚠️.",
    () => checks(RUNS, { uiDiff: true, skipReason: "the path rule says checks" })],
  ["browser-green", "Browser run with media, all green", "No promise table: the whole-flow recording leads, then each promise heads its own screenshots. Asset URLs are stand-ins here, drawn beside this file.",
    () => write(browserIntent(pass, allSeen), BROWSER_GREEN)],
  ["browser-failed", "Browser run with media, a failed criterion", "The failed promise and its evidence come first, under the caution alert.",
    () => write(browserIntent({ ...pass, "AC-3": "fail" }, allSeen), BROWSER_FAILED)],
  ["stale", "The PR head moved after the run", "A later write on a newer head leaves the verdict open and adds one line saying which commit was tested.",
    () => splice(checks(RUNS, { headline: HEADLINE }), "intent", null, { head: "9c41f07bbbb", now: NOW, marks: {} })],
  ["rerun", "A second run replaced the first", "The failed run is replaced by a green one; the replaced run is listed under **Previous runs**, above the footer.",
    () => { const second = checksReport(PLAN, RUNS, { head: "9c41f07bbbb", headline: HEADLINE }); return write(second.intent, second.report, checks({ ...RUNS, "AC-4": run("stored", { after: "fail", evidence: "1 failed → 1 failed" }) }), { head: "9c41f07bbbb", now: new Date("2026-12-05T09:30:00Z") }); }],
];

const anchor = (title) => title.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");
// What GitHub shows on a PR, with each stand-in asset URL swapped for its drawing.
const shown = (report) => {
  let out = report;
  for (const [name, n] of Object.entries(SHOTS)) out = out.replaceAll(name === "rec" ? `\n${ASSET(n)}\n` : ASSET(n), name === "rec" ? `\n<img src="shots/rec.svg" width="420" alt="Stand-in for the recording's player">\n` : `shots/${name}.svg`);
  return out;
};

export function build() {
  const parts = [
    "<!-- Generated by skills/testing/aw-verify/scripts/gallery.mjs — edit the script or plan.md, then rerun it. -->",
    "",
    "# Verify report gallery",
    "",
    "The verify report a PR description carries, in every state, written by [`verify-comment.mjs`](../../verify-comment.mjs) from the brief in [`plan.md`](plan.md).",
    "The layout contract is [`rules/pr-comment.md`](../../../rules/pr-comment.md); the checks-only body is [`rules/checks-mode.md`](../../../rules/checks-mode.md).",
    "",
    "## Changing a state",
    "",
    "1. Edit [`gallery.mjs`](../../gallery.mjs) (the runs or the browser regions) or [`plan.md`](plan.md) (the criteria).",
    "2. Rebuild this file: `node skills/testing/aw-verify/scripts/gallery.mjs`; L1 `G114` runs its `--self-test`, which fails on a stale README.",
    "",
    "## States",
    "",
    ...STATES.map(([, title]) => `- [${title}](#${anchor(title)})`),
    "",
  ];
  for (const [name, title, what, make] of STATES) {
    const report = `${make().trimEnd()}\n${END}`;
    const body = withBlock("", report);
    const gates = name === "criteria-only" ? "no report yet" : [
      `\`--check\`: ${checkReport(body).length ? "refuses" : "passes"}`,
      `\`--proven\`: ${provenProblems(body, [], { head: name === "stale" ? "9c41f07bbbb" : report.includes("`9c41f07`") ? "9c41f07bbbb" : HEAD }).length ? "refuses" : "passes"}`,
    ].join(" · ");
    parts.push(`## ${title}`, "", what, "", `Gates: ${gates}`, "", "> [!NOTE]", "> Rendered as GitHub shows it in a PR description; everything between the two rules is the report.", "", "---", "", shown(report), "", "---", "", "<details>", "<summary>Markdown source</summary>", "", "`````markdown", report, "`````", "", "</details>", "");
  }
  return parts.join("\n");
}

if (process.argv[2] === "--self-test") {
  const ok = readFileSync(OUT, "utf8") === build();
  console.log(ok ? "gallery self-test: 1 passed, 0 failed" : "FAIL the gallery README is stale (run node gallery.mjs)");
  process.exit(ok ? 0 : 1);
}
writeFileSync(OUT, build());
console.log(`wrote ${OUT}`);
