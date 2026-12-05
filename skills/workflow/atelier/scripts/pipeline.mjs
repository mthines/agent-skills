#!/usr/bin/env node
// pipeline.mjs — atelier's post-merge check (rules/stage-3-deliver.md).
//
// Reads the default-branch workflow runs GitHub started for the merge commit and says whether the
// pipeline that builds and releases the change went green: no required job failed, none was skipped
// when it had to run, and nothing is still running. Owns no fixer; it names the failing job and step.
//
// A repo may additionally declare `deploy_status` in .agents/aw/release.yml: a release-status comment its
// own deploy pipeline posts once every environment has finished deploying. When declared, this script also
// waits for that comment on a `cancelled` or `none` PIPELINE result — the two states a concurrency group or
// a late-registering run can produce even though the change shipped fine — and prints a second
// `DEPLOY_STATUS: delivered|problem|waiting — <reason>` line; absent, nothing here changes (see rules/stage-3-deliver.md).
//
//   node pipeline.mjs --pr <url|n> [--wait <minutes>] [--repo-dir <path>]   merge commit and branch from the PR
//   node pipeline.mjs --repo <owner/name> --sha <sha> --branch <b> [--wait <m>]
//   add --workflow <name> --required <job,job>                              override .agents/aw/release.yml → pipeline
//   node pipeline.mjs --self-test
//
// Prints one JSON object, then a final line `PIPELINE: green|pending|cancelled|red|none — <reason>`.
// Exit: 0 green, 1 red or none, 2 error, 3 pending after --wait or cancelled.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { isMain, makeTester, parseArgs, skillDir } from "./lib.mjs";

const NONE_WAIT_MINUTES = 3;
// `cancelled` is not here: a concurrency group cancels a merge's run when the next push lands, which is no failure.
const BAD = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

// Pure. `runs`: [{ id, workflow, url, status, conclusion, jobs: [{ name, status, conclusion, steps: [{ name, conclusion }] }] }].
// `required`: job names that must conclude `success` (a skipped required job is a failure: a job that should always run
// but skipped means a step before it failed). `workflow`: only runs of that workflow count.
// A required name matches a job's name exactly, as a matrix job (`test (ubuntu-latest)`), or as a job of a
// called workflow (`ci / test`, `ci / test (node 20)`).
export function jobMatches(jobName, required) {
	const base = String(jobName).split(" / ").pop().replace(/ \(.*\)$/, "");
	return jobName === required || base === required;
}

export function classify(runs, { required = [], workflow = "" } = {}) {
	const mine = runs.filter((r) => !workflow || r.workflow === workflow);
	if (!mine.length) return { state: "none", reason: "no workflow run started for the merge commit", failures: [] };
	const failures = [];
	const cancelled = [];
	for (const r of mine) {
		for (const j of r.jobs ?? []) {
			if (j.status === "completed" && j.conclusion === "cancelled") cancelled.push({ workflow: r.workflow, job: j.name, run: r.url });
			if (j.status === "completed" && BAD.has(j.conclusion)) {
				const step = (j.steps ?? []).find((s) => BAD.has(s.conclusion))?.name ?? null;
				failures.push({ workflow: r.workflow, job: j.name, step, conclusion: j.conclusion, run: r.url });
			}
		}
		if (r.status === "completed" && r.conclusion === "cancelled" && !cancelled.some((c) => c.run === r.url)) cancelled.push({ workflow: r.workflow, job: null, run: r.url });
		if (r.status === "completed" && BAD.has(r.conclusion) && !failures.some((f) => f.run === r.url)) {
			failures.push({ workflow: r.workflow, job: null, step: null, conclusion: r.conclusion, run: r.url });
		}
	}
	const jobs = mine.flatMap((r) => (r.jobs ?? []).map((j) => ({ ...j, run: r.url, workflow: r.workflow })));
	for (const name of required) {
		const j = jobs.find((x) => jobMatches(x.name, name));
		// A job that has not appeared yet is missing only once every run is done: a queued run lists no jobs.
		if (!j) { if (mine.every((r) => r.status === "completed") && !mine.some((r) => r.conclusion === "cancelled")) failures.push({ workflow: workflow || null, job: name, step: null, conclusion: "missing", run: mine[0].url }); }
		else if (j.status === "completed" && j.conclusion !== "success" && j.conclusion !== "cancelled" && !BAD.has(j.conclusion)) {
			failures.push({ workflow: j.workflow, job: name, step: null, conclusion: j.conclusion, run: j.run });
		}
	}
	const describe = (f) => `${f.workflow ?? "workflow"} › ${f.job ?? "run"}${f.step ? ` › ${f.step}` : ""} ${f.conclusion}`;
	if (failures.length) return { state: "red", reason: failures.map(describe).join("; "), failures };
	if (mine.some((r) => r.status !== "completed")) return { state: "pending", reason: "a run is still in progress", failures: [] };
	if (cancelled.length) return { state: "cancelled", reason: `${cancelled.map((c) => `${c.workflow} › ${c.job ?? "run"}`).join("; ")} cancelled, usually superseded by a later push: read that push's run`, failures: [] };
	return { state: "green", reason: `${mine.length} run(s) passed`, failures: [] };
}

