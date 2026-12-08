// Build `skipped — existing PR` provenance: the journal's BUILT_BY_THIS_RUN refuses, the timestamp-only
// CREATED_DURING_RUN records the skip flagged user-supplied (references/design.md § Existing PRs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { USER_SUPPLIED_SUFFIX, parse, record, render } from "./state.mjs";

const skip = (provenance) => record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance });

test("AC-1 CREATED_DURING_RUN records the skip, suffixes the reason, and renders a Flag: line", () => {
	const s = skip("CREATED_DURING_RUN");
	assert.equal(s.stages.build.decision, "skipped");
	assert.equal(s.stages.build.reason, `existing PR ${USER_SUPPLIED_SUFFIX}`);
	assert.equal(s.stages.build.flag, "user-supplied");
	const body = render(s);
	assert.match(body, /\*\*Flag:\*\*.*user-supplied/);
	assert.equal(parse(body).stages.build.flag, "user-supplied");
	assert.doesNotMatch(render(skip("NOT_THIS_RUN")), /\*\*Flag:\*\*/);
});

test("AC-2 BUILT_BY_THIS_RUN still refuses while CREATED_DURING_RUN records", () => {
	assert.throws(() => skip("BUILT_BY_THIS_RUN"), /this run's own journal shows it built this exact PR/);
	assert.equal(skip("CREATED_DURING_RUN").stages.build.decision, "skipped");
});
