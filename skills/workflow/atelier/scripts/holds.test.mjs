#!/usr/bin/env node
// holds.test.mjs — acceptance cases for hold kinds, escalation, the go before a merge, and advisory UI counts,
// each through the scripts' own exports or command line. One case is one criterion, so a PR's proof can name
// the exact command, and the same file run against the base shows the case failing there.
//
//   node holds.test.mjs                 run every case
//   node holds.test.mjs <case> [...]    run the named cases; an unknown name fails
//   node holds.test.mjs --self-test     every case (L1 G114)
//
// Exit 0 when every case run printed what it expects, 1 otherwise.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = (name) => new URL(name, import.meta.url);
const load = (name) => import(script(name));
const H = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const H2 = "ffeeddccbbaa99887766554433221100ffeeddcc";
const U = "https://github.com/acme/web/pull/41";
const at = "2026-12-01T10:00:00.000Z";
const built = () => ({ v: 1, pr: U, stages: { build: { decision: "proceed", at, sha: H, reason: "aw Full" } }, stage: "build", refusal: null });
const verified = ({ ciHead = H } = {}) => ({
	v: 1, pr: U, stage: "ready", refusal: null,
	stages: {
		build: { decision: "proceed", at, sha: H, reason: "aw Full" },
		ready: {
			decision: "proceed", at, sha: H, reason: "",
			ci: { state: "green", ran: true, head: ciHead, basis: "checks", ran_checks: ["test"], reason: "CI ran green" },
			threads: { state: "clear", head: H, count: 0, reason: "no unresolved threads" },
			proof: { state: "complete", head: H, problems: [] },
		},
	},
});
const tryIt = (fn) => { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, message: String(e.message) }; } };
const short = (v) => JSON.stringify(v).slice(0, 120);
// A case never reaches a telemetry backend: no endpoint, telemetry's smoke mark, and its own run directory.
const QUIET = ["ATELIER_OTLP_ENDPOINT", "PR_REVIEWER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT"];

