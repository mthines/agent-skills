#!/usr/bin/env node
// holds.test.mjs — acceptance cases for hold kinds, escalation, the go before a merge, and the size limits,
// each through the scripts' own exports or command line. One case is one criterion, so a PR's proof can name
// the exact command, and the same file run against the base shows the case failing there.
//
//   node holds.test.mjs                 run every case
//   node holds.test.mjs <case> [...]    run the named cases; an unknown name fails
//   node holds.test.mjs --self-test     every case (L1 G114)
//
// Exit 0 when every case run printed what it expects, 1 otherwise.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

// Each case returns [what it expects, what it got]; both are space-joined words so a failure reads at a glance.
const CASES = {
	// A hold names one of the eight kinds, or is refused.
	"hold-needs-kind": async () => {
		const { record, HOLD_KINDS } = await load("state.mjs");
		const namesAll = (m) => HOLD_KINDS.length === 8 && HOLD_KINDS.every((k) => m.includes(k));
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
		const size = line(stop(verified(), "refuse", "MERGE_GATE: refuse — user-visible diff, a flag is required: 180 changed UI lines, over the limit of 150"));
		const otherHead = line(stop(verified({ ciHead: H2 }), "refuse", "MERGE_GATE: refuse — CI: red at the head"));
		return ["named policy-only size-only ci-omitted", [
			policy.includes(H.slice(0, 7)) && /CI/.test(policy) && /review threads/.test(policy) && /proof/.test(policy) ? "named" : `missing:${policy}`,
			/Only a policy threshold is open/.test(policy) ? "policy-only" : "no-policy-line",
			/Only a policy threshold is open/.test(size) ? "size-only" : `no-size-line:${size}`,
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
	// The size limits count production UI only: Storybook's own files raise no trigger.
	"size-production-only": async () => {
		const { flagTriggers } = await load("merge-gate.mjs");
		const stat = (status, additions) => ({ status, additions, deletions: 0 });
		const sizeTriggers = (stats) => flagTriggers({ files: Object.keys(stats), matched: Object.keys(stats), stats })?.sizeCount;
		const nineStories = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`src/components/C${i}.stories.tsx`, stat("added", 5)]));
		return ["0 1 0 1", [
			sizeTriggers({ "src/components/Header.stories.tsx": stat("modified", 200), "src/components/Header.tsx": stat("modified", 10) }),
			sizeTriggers({ "src/components/Header.tsx": stat("modified", 200) }),
			sizeTriggers({ ...nineStories, "src/components/New.tsx": stat("added", 5) }),
			sizeTriggers({ "src/components/stories/StoryFeed.tsx": stat("modified", 200) }),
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
