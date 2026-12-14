import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReviewPacket } from "./review-packet.mjs";
import { finalizeReview } from "./finalize.mjs";
import { validate as validateBody } from "../../../scripts/validate-report-shape.mjs";

test("blind packet withholds the author's goals but retains the diff and shared intent parsing", () => {
  const body = "Author's private framing.\n<!-- intent:v1 -->\nDone when: users can export.\n- AC-1 [api:GET /export] Returns CSV — proof: api\n<!-- /intent -->";
  const packet = buildReviewPacket({ title: "Export goal", body, files: [
    { filename: "export.ts", patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 },
  ] });
  assert.ok(packet.text.includes("+new"));
  for (const hidden of ["Export goal", "private framing", "Done when:", "AC-1"]) assert.ok(!packet.text.includes(hidden), hidden);
  assert.equal(packet.intentContext.body, body);
  assert.equal(packet.intentContext.intent.done, "users can export.");
  assert.equal(packet.intentContext.intent.criteria[0].id, "AC-1");
  assert.deepEqual(packet.intentContext.intent.problems, []);
  assert.equal(buildReviewPacket({ files: [] }).intentContext.intent.done, undefined);
  assert.ok(buildReviewPacket({ body: "<!-- intent:v1 -->\nDone when: broken", files: [] }).intentContext.intent.problems.length);
  // Agent0 installs agents at its root and flattens skills by name.
  const installed = mkdtempSync(join(tmpdir(), "intent-installed-"));
  try {
    mkdirSync(join(installed, "pr-reviewer/scripts"), { recursive: true });
    mkdirSync(join(installed, "skills/intent/scripts"), { recursive: true });
    copyFileSync(new URL("./review-packet.mjs", import.meta.url), join(installed, "pr-reviewer/scripts/review-packet.mjs"));
    copyFileSync(new URL("../../../skills/workflow/intent/scripts/intent.mjs", import.meta.url), join(installed, "skills/intent/scripts/intent.mjs"));
    const loaded = spawnSync(process.execPath, ["--input-type=module", "-e",
      `const {buildReviewPacket} = await import(${JSON.stringify(join(installed, "pr-reviewer/scripts/review-packet.mjs"))}); console.log(JSON.stringify(buildReviewPacket(${JSON.stringify({ body, files: [] })}).intentContext.intent));`], { encoding: "utf8" });
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.equal(JSON.parse(loaded.stdout).criteria[0].id, "AC-1");
  } finally { rmSync(installed, { recursive: true, force: true }); }
});

test("intent assessments survive finalize and render separately from blind findings", () => {
  const intentReview = {
    derived: "Exports become available to admins. Empty exports keep their header.",
    criteria: ["Admins receive CSV.", "Non-admins receive 403.", "Empty exports retain headers."],
    comparison: "The stated intent also promises audit events; the diff does not emit them.",
    assessments: [
      { id: "AC-1", criterion: "CSV output", status: "met", evidence: "export.ts:12 returns CSV." },
      { id: "AC-2", criterion: "Audit event", status: "not met", evidence: "export.ts:19 returns without emitting an event." },
      { id: "AC-3", criterion: "Design approves copy", status: "unverifiable", evidence: "No approval in the cached evidence." },
    ],
  };
  const result = finalizeReview({ context: { headSha: "abc1234", mode: "full", deltaLines: 2 }, judgments: {
    summary: "Exports CSV.", candidates: [], gates: {}, threads: [], lenses: {}, intent_review: intentReview,
  } });
  assert.deepEqual(result.payload.INTENT_REVIEW, { ...intentReview, has_findings: false });
  const fixture = JSON.parse(readFileSync(new URL("../../../scripts/eval/fixtures/report-body/deep.json", import.meta.url), "utf8"));
  const render = (review) => spawnSync(process.execPath, [new URL("./render-report.mjs", import.meta.url).pathname], {
    input: JSON.stringify({ ...fixture, INTENT_REVIEW: review }), encoding: "utf8",
  });
  const rendered = render(result.payload.INTENT_REVIEW);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.equal(validateBody(rendered.stdout).ok, true);
  for (const text of ["Intent and acceptance criteria", intentReview.derived, "AC-1", "not met", "unverifiable", "audit events"]) assert.ok(rendered.stdout.includes(text), text);
  const details = rendered.stdout.indexOf("<summary>Review details");
  assert.ok(rendered.stdout.indexOf("### Intent and acceptance criteria") > details);
  assert.ok(rendered.stdout.indexOf(intentReview.derived) > details);
  assert.ok(rendered.stdout.indexOf("| Criterion |") > details);
  assert.ok(rendered.stdout.slice(0, details).includes("Code review · ⚠️ Intent"));
  assert.equal(validateBody("✅ Prior feedback · ✅ Self-review · ✅ Code review · ➖ Intent\n").kind, "report-unmarked");
  const met = intentReview.assessments.slice(0, 1);
  for (const [assessments, has_findings, status] of [
    [met, false, "✅"],
    [[intentReview.assessments[2]], false, "➖"],
    [[], false, "➖"],
    [met, true, "⚠️"],
  ]) {
    const output = render({ ...intentReview, assessments, has_findings });
    assert.equal(output.status, 0, output.stderr);
    assert.ok(output.stdout.slice(0, output.stdout.indexOf("<summary>Review details")).includes(`Code review · ${status} Intent`));
  }
  for (const verdict of ["confirmed", "contradicted"]) {
    const candidate = {
      finder: "intent", defect_class: "intent-mismatch", path: "export.ts", line: 1,
      claim: "Scope differs", bad_outcome: "Some promised callers cannot export", evidence: ["export.ts:1"], verify_by: "Read handler",
      verdict, R: 100, A: 100, Ac: 100, severity: "medium", prefix: "issue", blocking: false,
      title: "Export scope differs", body: "The handler restricts export to admins.", materiality: true,
    };
    const finalized = finalizeReview({
      context: { headSha: "abc1234", mode: "full", deltaLines: 1, files: [{ filename: "export.ts", patch: "@@ -1 +1 @@\n-old\n+new" }] },
      judgments: { summary: "Exports CSV.", candidates: [candidate], gates: {}, threads: [], lenses: {}, intent_review: { ...intentReview, assessments: met } },
    });
    assert.equal(finalized.payload.INTENT_REVIEW.has_findings, verdict === "confirmed");
    const output = render(finalized.payload.INTENT_REVIEW);
    assert.equal(output.status, 0, output.stderr);
    assert.ok(output.stdout.includes(`Code review · ${verdict === "confirmed" ? "⚠️" : "✅"} Intent`));
  }
  const absent = render({ ...intentReview, comparison: "No existing intent; author, please correct this derived intent.", assessments: [] });
  assert.equal(absent.status, 0, absent.stderr);
  assert.ok(absent.stdout.includes("please correct"));
  for (const invalid of [
    { ...intentReview, has_findings: "yes" },
    { ...intentReview, criteria: ["One outcome only."] },
    { ...intentReview, assessments: [{ ...intentReview.assessments[0], status: "passed" }] },
    { ...intentReview, assessments: [{ ...intentReview.assessments[0], evidence: "" }] },
  ]) {
    const rejected = render(invalid);
    assert.notEqual(rejected.status, 0);
    assert.equal(rejected.stdout, "");
  }
});
