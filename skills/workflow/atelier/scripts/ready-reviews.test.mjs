import assert from "node:assert/strict";
import test from "node:test";
import { loadSchema, validate } from "./config.mjs";
import { companionDecision } from "./lib.mjs";
import { matchReviews, pullEndpoint, snapshot, standingPersonApproval } from "./ready-reviews.mjs";

const sources = [{ login: "one[bot]", contains: "**Findings (" }, { login: "two" }];
const review = (id, login, extra = {}) => ({ id, user: { login }, commit_id: "head", state: "COMMENTED", body: "**Findings (0)**", ...extra });

test("every source must submit a matching review for this head", () => {
	const reviews = [review(1, "one"), review(2, "one[bot]", { body: "started" }), review(3, "one[bot]", { commit_id: "old" }),
		review(4, "one[bot]", { state: "DISMISSED" }), review(5, "TWO", { state: "CHANGES_REQUESTED" })];
	const incomplete = matchReviews(sources, reviews, "head");
	assert.deepEqual(incomplete.pending, ["one[bot]"]);
	assert.equal(incomplete.ids, "5");
	reviews.push(review(10, "ONE[bot]"), review(7, "two", { state: "APPROVED" }));
	const complete = matchReviews(sources, reviews, "head");
	assert.deepEqual(complete.pending, []);
	assert.equal(complete.ids, "5,7,10");
	assert.deepEqual(matchReviews(sources, reviews, "next").pending, ["one[bot]", "two"]);
});

test("Ready reviews what Build deferred", () => {
	const errors = ready => validate(loadSchema(), { version: 1, stages: { ready } });
	assert.deepEqual(errors({ build_review: "defer" }), []);
	assert.ok(errors({ review_sources: [] }).length);
	const receipt = "AW RUN COMPLETE — Lite\nDegraded: review-loop deferred to external Ready review";
	assert.equal(companionDecision(receipt).decision, "proceed");
	assert.equal(companionDecision(receipt + "; aw-verify skipped").decision, "hold");
	assert.equal(companionDecision("AW RUN COMPLETE\nDegraded: review-loop skipped").decision, "proceed");
});

test("a repository named pull keeps its name in the REST endpoint", () => {
	assert.equal(pullEndpoint({ url: "https://github.com/acme/pull/pull/42", number: 42 }), "repos/acme/pull/pulls/42");
});

test("an unrelated checkout applies the PR head's configured review sources", async () => {
	const pr = "https://github.com/acme/pull/pull/42";
	const head = "a".repeat(40);
	const read = args => {
		if (args[0] === "pr") return { url: pr, number: 42, headRefOid: head };
		if (args[1] === "graphql") {
			assert.ok(args.includes("repo=pull"));
			assert.ok(args.includes("path=" + head + ":.agents/aw/atelier.yml"));
			return { data: { repository: { commit: { oid: head }, config: { text: "version: 1\nstages:\n  ready:\n    review_sources:\n      - login: external\n", isTruncated: false } } } };
		}
		if (args.includes("--paginate")) return [[]];
		return { head: { sha: head }, draft: false };
	};
	const result = await snapshot({ pr, head, repoDir: "/unrelated" }, read);
	assert.deepEqual(result.pending, ["external"]);
});

test("an edited body invalidates the receipt for the same submitted review", () => {
	const source = [{ login: "one[bot]" }];
	const reviewBefore = review(7, "one[bot]");
	const before = matchReviews(source, [reviewBefore], "head");
	const after = matchReviews(source, [{ ...reviewBefore, body: "Additional body-only finding" }], "head");
	assert.equal(before.ids, after.ids);
	assert.notEqual(before.receipt, after.receipt);
	assert.equal(before.receipt, matchReviews(source, [reviewBefore], "head").receipt);
});

test("a person's standing approval waives reviewers that have not reached the head", async () => {
	const pr = "https://github.com/acme/app/pull/42";
	const head = "a".repeat(40);
	const person = (id, state, extra = {}) => ({ id, user: { login: "eran", type: "User" }, commit_id: "b".repeat(40), state, body: "", ...extra });
	const run = async (reviews, reviewDecision) => snapshot({ pr, head, repoDir: "/x" }, args => {
		if (args[0] === "pr") return { url: pr, number: 42, headRefOid: head, reviewDecision };
		if (args[1] === "graphql") return { data: { repository: { commit: { oid: head }, config: { text: "version: 1\nstages:\n  ready:\n    review_sources:\n      - login: \"dash0-dev[bot]\"\n", isTruncated: false } } } };
		if (args.includes("--paginate")) return [reviews];
		return { head: { sha: head }, draft: false };
	});
	const waived = await run([person(1, "APPROVED")], "APPROVED");
	assert.deepEqual([waived.pending, waived.waivedBy], [[], "eran"]);
	assert.notEqual(waived.receipt, (await run([person(1, "APPROVED")], "REVIEW_REQUIRED")).receipt);
	assert.deepEqual((await run([person(1, "APPROVED")], "REVIEW_REQUIRED")).pending, ["dash0-dev[bot]"]);
	assert.deepEqual((await run([person(1, "APPROVED"), person(2, "CHANGES_REQUESTED")], "APPROVED")).pending, ["dash0-dev[bot]"]);
	assert.deepEqual((await run([person(1, "APPROVED", { user: { login: "bot", type: "Bot" } })], "APPROVED")).pending, ["dash0-dev[bot]"]);
	assert.equal(standingPersonApproval([person(1, "APPROVED"), person(2, "COMMENTED")]).id, 1);
});