function gh(args, run = execFileSync) {
	return run("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

// The runs for `sha` on `branch`, each with its jobs; `run` is injectable for tests.
// `cache` (run id → run) keeps a completed run's jobs across polls: a finished run never changes, so a poll
// costs one list call plus a jobs call per run still in flight.
export function fetchRuns({ repo, sha, branch }, run = execFileSync, cache = new Map()) {
	const list = JSON.parse(
		gh(["run", "list", "-R", repo, "--commit", sha, "--branch", branch, "--event", "push", "--limit", "20",
			"--json", "databaseId,workflowName,status,conclusion,url"], run),
	);
	return list.map((r) => {
		const hit = cache.get(r.databaseId);
		if (hit) return hit;
		const jobs = JSON.parse(gh(["run", "view", String(r.databaseId), "-R", repo, "--json", "jobs"], run)).jobs ?? [];
		const out = { id: r.databaseId, workflow: r.workflowName, url: r.url, status: r.status, conclusion: r.conclusion, jobs };
		if (r.status === "completed") cache.set(r.databaseId, out);
		return out;
	});
}

// `.agents/aw/release.yml` → pipeline: { workflow, required_jobs, timeout_minutes }; {} when absent.
async function loadConfig(repoDir) {
	const file = join(repoDir, ".agents", "aw", "release.yml");
	if (!existsSync(file)) return {};
	const { parseYaml } = await import(pathToFileURL(join(skillDir("deployment-verify", "testing", "DEPLOYMENT_VERIFY_DIR"), "scripts", "yaml-lite.mjs")).href);
	return parseYaml(readFileSync(file, "utf8"))?.pipeline ?? {};
}

// `.agents/aw/release.yml` → deploy_status: { comment_marker, author, ok_pattern, fail_pattern, timeout_minutes };
// `null` when the repo declares none — the no-op case every caller must fall back to classify()/fetchRuns() for.
// No field here is repo-specific to any one project: a repo opts in by committing its own marker, author
// and patterns, the same way `pipeline.workflow`/`required_jobs` are repo-declared today.
async function loadDeployStatusConfig(repoDir) {
	const file = join(repoDir, ".agents", "aw", "release.yml");
	if (!existsSync(file)) return null;
	const { parseYaml } = await import(pathToFileURL(join(skillDir("deployment-verify", "testing", "DEPLOYMENT_VERIFY_DIR"), "scripts", "yaml-lite.mjs")).href);
	const cfg = parseYaml(readFileSync(file, "utf8"))?.deploy_status;
	if (!cfg) return null;
	for (const field of ["comment_marker", "author", "ok_pattern"]) {
		if (!cfg[field]) throw new Error(`deploy_status.${field} is required once deploy_status is declared`);
	}
	return cfg;
}

// The environment rows a release-status comment's body holds, from its FIRST table only: when it has a
// markdown table with a header separator (`| --- | --- |`), only the contiguous pipe lines after that
// separator, stopping at the first non-pipe line — the header row's own column names ("Environment |
// Status") must never be checked against ok_pattern, or a real all-green table reads as a problem, and a
// second table further down the body (a legend explaining the status symbols, a changelog) must never be
// read as more environment rows, or an unrelated "❌ = failed" legend line reads a healthy release as a
// problem. That holds whether the second table sits in its own blank-line-separated block or runs right
// into the first with no blank line between them (legal GFM): either way, row collection stops at the
// second table's own header separator. A table with pipe-delimited lines but no separator is read as every
// contiguous such line, same stop rule. A body with no table at all falls back to every non-empty,
// non-HTML-comment line, so a simpler single-line status comment ("All environments deployed ✅") still
// works without forcing a table.
export function deployStatusRows(body) {
	const isPipe = (l) => l.startsWith("|") && l.endsWith("|");
	// Split into blank-line-separated blocks first, so a second table (a legend, a changelog) that sits
	// below the real one — separated by at least one blank line, the normal way to write two markdown
	// tables in one comment — is its own block and never merges into the first table's contiguous rows.
	const blocks = String(body)
		.split(/\n\s*\n/)
		.map((block) =>
			block
				.split("\n")
				.map((l) => l.trim())
				.filter(Boolean)
		)
		.filter((block) => block.length);
	const isSep = (l) => /^\|[\s:|-]+\|$/.test(l);
	for (const block of blocks) {
		const firstPipeIndex = block.findIndex(isPipe);
		if (firstPipeIndex < 0) continue;
		let end = firstPipeIndex;
		while (end < block.length && isPipe(block[end])) end++;
		const table = block.slice(firstPipeIndex, end);
		const sepIndex = table.findIndex(isSep);
		if (sepIndex < 0) return table;
		// A second table can sit right after the first with no blank line between them (legal GFM, and a
		// plausible compact bot template): its own header separator shows up among what would otherwise be
		// read as more rows. Stop one line short of that second separator — its header row — so the second
		// table's header and rows are never read as more environment rows of the first.
		const nextSepIndex = table.findIndex((l, i) => i > sepIndex && isSep(l));
		const rows = table.slice(sepIndex + 1, nextSepIndex < 0 ? table.length : nextSepIndex - 1);
		return rows.length ? rows : table; // a separator with nothing after it: nothing to drop a header from
	}
	const lines = blocks.flat();
	const prose = lines.filter((l) => !/^<!--.*-->$/.test(l));
	return prose.length ? prose : lines;
}

// Pure. `comments`: [{ author, body, createdAt, url? }], the PR's comments however the caller fetched
// them (an issue/PR comment, never a review — a review's own "approved"/"changes requested" state answers
// a different question). `cfg`: the deploy_status config `loadDeployStatusConfig` returns; `null` is the
// no-op the caller must not call this with (it returns `null` back, so a forgetful call-site degrades to
// "no signal" instead of throwing). `mergedAtIso`: the PR's own `mergedAt`, never the commit's author date
// or the push time — a pipeline can be released well after the merge, and a comment from an earlier PR's
// release must never be mistaken for this one's proof.
//
// Returns one of:
//   { state: "waiting",   reason }                      no matching comment yet — still in flight, not a failure
//   { state: "delivered", reason, comment }              every row matches ok_pattern, none matches fail_pattern
//   { state: "problem",   reason, comment, rows }        a row failed ok_pattern or matched fail_pattern
export function classifyDeployStatus(comments, cfg, mergedAtIso) {
	if (!cfg) return null;
	const okRe = new RegExp(cfg.ok_pattern);
	const failRe = cfg.fail_pattern ? new RegExp(cfg.fail_pattern) : null;
	const mergedMs = Date.parse(mergedAtIso);
	if (!Number.isFinite(mergedMs)) throw new Error(`classifyDeployStatus needs a parseable mergedAtIso, got ${mergedAtIso}`);
	const candidates = (comments ?? [])
		.filter((c) => c && c.author === cfg.author && typeof c.body === "string" && c.body.includes(cfg.comment_marker))
		.filter((c) => Date.parse(c.createdAt) > mergedMs) // createdAt is fetchComments' last-edit time; a comment neither posted nor edited after the merge proves an earlier release, not this one
		.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
	const newest = candidates[0];
	if (!newest) {
		return { state: "waiting", reason: `no comment by ${cfg.author} with "${cfg.comment_marker}" posted after the merge yet` };
	}
	const rows = deployStatusRows(newest.body);
	const failing = failRe ? rows.filter((r) => failRe.test(r)) : [];
	const notOk = rows.filter((r) => !okRe.test(r));
	if (failing.length || notOk.length) {
		const reason = failing.length
			? `${failing.length} of ${rows.length} row(s) match fail_pattern: ${failing[0]}`
			: `${notOk.length} of ${rows.length} row(s) do not match ok_pattern: ${notOk[0]}`;
		return { state: "problem", reason, comment: newest.url ?? null, rows: failing.length ? failing : notOk };
	}
	return { state: "delivered", reason: `${rows.length} row(s) all match ok_pattern, posted ${newest.createdAt}`, comment: newest.url ?? null };
}

// The PR's issue/PR comments, each normalized to { author, body, createdAt, url }. Reads the REST
// endpoint, not `gh pr view --json comments`: REST's `updated_at` is a genuine per-comment edit
// timestamp, which lets classifyDeployStatus's createdAt-after-merge filter catch a bot that edits
// one sticky comment in place as environments finish, something `gh pr view` has no field for at
// all (it exposes only the comment's original creation time). `run` is injectable for tests.
function fetchComments({ repo, pr }, run = execFileSync) {
	const comments = JSON.parse(gh(["api", `repos/${repo}/issues/${pr}/comments`], run)) ?? [];
	return comments.map((c) => ({ author: c.user?.login ?? null, body: c.body ?? "", createdAt: c.updated_at ?? c.created_at, url: c.html_url }));
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

async function selfTest() {
	const { t, done } = makeTester("pipeline");
	const job = (name, conclusion, steps = [], status = "completed") => ({ name, status, conclusion, steps });
	const run = (workflow, jobs, status = "completed", conclusion = "success") => ({ id: 1, workflow, url: `https://x/${workflow}`, status, conclusion, jobs });
	t("no run → none", classify([]).state === "none");
	t("all green", classify([run("CI", [job("test", "success"), job("release-macos", "skipped")])]).state === "green");
	// The failure this exists for: the version job's tag step failed and the release job skipped.
	const bad = classify([run("CI", [job("test", "success"), job("version", "failure", [{ name: "Create tag", conclusion: "failure" }]), job("release-macos", "skipped")], "completed", "failure")], { required: ["test", "version", "release-macos"] });
	t("a failed job is red and names the step", bad.state === "red" && bad.failures[0].job === "version" && bad.failures[0].step === "Create tag", JSON.stringify(bad));
	t("a skipped required job is red", classify([run("CI", [job("test", "success"), job("release-macos", "skipped")])], { required: ["release-macos"] }).state === "red");
	t("a skipped job that is not required is fine", classify([run("CI", [job("test", "success"), job("release-macos", "skipped")])], { required: ["test"] }).state === "green");
	t("a missing required job is red once every run is done", classify([run("CI", [job("test", "success")])], { required: ["version"] }).failures[0].conclusion === "missing");
	t("a required job not listed yet is pending while its run is in flight", classify([run("CI", [], "in_progress", null)], { required: ["test"] }).state === "pending");
	t("a matrix or called-workflow job matches its base name", classify([run("CI", [job("test (ubuntu-latest)", "success"), job("ci / release", "success")])], { required: ["test", "release"] }).state === "green");
	const cx = classify([run("CI", [job("test", "success"), job("release", "cancelled")], "completed", "cancelled")], { required: ["release"] });
	t("a cancelled run is not red", cx.state === "cancelled", JSON.stringify(cx));
	t("a failure still beats a cancellation", classify([run("CI", [job("a", "failure"), job("b", "cancelled")], "completed", "failure")]).state === "red");
	const q = classify([run("CI", [], "completed", "cancelled")], { required: ["test"] });
	t("a run cancelled while queued lists no jobs and is cancelled, not red", q.state === "cancelled", JSON.stringify(q));
	t("in progress is pending", classify([run("CI", [job("test", "in_progress", [], "in_progress")], "in_progress", null)]).state === "pending");
	t("a failure beats pending", classify([run("CI", [job("a", "failure"), job("b", null, [], "in_progress")], "in_progress", null)]).state === "red");
	t("--workflow ignores other workflows' failures", classify([run("Docs", [job("lint", "failure")], "completed", "failure"), run("CI", [job("test", "success")])], { workflow: "CI" }).state === "green");
	t("a run-level failure with no failed job is still red", classify([run("CI", [], "completed", "failure")]).state === "red");
	const calls = [];
	const fake = (_c, args) => { calls.push(args.join(" ")); return args[1] === "list" ? JSON.stringify([{ databaseId: 7, workflowName: "CI", status: "completed", conclusion: "success", url: "u" }]) : JSON.stringify({ jobs: [job("test", "success")] }); };
	const runs = fetchRuns({ repo: "a/b", sha: "abc", branch: "main" }, fake);
	t("fetchRuns reads the run list then each run's jobs", runs.length === 1 && runs[0].jobs[0].name === "test" && /--commit abc/.test(calls[0]) && /--branch main/.test(calls[0]), calls.join(" | "));
	const cache = new Map();
	calls.length = 0;
	fetchRuns({ repo: "a/b", sha: "abc", branch: "main" }, fake, cache);
	fetchRuns({ repo: "a/b", sha: "abc", branch: "main" }, fake, cache);
	t("a completed run's jobs are fetched once across polls", calls.filter((c) => c.startsWith("run view")).length === 1, calls.join(" | "));
	const pending = (_c, args) => { calls.push(args.join(" ")); return args[1] === "list" ? JSON.stringify([{ databaseId: 8, workflowName: "CI", status: "in_progress", conclusion: "", url: "u" }]) : JSON.stringify({ jobs: [] }); };
	calls.length = 0;
	fetchRuns({ repo: "a/b", sha: "abc", branch: "main" }, pending, cache);
	fetchRuns({ repo: "a/b", sha: "abc", branch: "main" }, pending, cache);
	t("an in-progress run is re-read every poll", calls.filter((c) => c.startsWith("run view")).length === 2, calls.join(" | "));

	// ─────────────── deploy_status ───────────────
	const BOT = "github-actions[bot]";
	const CFG = { comment_marker: "dash0-deploy-status", author: BOT, ok_pattern: "✅", fail_pattern: "❌|⚠️" };
	const MERGED = "2026-12-04T10:00:00Z";
	const comment = (overrides) => ({ author: BOT, body: "<!-- dash0-deploy-status -->\n| dev | ✅ |\n| prod | ✅ |", createdAt: "2026-12-04T10:05:00Z", url: "https://x/1", ...overrides });

	t("AC-1: absent config is a no-op", classifyDeployStatus([comment()], null, MERGED) === null);

	const delivered = classifyDeployStatus([comment()], CFG, MERGED);
	t("AC-2: a matching post-merge comment with all-success rows reads delivered", delivered.state === "delivered", JSON.stringify(delivered));

	const problem = classifyDeployStatus([comment({ body: "<!-- dash0-deploy-status -->\n| dev | ✅ |\n| prod | ❌ |" })], CFG, MERGED);
	t("AC-3: one failing row reads problem, naming it", problem.state === "problem" && /prod/.test(problem.reason), JSON.stringify(problem));

	const stale = classifyDeployStatus([comment({ createdAt: "2026-12-04T09:00:00Z" })], CFG, MERGED);
	t("AC-4: a comment dated before mergedAt is ignored, not proof", stale.state === "waiting", JSON.stringify(stale));

	const none = classifyDeployStatus([], CFG, MERGED);
	t("AC-5: no matching comment at all reads waiting, distinct from problem", none.state === "waiting" && none.state !== "problem");

	t("the author is checked, not just the marker — a drive-by comment is never trusted", classifyDeployStatus([comment({ author: "some-rando" })], CFG, MERGED).state === "waiting");
	t("a comment with the right author but no marker is not a candidate", classifyDeployStatus([comment({ body: "unrelated comment, all good ✅" })], CFG, MERGED).state === "waiting");
	t("the newest matching comment wins over an older one", classifyDeployStatus([comment({ createdAt: "2026-12-04T10:05:00Z", body: "<!-- dash0-deploy-status -->\n| dev | ❌ |" }), comment({ createdAt: "2026-12-04T10:10:00Z" })], CFG, MERGED).state === "delivered");
	t("an unparseable mergedAtIso throws rather than silently comparing NaN", (() => { try { classifyDeployStatus([comment()], CFG, "not-a-date"); return false; } catch { return true; } })());
	t("fail_pattern is optional: a repo that declares only ok_pattern still reads delivered/problem by ok_pattern alone", classifyDeployStatus([comment({ body: "<!-- dash0-deploy-status -->\nAll good ✅" })], { ...CFG, fail_pattern: undefined }, MERGED).state === "delivered");

	t("deployStatusRows drops the separator and the header row above it", JSON.stringify(deployStatusRows("| env | status |\n| --- | --- |\n| dev | ✅ |")) === JSON.stringify(["| dev | ✅ |"]));
	t("deployStatusRows falls back to every line when the body has no table", JSON.stringify(deployStatusRows("All environments deployed ✅")) === JSON.stringify(["All environments deployed ✅"]));
	// Regression: a real header row's own column names ("Environment | Status") must never be checked
	// against ok_pattern — an all-green table with a text header used to read as a problem.
	const realTable = classifyDeployStatus([comment({ body: "<!-- dash0-deploy-status -->\n### Release v1\n| Environment | Status |\n| --- | --- |\n| development | ✅ Deployed |\n| production | ✅ Deployed |" })], CFG, MERGED);
	t("a realistic table with a text header reads delivered, not problem", realTable.state === "delivered", JSON.stringify(realTable));
	// Regression: a legend table further down the body (explaining the status symbols) must not be read
	// as more environment rows — an all-green release table followed by an unrelated "❌ = failed" legend
	// used to flip a healthy release to `problem`.
	const withLegend = classifyDeployStatus([comment({ body: "<!-- dash0-deploy-status -->\n| dev | ✅ |\n| prod | ✅ |\n\n### Legend\n| Symbol | Meaning |\n| --- | --- |\n| ✅ | success |\n| ❌ | failure |" })], CFG, MERGED);
	t("a second table (a legend) below the real one is never read as environment rows", withLegend.state === "delivered", JSON.stringify(withLegend));
	t("deployStatusRows stops at the first table — a legend table below it is not included", JSON.stringify(deployStatusRows("| dev | ✅ |\n\n| Symbol | Meaning |\n| --- | --- |\n| ❌ | failure |")) === JSON.stringify(["| dev | ✅ |"]));
	// Regression: a second table with no blank line before it (legal GFM, a plausible compact bot
	// template) used to merge its header + separator + rows into the first table's rows; its own
	// separator must stop collection one line short, at its header row, not inside it.
	const noBlankLine = "| Environment | Status |\n| --- | --- |\n| dev | ✅ |\n| prod | ✅ |\n| Symbol | Meaning |\n| --- | --- |\n| ✅ | success |\n| ❌ | failure |";
	t("a second table with no blank line before it is not read as more rows", JSON.stringify(deployStatusRows(noBlankLine)) === JSON.stringify(["| dev | ✅ |", "| prod | ✅ |"]), JSON.stringify(deployStatusRows(noBlankLine)));
	const adjacentDelivered = classifyDeployStatus([comment({ body: `<!-- dash0-deploy-status -->\n${noBlankLine}` })], CFG, MERGED);
	t("an all-green release immediately followed by a legend table (no blank line) still reads delivered", adjacentDelivered.state === "delivered", JSON.stringify(adjacentDelivered));

	const fakeComments = (_c, args) => { calls.push(args.join(" ")); return JSON.stringify([{ user: { login: BOT }, body: "<!-- dash0-deploy-status -->\n✅", created_at: "2026-12-04T09:00:00Z", updated_at: "2026-12-04T10:05:00Z", html_url: "https://x/1" }]); };
	calls.length = 0;
	const fetched = fetchComments({ repo: "a/b", pr: 7 }, fakeComments);
	t("fetchComments normalizes user.login, reads the right PR's REST endpoint", fetched[0].author === BOT && /issues\/7\/comments/.test(calls[0]) && /repos\/a\/b/.test(calls[0]), calls.join(" | "));
	t("fetchComments prefers updated_at over created_at — a per-comment edit timestamp `gh pr view` has no field for", fetched[0].createdAt === "2026-12-04T10:05:00Z", JSON.stringify(fetched[0]));

	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	try {
		let { repo, sha, branch } = a;
		let prNumber = null;
		let mergedAt = null;
		if (a.pr) {
			const url = String(a.pr);
			const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/);
			const args = ["pr", "view", url, "--json", "number,mergeCommit,baseRefName,state,url,mergedAt"];
			if (m) repo = m[1];
			else if (repo) args.push("-R", repo);
			const pr = JSON.parse(gh(args));
			if (pr.state !== "MERGED" || !pr.mergeCommit?.oid) throw new Error("the PR is not merged yet");
			repo = repo ?? pr.url?.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
			sha = pr.mergeCommit.oid;
			branch = pr.baseRefName;
			prNumber = pr.number;
			mergedAt = pr.mergedAt;
		}
		if (!repo || !sha || !branch) throw new Error("pass --pr <url>, or --repo, --sha and --branch");
		const cfg = await loadConfig(a["repo-dir"] ?? process.cwd());
		// Loaded and validated up front, on every run, whatever PIPELINE turns out to be: a typo in
		// deploy_status (a missing ok_pattern) must fail fast on the common green run, not pass silently
		// until the one cancelled/none run that actually needed it.
		const deployCfg = await loadDeployStatusConfig(a["repo-dir"] ?? process.cwd());
		const workflow = a.workflow ?? cfg.workflow ?? "";
		const required = (typeof a.required === "string" ? a.required.split(",") : cfg.required_jobs ?? []).map((s) => String(s).trim()).filter(Boolean);
		const rawWait = a.wait ?? cfg.timeout_minutes ?? 20;
		const wait = typeof rawWait === "boolean" ? NaN : Number(rawWait);
		if (!Number.isFinite(wait) || wait < 0) throw new Error(`the wait must be a number of minutes (--wait or pipeline.timeout_minutes), got ${rawWait}`);
		const start = Date.now();
		const deadline = start + wait * 60_000;
		// GitHub registers a merge's run within seconds, so `none` gets a short cap of its own: a repo with no
		// push workflow, or a misspelled `workflow:`, holds after a few minutes instead of the full wait.
		const noneDeadline = start + Math.min(wait, NONE_WAIT_MINUTES) * 60_000;
		let result;
		const cache = new Map();
		for (;;) {
			result = classify(fetchRuns({ repo, sha, branch }, execFileSync, cache), { required, workflow });
			// `none` right after a merge is GitHub not having registered the run yet, so it waits too.
			if (result.state === "none" ? Date.now() >= noneDeadline : result.state !== "pending" || Date.now() >= deadline) break;
			await sleep(30_000);
		}
		console.log(JSON.stringify({ repo, sha, branch, workflow: workflow || null, required, ...result }, null, 2));
		console.log(`PIPELINE: ${result.state} — ${result.reason}`);
		let exitCode = result.state === "green" ? 0 : result.state === "pending" || result.state === "cancelled" ? 3 : 1;

		// A declared deploy_status is the authoritative "did this ship" signal on exactly the two states a
		// concurrency group or a late-registering run can produce even though the change shipped fine; it
		// never overrides a real `red` (a failed pipeline did not release) or a still-`pending` run (wait for
		// that first). Absent config, or no PR to anchor `mergedAt` to, changes nothing here.
		if ((result.state === "cancelled" || result.state === "none") && prNumber && mergedAt) {
			if (deployCfg) {
				const deployWaitRaw = deployCfg.timeout_minutes ?? wait;
				const deployWait = typeof deployWaitRaw === "boolean" ? NaN : Number(deployWaitRaw);
				if (!Number.isFinite(deployWait) || deployWait < 0) throw new Error(`deploy_status.timeout_minutes must be a number of minutes, got ${deployWaitRaw}`);
				const deployDeadline = Date.now() + deployWait * 60_000;
				let deployResult;
				for (;;) {
					deployResult = classifyDeployStatus(fetchComments({ repo, pr: prNumber }, execFileSync), deployCfg, mergedAt);
					if (deployResult.state !== "waiting" || Date.now() >= deployDeadline) break;
					await sleep(30_000);
				}
				console.log(JSON.stringify({ deploy_status: deployResult }, null, 2));
				console.log(`DEPLOY_STATUS: ${deployResult.state} — ${deployResult.reason}`);
				if (deployResult.state === "delivered") exitCode = 0;
				else if (deployResult.state === "problem") exitCode = 1;
				// "waiting" after the deploy_status wait: leave the original PIPELINE-derived exit code —
				// still unresolved, so Deliver holds exactly as it did before this signal existed.
			}
		}
		process.exit(exitCode);
	} catch (e) {
		console.error(`pipeline.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
