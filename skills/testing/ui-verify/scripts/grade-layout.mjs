#!/usr/bin/env node
// grade-layout.mjs — turn layout-check-probe.js results into findings with fixed severities.
//
// WHY THIS EXISTS
// rules/layout-check.md measures (navigate, resize, collect); this script judges, so two runs
// over the same probe output always produce the same findings and no agent decides mid-run
// whether an overlap "counts". Unlike the adversarial pass and the motion profile, these
// findings ARE meant to cap the verdict — see rules/layout-check.md § The check caps the
// verdict and SKILL.md's hard rules. This script never decides that part; it only grades.
//
// INPUT: results.jsonl — one line per (spec, viewport) the layout check ran, each the probe's
// `collect()` output plus `id`, `spec`, `viewport`, `width`, and (when captured) `screenshot`.
//
// OUTPUT: a `layout:` YAML block on stdout. EXIT: 0 graded, 2 error.
//
// Usage:
//   node grade-layout.mjs <results.jsonl>
//   node grade-layout.mjs --self-test

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Severity is fixed, never computed per-repo: Mads's rule is that overlapping, clipped, or
// overflowing content is broken, full stop — there is no "minor overlap". Every kind here is
// `high`, which report.md's verdict table already caps at ❌ when open — this file adds no new
// verdict logic, it only names the kind so the existing severity table applies.
export const SEVERITY = { overlap: "high", clipped: "high", overflow: "high" };

function kindLabel(type) {
  if (type === "overlap") return "overlap";
  if (type === "clipped") return "clipped";
  if (type === "overflow") return "overflow";
  return type;
}

function describeFinding(row, f, n) {
  const base = { id: `L-${n}`, spec: row.spec, viewport: row.viewport, width: row.width, kind: kindLabel(f.type), severity: SEVERITY[f.type] || "high" };
  if (f.type === "overlap") {
    return {
      ...base,
      expected: "no two pieces of visible text occupy the same space",
      actual: `"${f.a.text}" (${f.a.selector}) overlaps "${f.b.text}" (${f.b.selector}) — ${Math.round(f.ratio * 100)}% of the smaller element's area`,
    };
  }
  if (f.type === "clipped") {
    return {
      ...base,
      expected: "clipped text exposes its full meaning some other way (title, aria-label, or a tooltip)",
      actual: `"${f.text}" is truncated in ${f.selector} with no fallback`,
    };
  }
  return {
    ...base,
    expected: `the page fits within ${row.width}px with no horizontal scroll`,
    actual: f.kind === "document" ? `document scrollWidth ${f.scrollWidth}px > clientWidth ${f.clientWidth}px` : `${f.selector} scrollWidth ${f.scrollWidth}px > clientWidth ${f.clientWidth}px`,
  };
}

// One problem seen in many states (every step of a spec, every spec on the page) is one finding, counted.
const sameProblem = (row, f) => JSON.stringify([row.viewport, f.type, f.kind, f.selector, f.text, f.a?.selector, f.a?.text, f.b?.selector, f.b?.text]);

export function grade(rows) {
  const findings = [];
  const passed = [];
  const seen = new Map();
  let n = 0;
  for (const row of rows) {
    if (!row.findings || row.findings.length === 0) {
      passed.push({ id: row.id, spec: row.spec, viewport: row.viewport, width: row.width });
      continue;
    }
    for (const f of row.findings) {
      const key = sameProblem(row, f);
      if (seen.has(key)) { seen.get(key).states++; continue; }
      const d = { ...describeFinding(row, f, ++n), states: 1 };
      seen.set(key, d);
      findings.push(d);
    }
  }
  for (const d of findings) if (d.states > 1) d.actual += ` (in ${d.states} states)`;
  return { findings, passed };
}

function render({ findings, passed }, viewportsChecked) {
  const lines = [
    "layout:",
    "  status: ran",
    `  viewports_checked: [${viewportsChecked.join(", ")}]`,
    "  findings:",
    ...(findings.length
      ? findings.map((f) => `    - { id: ${f.id}, spec: ${f.spec}, viewport: ${f.viewport}, kind: ${f.kind}, severity: ${f.severity}, expected: ${JSON.stringify(f.expected)}, actual: ${JSON.stringify(f.actual)} }`)
      : ["    []"]),
    "  passed:",
    ...(passed.length ? passed.map((p) => `    - { id: ${p.id}, spec: ${p.spec}, viewport: ${p.viewport} }`) : ["    []"]),
  ];
  return lines.join("\n");
}

const parseJsonl = (text) => text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

function selfTest() {
  const fixture = fileURLToPath(new URL("./fixtures/layout-results.jsonl", import.meta.url));
  const rows = parseJsonl(readFileSync(fixture, "utf8"));
  const { findings, passed } = grade(rows);
  const kindsFor = (spec) => findings.filter((f) => f.spec === spec).map((f) => f.kind).sort().join(",");
  const sevFor = (spec) => findings.filter((f) => f.spec === spec).map((f) => f.severity).sort().join(",");
  const checks = [
    // The #30955 shape: a "Managed agent" tag overlapping the agent name in a breadcrumb.
    ["breadcrumb tag-over-name is an overlap finding", kindsFor("Spec-breadcrumb-bug"), "overlap"],
    ["an overlap finding is always high severity, never low", sevFor("Spec-breadcrumb-bug"), "high"],
    ["the fixed breadcrumb (no overlap) is clean", kindsFor("Spec-breadcrumb-fixed"), ""],
    ["a tooltip excluded by the probe itself never reaches grading as a finding", kindsFor("Spec-tooltip"), ""],
    ["horizontal overflow at a narrow width is a finding", kindsFor("Spec-nav-overflow"), "overflow"],
    ["clipped text with no title/aria-label fallback is a finding", kindsFor("Spec-clipped"), "clipped"],
    ["clipped text with a title fallback is clean", kindsFor("Spec-clipped-with-title"), ""],
    ["every clean (spec, viewport) pair is counted as passed, not just omitted", String(passed.length), "4"],
  ];
  {
    const f = { type: "overlap", ratio: 1, a: { text: "Saved views", selector: "p" }, b: { text: "Show details", selector: "button.fab" } };
    const g = grade([1, 2, 3].map((i) => ({ id: `s${i}`, spec: `Spec-${i}`, viewport: "mobile", width: 375, findings: [f] })).concat([{ id: "d", spec: "Spec-1", viewport: "desktop", width: 1280, findings: [f] }]));
    checks.push(["one overlap seen in three states is one finding, counted", `${g.findings.length}:${g.findings[0].states}`, "2:3"]);
    checks.push(["✗ the same overlap at another viewport stays its own finding", g.findings[1].viewport, "desktop"]);
  }
  let failed = 0;
  for (const [name, got, want] of checks) {
    if (got !== want) { failed++; console.error(`FAIL ${name}: want "${want}", got "${got}"`); }
  }
  console.log(failed ? `SELF-TEST ${failed} FAILED` : `SELF-TEST ${checks.length}/${checks.length} PASS`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes("--self-test")) selfTest();
  else {
    try {
      if (!argv[0]) throw new Error("usage: grade-layout.mjs <results.jsonl> | --self-test");
      const rows = parseJsonl(readFileSync(argv[0], "utf8"));
      const viewportsChecked = [...new Set(rows.map((r) => r.viewport))];
      console.log(render(grade(rows), viewportsChecked));
    } catch (err) {
      console.error(`grade-layout: ${err.message}`);
      process.exit(2);
    }
  }
}