function wakeCli(body, live) {
	const dir = mkdtempSync(join(tmpdir(), "atelier-wake-"));
	const cli = fileURLToPath(script("state.mjs"));
	const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, ATELIER_TELEMETRY: "off", AMP_CURRENT_THREAD_ID: "thread-one", ROOT: dir, CLI: cli, PR: U };
	const run = (move = "") => spawnSync(process.execPath, [cli, "--wake", "--pr", U, "--out", "wake.md"], { cwd: dir, env: { ...env, MOVE: move }, encoding: "utf8" });
	try {
		const git = (...args) => execFileSync("git", args, { cwd: dir });
		git("init", "-q");
		git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "init", "--allow-empty");
		git("worktree", "add", "-q", "--detach", "other");
		writeFileSync(join(dir, "comment"), JSON.stringify({ id: 1, body }));
		writeFileSync(join(dir, "snapshot"), JSON.stringify({ data: { repository: { pullRequest: {
			...live, commits: { nodes: [{ commit: { oid: H, statusCheckRollup: live.statusCheckRollup } }] },
		} } } }));
		// Run both competing publishers while the first PATCH is in flight, before the comment changes.
		writeFileSync(join(dir, "gh"), `#!/bin/sh
set -eu
case "$*" in
  *viewer*) echo me ;;
  *graphql*) cat "$ROOT/snapshot" ;;
  *-X*)
    echo write >> "$ROOT/writes"
    if [ -z "\${NESTED:-}" ]; then
      export NESTED=1
      cd "$ROOT/other"
      node "$CLI" --wake --pr "$PR" --out other.md 2> wake.err || :
      node "$CLI" --upsert --pr "$PR" --body-file "$ROOT/wake.md" 2> upsert.err || :
    fi
    node -e 'console.log(JSON.stringify({id:1,...JSON.parse(require("fs").readFileSync(0))}))' > "$ROOT/comment" ;;
  */comments*)
    cat "$ROOT/comment"
    if [ "$MOVE" = comment ]; then echo '{"id":1,"body":"changed"}' > "$ROOT/comment"; fi ;;
  */pulls/*) if [ "$MOVE" = head ]; then echo ${H2}; else echo ${H}; fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
		for (const [move, message] of [["head", /wait head moved/], ["comment", /state moved during wake/]]) {
			const refused = run(move);
			assert.equal(refused.status, 2);
			assert.match(refused.stderr, message);
			assert.doesNotMatch(refused.stdout, /WAKE:/);
			assert.ok(!existsSync(join(dir, "writes")));
		}
		writeFileSync(join(dir, "comment"), JSON.stringify({ id: 1, body }));
		const result = run();
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /WAKE: recheck/);
		assert.equal(readFileSync(join(dir, "writes"), "utf8"), "write\n");
		for (const op of ["wake", "upsert"]) assert.match(readFileSync(join(dir, "other", `${op}.err`), "utf8"), /publisher busy/);
		assert.match(run().stdout, /WAKE: wait/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Each case returns [what it expects, what it got]; both are space-joined words so a failure reads at a glance.
const CASES = {
	blockers: async () => {
		const { record, next, render, parse } = await load("state.mjs");
		const { decideLoop, loopTable } = await load("atelier.mjs");
		const hold = (s, reason) => parse(render(record(s, { stage: "ready", decision: "hold", head: H, kind: "needs-decision", reason, at })));
		const first = hold(built(), "choose a proof route");
		const second = hold(first, "approve rewrite 2026-12-01T09:00:00Z https://example.com/a");
		const repeat = hold(second, "approve rewrite 2026-12-01T10:00:00Z https://example.com/b");
		const line = "CI: red — 1 failing: browser login";
		const loop = (s) => decideLoop(s, { head: H, line, table: loopTable() });
		const stopped = loop(loop(built()).state);
		const card = render(record(stopped.state, { stage: "ready", decision: "hold", head: H, reason: stopped.line.split("\n")[0], at }));
		return ["ready escalated true true", [next(second, H), next(repeat, H), card.includes(line), !stopped.go]];
	},
	wake: async () => {
		const { record, next, render, parse, reconcileWake, wakeSnapshot } = await load("state.mjs");
		const hold = record(built(), { stage: "ready", decision: "hold", head: H, reason: "CI_WAIT: pending — browser", at });
		const live = { url: U, state: "OPEN", headRefOid: H, statusCheckRollup: { state: "PENDING" } };
		const owner = "thread-one";
		const wake = (s, patch = {}, options = {}) => reconcileWake(parse(render(s)), { ...live, ...patch }, { owner, now: Date.parse(at), ...options });
		const wait = wake(hold, {}, { watch: "ci" }).state;
		const done = { statusCheckRollup: { state: "SUCCESS" } };
		wakeCli(render(wait), { ...live, ...done });
		const changed = wake(wait, done);
		const late = { now: Date.parse(at) + 3600000 };
		const fallback = wake(wait, {}, late);
		const merged = wake(wait, { state: "MERGED", mergeCommit: { oid: H2 } }).state;
		const review = wake(hold, {}, { watch: "review" }).state;
		const pending = record(verified(), { stage: "merge", decision: "hold", head: H, reason: "APPROVAL_WAIT: pending — waiting for approval", at });
		const approval = wake(pending, { reviewDecision: "REVIEW_REQUIRED" }, { watch: "review" }).state;
		const commented = wake(approval, { reviewDecision: "REVIEW_REQUIRED", latestReviews: { nodes: [{ state: "COMMENTED" }] } });
		assert.equal(commented.action, "wait");
		assert.equal(wake(commented.state, { reviewDecision: "APPROVED" }).action, "recheck");
		assert.equal(wake(commented.state, { reviewDecision: "REVIEW_REQUIRED" }, late).action, "fallback");
		const humanApproval = (id) => ({ id, state: "APPROVED", author: { __typename: "User" }, commit: { oid: H } });
		const first = wake(approval, { reviewDecision: "REVIEW_REQUIRED", latestReviews: { nodes: [humanApproval("one")] } });
		assert.equal(first.action, "wait", "one of two required approvals must not spend the recheck");
		const second = wake(first.state, { reviewDecision: "APPROVED", latestReviews: { nodes: [humanApproval("one"), humanApproval("two")] } });
		assert.equal(second.action, "recheck");
		const manual = record(verified(), { stage: "merge", decision: "hold", head: H, reason: "APPROVAL_WAIT: manual — person required", at });
		const unprotected = wake(manual, { reviewDecision: null }, { watch: "review" }).state;
		const approved = (type, oid) => wake(unprotected, { reviewDecision: null, latestReviews: { nodes: [{ state: "APPROVED", author: { __typename: type }, commit: { oid } }] } });
		assert.equal(approved("Bot", H).action, "wait");
		assert.equal(approved("User", H2).action, "wait");
		assert.equal(approved("User", H).action, "recheck");
		const queue = wake(hold, { mergeQueueEntry: { id: "queue" } }, { watch: "queue" }).state;
		const proof = wake(hold, {}, { watch: "proof", evidence: "a".repeat(64) }).state;
		assert.throws(() => wake(proof), /proof needs --evidence/);
		assert.equal(wake(proof, {}, { evidence: "a".repeat(64) }).action, "wait");
		const snapshot = (oid) => wakeSnapshot(U, () => JSON.stringify({ data: { repository: { pullRequest: {
			...live, commits: { nodes: [{ commit: { oid, ...done } }] },
		} } } }));
		return ["wait ignore superseded recheck wait fallback wait stop hold true recheck recheck recheck ignore stop stop wait SUCCESS false false false false false", [
			wake(wait).action, wake(wait, done, { owner: "other" }).action, wake(wait, { headRefOid: H2 }).action,
			changed.action, wake(changed.state, done).action, fallback.action, wake(fallback.state, {}, late).action,
			next(parse(render(merged)), H), merged.stages.ready.decision, !merged.stages.merge && !merged.wait && render(merged).includes(H2.slice(0, 7)),
			wake(review, { reviewThreads: { nodes: [{ id: "one", isResolved: true }] } }).action,
			wake(queue).action, wake(proof, {}, { evidence: "b".repeat(64) }).action,
			wake(record(built(), { stage: "ready", decision: "hold", head: H, kind: "user-requested", reason: "pause", at }), done, { watch: "ci" }).action,
			wake(merged).action, wake(wait, { state: "CLOSED" }).action, wake(wait, { statusCheckRollup: { state: "PENDING", contexts: {} } }).action,
			snapshot(H).statusCheckRollup.state, tryIt(() => snapshot(H2)).ok, tryIt(() => wake(hold, { url: U + "2" })).ok,
			tryIt(() => wake(hold, { state: "MERGED" })).ok, tryIt(() => wake(hold, {}, { watch: "proof" })).ok, tryIt(() => wake(hold, {}, { watch: "other" })).ok,
		]];
	},
	// A hold names one of the eleven kinds, or is refused.
	"hold-needs-kind": async () => {
		const { record, HOLD_KINDS } = await load("state.mjs");
		const namesAll = (m) => HOLD_KINDS.length === 11 && HOLD_KINDS.every((k) => m.includes(k));
		const refused = (extra) => {
			const r = tryIt(() => record(built(), { stage: "ready", decision: "hold", head: H, reason: "something looked odd", ...extra }));
			return !r.ok && namesAll(r.message) ? "refused-naming-kinds" : `unexpected:${short(r)}`;
		};
		const listed = tryIt(() => record(built(), { stage: "ready", decision: "hold", head: H, reason: "merge freeze until Monday", kind: "policy" }));
		return ["refused-naming-kinds refused-naming-kinds recorded", [refused({ kind: "vibes" }), refused({}), listed.ok && listed.value.stages.ready.kind === "policy" ? "recorded" : `unexpected:${short(listed)}`]];
	},
	// A script's own line decides the kind, and a contradicting --kind is refused.
	"kind-from-script-line": async () => {
		const { record } = await load("state.mjs");
		const kind = (state, stage, reason) => record(state, { stage, decision: "hold", head: H, reason }).stages[stage].kind;
		const contradiction = tryIt(() => record(built(), { stage: "ready", decision: "hold", head: H, reason: "CI_WAIT: pending — 2 checks still running", kind: "policy" }));
		return ["waiting-ci needs-review needs-decision refused", [
			kind(built(), "ready", "CI_WAIT: pending — 2 checks still running after 30 minutes"),
			kind(verified(), "merge", "APPROVAL_WAIT: manual — a review is required and no automatic approval is configured: a person has to review"),
			kind(null, "build", "skipped: review-loop"),
			contradiction.ok ? "accepted" : "refused",
		]];
	},
	// A stop at Merge names what passed on that head, says when only a policy threshold is open, and never
	// names a check whose evidence is for another head.
	"passed-line": async () => {
		const { record, render } = await load("state.mjs");
		const line = (body) => body.split("\n").find((l) => /Passed at/.test(l)) ?? "";
		const stop = (state, decision, reason, kind) => render(record(state, { stage: "merge", decision, head: H, reason, ...(kind ? { kind } : {}) }));
		const policy = line(stop(verified(), "hold", "merge freeze until Monday", "policy"));
		const otherHead = line(stop(verified({ ciHead: H2 }), "refuse", "MERGE_GATE: refuse — a one-way change needs a person's approval"));
		return ["named policy-only ci-omitted", [
			policy.includes(H.slice(0, 7)) && /CI/.test(policy) && /review threads/.test(policy) && /proof/.test(policy) ? "named" : `missing:${policy}`,
			/Only a policy threshold is open/.test(policy) ? "policy-only" : "no-policy-line",
			/review threads/.test(otherHead) && !/\bCI\b/.test(otherHead) && !/Only a policy/.test(otherHead) ? "ci-omitted" : `wrong:${otherHead}`,
		]];
	},
	// The same hold twice on one head is not run a third time; a new head or the user's --retry runs it.
	escalation: async () => {
		const { record, next, render } = await load("state.mjs");
		const hold = (s) => record(s, { stage: "ready", decision: "hold", head: H, reason: "review: Stop reason: cap-reached" });
		const once = hold(built());
		const twice = hold(once);
		return ["ready escalated ready ready retry-shown", [next(once, H), next(twice, H), next(twice, H2), next(twice, H, { retry: true }), /--retry/.test(render(twice)) ? "retry-shown" : "no-retry"]];
	},
	// atelier-guard records `abandoned` when a session stopped past its bound with a stage unrun: the reason's
	// `abandoned:` prefix decides the kind, and a second abandon on one head escalates to a person.
	abandoned: async () => {
		const { record, next, render } = await load("state.mjs");
		const reason = "abandoned: the session stopped 4 times at a1b2c3d without running Ready";
		const once = record(built(), { stage: "ready", decision: "hold", head: H, reason });
		const twice = record(once, { stage: "ready", decision: "hold", head: H, reason });
		const contradiction = tryIt(() => record(built(), { stage: "ready", decision: "hold", head: H, reason, kind: "policy" }));
		return ["abandoned ready escalated refused shown", [
			once.stages.ready.kind, next(once, H), next(twice, H),
			contradiction.ok ? "accepted" : "refused",
			/stopped before this stage finished/.test(render(once)) ? "shown" : "not-shown",
		]];
	},
	// `autonomy: ask` or `--stop-before merge` turns an approval into `ask`; `--merge` is the go.
	"autonomy-ask": async () => {
		const { applyAutonomy, loadApprovalConfig, EXIT_CODES } = await load("approval-wait.mjs");
		const approved = { state: "approved", reason: "the review decision is APPROVED", head: H };
		const manual = { state: "manual", reason: "changes were requested: a person has to review", head: H };
		const repo = mkdtempSync(join(tmpdir(), "atelier-holds-autonomy-"));
		mkdirSync(join(repo, ".agents", "aw"), { recursive: true });
		const configured = async (value) => {
			writeFileSync(join(repo, ".agents", "aw", "merge.yml"), `version: 1\nautonomy: ${value}\n`);
			return loadApprovalConfig(repo).then((c) => c.autonomy, () => "rejected");
		};
		return ["ask approved approved ask manual ask rejected exit5", [
			applyAutonomy(approved, { autonomy: "ask" }).state,
			applyAutonomy(approved, { autonomy: "ask", go: true }).state,
			applyAutonomy(approved, { autonomy: "auto" }).state,
			applyAutonomy(approved, { autonomy: "auto", stopBefore: "merge" }).state,
			applyAutonomy(manual, { autonomy: "ask" }).state,
			await configured("ask"),
			await configured("sometimes"),
			`exit${EXIT_CODES.ask}`,
		]];
	},
	// Merge `ask` is recorded at Merge only, has its own card in both themes, and resumes at Merge.
	"merge-ask": async () => {
		const { record, next, render } = await load("state.mjs");
		const { cardKey, outcomes } = await load("card.mjs");
		const reason = "APPROVAL_WAIT: ask — the review decision is APPROVED; autonomy: ask (.agents/aw/merge.yml): waiting for your go";
		const asked = record(verified(), { stage: "merge", decision: "ask", head: H, reason });
		const body = render(asked);
		const key = cardKey(outcomes(asked));
		return ["recorded refused go-command card-files merge", [
			asked.stages.merge.decision === "ask" ? "recorded" : "not-recorded",
			tryIt(() => record(built(), { stage: "ready", decision: "ask", head: H, reason })).ok ? "accepted" : "refused",
			/--merge/.test(body) && /waiting for your go/i.test(body) ? "go-command" : "no-go-command",
			key.includes("ask") && ["light", "dark"].every((theme) => existsSync(script(`../assets/cards/${key}-${theme}.png`))) ? "card-files" : `missing-card:${key}`,
			next(asked, H),
		]];
	},
	// Count only production UI for review context.
	"advisory-ui-counts": async () => {
		const { flagTriggers } = await load("merge-gate.mjs");
		const stat = (status, additions) => ({ status, additions, deletions: 0 });
		const uiLines = (stats) => flagTriggers({ files: Object.keys(stats), matched: Object.keys(stats), stats })?.uiLines;
		const nineStories = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`src/components/C${i}.stories.tsx`, stat("added", 5)]));
		return ["10 200 5 200", [
			uiLines({ "src/components/Header.stories.tsx": stat("modified", 200), "src/components/Header.tsx": stat("modified", 10) }),
			uiLines({ "src/components/Header.tsx": stat("modified", 200) }),
			uiLines({ ...nineStories, "src/components/New.tsx": stat("added", 5) }),
			uiLines({ "src/components/stories/StoryFeed.tsx": stat("modified", 200) }),
		]];
	},
	// A held run's summary carries the hold's kind, and a Merge `ask` ends the run as awaiting_go.
	"telemetry-outcomes": async () => {
		for (const k of [...QUIET, "ATELIER_TELEMETRY"]) delete process.env[k];
		process.env.ATELIER_SMOKE = "1";
		const { markDecision, SUMMARY_FILE } = await load("telemetry.mjs");
		const summary = async (decision) => {
			const dir = mkdtempSync(join(tmpdir(), "atelier-holds-telemetry-"));
			process.env.ATELIER_RUN_DIR = dir;
			await markDecision({ runDir: dir, pr: U, head: H, ...decision }, { ATELIER_SMOKE: "1" });
			return JSON.parse(readFileSync(join(dir, SUMMARY_FILE), "utf8"));
		};
		const held = await summary({ stage: "merge", decision: "hold", kind: "policy", repeat: 1, reason: "merge freeze until Monday" });
		const asked = await summary({ stage: "merge", decision: "ask", reason: "APPROVAL_WAIT: ask — the review decision is APPROVED; autonomy: ask: waiting for your go" });
		return ["held policy awaiting_go", [held.outcome, held.hold_kind, asked.outcome]];
	},
	// A comment written before kinds existed still parses, renders with no kind, and resumes at its stage.
	"legacy-hold": async () => {
		const { parse, render, next } = await load("state.mjs");
		const sha = "8e0b152270c509ca9634c6cd3363da87f98bd0ad";
		const legacy = { v: 1, pr: "https://github.com/mthines/reaper-mcp/pull/195", stages: { build: { decision: "proceed", at: "2026-11-25T13:02:10.000Z", sha, reason: "aw Full: draft PR, review-loop converged" }, ready: { decision: "hold", at: "2026-11-25T13:20:00.000Z", sha, reason: "CI not run: draft — every required check skipped (4)" } }, preflight: "PREFLIGHT: ok — 0 gaps", stage: "ready", refusal: null };
		const state = parse(`<!-- atelier:v1 -->\n**Atelier** · Held at Verify\n\n<!-- atelier:v1:state ${JSON.stringify(legacy)} -->`);
		const rendered = tryIt(() => render(state));
		return ["parsed rendered ready", [
			state?.stages.ready.decision === "hold" && state.stages.ready.kind === undefined ? "parsed" : "not-parsed",
			rendered.ok && /Held at Verify/.test(rendered.value) && !/` hold:|undefined/.test(rendered.value) && JSON.stringify(parse(rendered.value)) === JSON.stringify(legacy) ? "rendered" : "bad-render",
			next(state, sha),
		]];
	},
	// A hold that waits on a machine, or on the user's own word, repeats without escalating.
	"waiting-never-escalates": async () => {
		const { record, next } = await load("state.mjs");
		const thrice = (extra) => [1, 2, 3].reduce((s) => record(s, { stage: "ready", decision: "hold", head: H, ...extra }), built());
		return ["ready ready", [next(thrice({ reason: "CI_WAIT: pending — 1 check still running after 30 minutes" }), H), next(thrice({ reason: "the user asked to wait until Monday", kind: "user-requested" }), H)]];
	},
	// A go is for the head it was asked on: a new head goes back through Verify.
	"ask-then-new-head": async () => {
		const { record, next } = await load("state.mjs");
		const asked = record(verified(), { stage: "merge", decision: "ask", head: H, reason: "APPROVAL_WAIT: ask — no review is required; --stop-before merge: waiting for your go" });
		return ["ready", [next(asked, H2)]];
	},
	// The command line itself: an unknown --kind exits 2, and --next prints escalated, or the stage with --retry.
	cli: async () => {
		const dir = mkdtempSync(join(tmpdir(), "atelier-holds-cli-"));
		const env = { ...process.env, ATELIER_TELEMETRY: "off", ATELIER_RUN_DIR: join(dir, "run"), ATELIER_SMOKE: "1" };
		for (const k of QUIET) delete env[k];
		const state = (args) => spawnSync(process.execPath, [fileURLToPath(script("state.mjs")), ...args, "--head", H], { encoding: "utf8", env });
		const file = (name, text) => { writeFileSync(join(dir, name), text); return join(dir, name); };
		const unknownKind = state(["--record", "--stage", "build", "--decision", "hold", "--kind", "vibes", "--reason", "looked odd", "--body-file", file("empty.md", "")]);
		let body = state(["--record", "--stage", "build", "--decision", "skipped", "--reason", "existing PR", "--body-file", join(dir, "empty.md")]).stdout;
		for (const n of [1, 2]) body = state(["--record", "--stage", "ready", "--decision", "hold", "--reason", "review: Stop reason: cap-reached", "--body-file", file(`held${n}.md`, body)]).stdout;
		const held = file("held.md", body);
		return ["exit=2 escalated ready", [`exit=${unknownKind.status}`, state(["--next", "--body-file", held]).stdout.trim(), state(["--next", "--retry", "--body-file", held]).stdout.trim()]];
	},
};

const names = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const selected = process.argv.includes("--self-test") || !names.length ? Object.keys(CASES) : names;
let failed = 0;
for (const name of selected) {
	let line;
	try {
		if (!CASES[name]) throw new Error(`no such case; the cases are ${Object.keys(CASES).join(", ")}`);
		const [expected, got] = await CASES[name]();
		line = got.join(" ") === expected ? `ok   ${name}: ${expected}` : `FAIL ${name}: expected "${expected}", got "${got.join(" ")}"`;
	} catch (e) {
		line = `FAIL ${name}: ${String(e.message).split("\n")[0].slice(0, 200)}`;
	}
	if (line.startsWith("FAIL")) failed++;
	console.log(line);
}
console.log(`holds acceptance: ${selected.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
