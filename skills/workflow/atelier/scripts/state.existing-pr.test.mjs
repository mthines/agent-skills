// Build `skipped — existing PR` provenance: BUILT_BY_THIS_RUN and CREATED_DURING_RUN refuse, and
// HANDED_IN_AFTER_START (the PR `/atelier <pr-url>` handed in) records the skip flagged user-supplied
// (references/design.md § Existing PRs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { USER_SUPPLIED_SUFFIX, findAwPlan, parse, record, render } from "./state.mjs";

const skip = (provenance, awPlan = null) => record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance, awPlan });

test("AC-1 HANDED_IN_AFTER_START records the skip, suffixes the reason, and renders a Flag: line", () => {
	const s = skip("HANDED_IN_AFTER_START");
	assert.equal(s.stages.build.decision, "skipped");
	assert.equal(s.stages.build.reason, `existing PR ${USER_SUPPLIED_SUFFIX}`);
	assert.equal(s.stages.build.flag, "user-supplied");
	const body = render(s);
	assert.match(body, /\*\*Flag:\*\*.*user-supplied/);
	assert.equal(parse(body).stages.build.flag, "user-supplied");
	assert.doesNotMatch(render(skip("NOT_THIS_RUN")), /\*\*Flag:\*\*/);
});

test("AC-2 BUILT_BY_THIS_RUN and CREATED_DURING_RUN refuse while HANDED_IN_AFTER_START records", () => {
	assert.throws(() => skip("BUILT_BY_THIS_RUN"), /this run's own journal shows it built this exact PR/);
	assert.throws(() => skip("CREATED_DURING_RUN"), /this PR was created after this run started.*Needs you: if you opened <pr> yourself, run \/atelier <pr-url> to hand it in.*never re-run it on your own/);
	assert.equal(skip("HANDED_IN_AFTER_START").stages.build.decision, "skipped");
});

test("AC-3 HANDED_IN_AFTER_START with aw's brief on disk refuses toward aw continue; without one it records flagged", () => {
	assert.throws(() => skip("HANDED_IN_AFTER_START", "/w/.agent/feat/intent.md"), /aw left a brief for this branch at \/w\/\.agent\/feat\/intent\.md.*Skill\("aw", "continue --defer-review-to-ready"\)/);
	assert.equal(skip("HANDED_IN_AFTER_START").stages.build.flag, "user-supplied");
});

test("AC-4 findAwPlan finds .agent/<branch>/intent.md in a listed worktree and returns null otherwise", () => {
	const plan = join("/b", ".agent", "feat", "intent.md");
	assert.equal(findAwPlan("worktree /a\nHEAD x\n\nworktree /b\nHEAD y\n", "feat", (p) => p === plan), plan);
	assert.equal(findAwPlan("worktree /a\n", "feat", () => false), null);
	assert.equal(findAwPlan("worktree /a\n", null, () => true), null);
});
