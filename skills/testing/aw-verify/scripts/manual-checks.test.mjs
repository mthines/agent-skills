import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splice, parseRegions, checksReport, provenProblems, withBlock } from "./verify-comment.mjs";
import { parse, record, render, refreshComment, next } from "../../../workflow/atelier/scripts/state.mjs";

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), "manual-checks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  const commit = (file, text) => {
    writeFileSync(join(cwd, file), text);
    git("add", file);
    git("commit", "-qm", "fixture", "--no-gpg-sign");
    return git("rev-parse", "HEAD");
  };
  return { cwd, git, commit, head: commit("feature.js", "old\n") };
}

test("refresh preserves manual checks, resets changes, and ignores generated ticks", (t) => {
  const repo = repository(t);
  const task = '## Verification\n\n> - [ ] Verify the feature. <!-- manual-check:v1 {"paths":["feature.js"]} -->';
  const publish = (old, text = task, head = repo.head) => splice(old, "aggregate", text, { head, cwd: repo.cwd });
  const first = publish("");
  const checked = first.replace("[ ]", "[x]");
  assert.match(publish(checked), /\[x\] Verify the feature/);
  assert.doesNotMatch(publish(first, task.replace("[ ]", "[x]")), /\[x\]/);
  assert.doesNotMatch(publish(checked, task.replace("feature.", "new feature.")), /\[x\]/);
  const unrelated = repo.commit("notes.md", "unrelated\n");
  assert.match(publish(checked, task, unrelated), /\[x\] Verify the feature/);
  const changed = repo.commit("feature.js", "changed\n");
  assert.doesNotMatch(publish(checked, task, changed), /\[x\]/);
  assert.doesNotMatch(publish(checked, task, "f".repeat(40)), /\[x\]/);
  assert.doesNotMatch(publish(checked, `${task}\n${task}`), /\[x\]/);
  const fenced = '```markdown\n- [x] Example only\n```';
  assert.equal(parseRegions(publish("", fenced)).get("aggregate"), fenced);
});

const plan = "## Acceptance Criteria\n\n- [ ] AC-1 — The feature works.\n";

test("handoff uses a note for human verification but retains failed and missing evidence warnings", () => {
  const skipped = checksReport(plan, { "AC-1": { after: "unsatisfiable", by: "run" } });
  assert.match(skipped.report, /> \[!NOTE\]/);
  assert.match(skipped.report, /> - \[ \] .*AC-1/);
  assert.equal(skipped.verdict, "⚠️ Verified with open items");
  assert.match(checksReport(plan, { "AC-1": { after: "fail", by: "run" } }).report, /> \[!CAUTION\]/);
  assert.match(checksReport(plan, {}).report, /> \[!WARNING\]/);
  const state = record(null, { stage: "build", decision: "hold", kind: "needs-decision", head: "abcdef1", reason: "Approve verification in the test environment" });
  assert.match(render(state), /> \[!NOTE\]/);
  assert.match(render(state), /Build & review needs your input/);
  assert.match(render(state), /cards\/input-pending-pending-pending-light\.png/);
  assert.doesNotMatch(render(state), /cards\/[a-z-]*-hold-/);
  assert.match(render(record(null, { stage: "build", decision: "failed", head: "abcdef1", reason: "Test failed" })), /> \[!CAUTION\]/);
  assert.match(render(record(null, { stage: "build", decision: "refuse", head: "abcdef1", reason: "Missing contract" })), /> \[!CAUTION\]/);
});

test("proof remains unchanged when manual checks are checked and refreshed", (t) => {
  const repo = repository(t);
  const state = record(null, { stage: "build", decision: "hold", kind: "needs-review", head: repo.head, reason: "Review the verification evidence" });
  const fresh = render(state);
  const saved = refreshComment("", fresh, { cwd: repo.cwd }).replace("[ ]", "[x]");
  const refreshed = refreshComment(saved, fresh, { cwd: repo.cwd });
  assert.match(refreshed, /\[x\]/);
  assert.deepEqual(parse(refreshed), state);
  assert.equal(next(parse(refreshed), repo.head), next(state, repo.head));
  const changed = repo.commit("feature.js", "new version\n");
  assert.doesNotMatch(refreshComment(saved, render({ ...state, stages: { build: { ...state.stages.build, sha: changed } } }), { cwd: repo.cwd }), /\[x\]/);
  const report = checksReport(plan, { "AC-1": { after: "fail", by: "run" } }, { head: repo.head });
  const block = splice(splice("", "intent", report.intent), "aggregate", report.report, { head: repo.head, cwd: repo.cwd });
  const checked = block.replaceAll("[ ]", "[x]");
  const again = splice(checked, "aggregate", report.report, { head: repo.head, cwd: repo.cwd });
  assert.match(again, /\[x\]/);
  assert.deepEqual(provenProblems(withBlock("", again), [], { head: repo.head }), provenProblems(withBlock("", block), [], { head: repo.head }));
  assert.ok(provenProblems(withBlock("", again), [], { head: repo.head }).length > 0);
});
