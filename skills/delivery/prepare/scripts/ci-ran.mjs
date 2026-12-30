#!/usr/bin/env node
// ci-ran.mjs — did CI actually run on a PR's head, and is it green? (prepare SKILL.md Step 1)
//
// "CI ran" means: at least one required check completed with a conclusion other than SKIPPED/STALE, or,
// when the head reports no required check, at least one GitHub Actions check run did. External commit
// statuses and other apps' check runs (Vercel, security scanners) never prove CI ran on their own, unless the
// repo marks one required.
//
// Scoped checks (.agents/aw/atelier.yml `stages.ready.ci.scoped_checks`, read through atelier's config.mjs): a
// repo names an external check (Vercel) and the paths it builds. A PR whose complete changed-file list, read at the
// same head, touches none of them is not blocked by that check, so an unrelated authorization failure does not stop
// a server-only change. A PR that does touch them needs that check to have passed, as the rule's `type` (a commit
// status by default, or a non-Actions check run): a missing, skipped, stale,
// failing, or pending one is not green. Required checks and GitHub Actions runs are never scoped out. An
// unreadable file list or a changed `.agents/aw/**` treats every rule as applicable: each scoped check then counts and
// must have passed. An invalid atelier.yml exits 2.
//
//   node ci-ran.mjs --pr <url|n> [--head <sha>] [--repo-dir <path>]   reads the head's check rollup via `gh api graphql`
//   node ci-ran.mjs --rollup-file <json> [--files-file <json>] [--repo-dir <path>]   offline: a saved `gh api graphql` response
//                                                    of the same query; --files-file is a JSON array of changed paths
//   node ci-ran.mjs --self-test
//
// --head: the sha the caller expects; a PR whose head moved is `pending` (re-read before deciding).
// Prints one JSON object, then a final line `CI: green|pending|red|not-run — <reason>`.
// Exit: 0 green, 1 pending|red|not-run, 2 error.
// Other skills (atelier's merge gate) call this file by path or import classify()/ciStatus(); keep both stable.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const QUERY = `query($o:String!,$r:String!,$n:Int!,$after:String){repository(owner:$o,name:$r){pullRequest(number:$n){headRefOid commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion isRequired(pullRequestNumber:$n) checkSuite{app{slug}}} ... on StatusContext{context state isRequired(pullRequestNumber:$n)}}}}}}}}}}`;

const NOT_RUN = new Set(["SKIPPED", "STALE"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL"]);

// One rollup context → { name, required, actions, phase: pending|skipped|passed|failed }.
export function normalize(node) {
	if (node.__typename === "StatusContext") {
		const phase = { SUCCESS: "passed", PENDING: "pending", EXPECTED: "pending" }[node.state] ?? "failed";
		return { name: node.context, kind: "status", required: !!node.isRequired, actions: false, phase };
	}
	const actions = node.checkSuite?.app?.slug === "github-actions";
	let phase;
	if (node.status !== "COMPLETED") phase = "pending";
	else if (NOT_RUN.has(node.conclusion)) phase = "skipped";
	else if (PASSED.has(node.conclusion)) phase = "passed";
	else phase = "failed";
	return { name: node.name, kind: "check", required: !!node.isRequired, actions, phase };
}

// Two shas name the same commit when one is a prefix of the other (a 7-char short sha against headRefOid).
export const sameSha = (a, b) => !!a && !!b && (a === b || (Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a))));

const KIND_LABEL = { status: "commit status", check: "check run" };
const ruleKind = (r) => (r.type === "check_run" ? "check" : "status");

// A repo's scoped checks → what the changed files make of each. `scope` is { rules: [{ name: RegExp, paths: RegExp[],
// why, type?: "status" | "check_run" }], files: string[] | null }; `files` is every path the PR touches (a rename lists
// both names), or null when that list is not known for this head. Only an external context (a status or another
// app's check run) that is not required can be set aside, and only when every rule naming it is outside the changed
// files: a context an applicable rule also names stays. Every applicable rule needs a passing context of its name and of its `type`: a
// commit status (the default; Vercel reports its verdict as one) or a non-Actions check run (Netlify, Cloudflare Pages).
// A context of the other kind, such as a sibling check run of the same app (Vercel Preview Comments), never meets it.
export function applyScope(contexts, scope) {
	const rules = scope?.rules ?? [];
	if (!rules.length) return { contexts, scopedOut: [], unmet: [], strict: null };
	const files = scope.files;
	const strict = !files?.length ? "changed files not known for this head" : files.some((f) => f.startsWith(".agents/aw/")) ? "the PR changes .agents/aw/" : null;
	const applicable = (r) => !!strict || files.some((f) => r.paths.some((p) => p.test(f)));
	const names = (r, c) => !c.actions && r.name.test(c.name);
	const kept = [];
	const scopedOut = [];
	for (const c of contexts) {
		const hit = c.required ? [] : rules.filter((r) => names(r, c));
		if (hit.length && !hit.some(applicable)) scopedOut.push({ name: c.name, why: hit[0].why });
		else kept.push(c);
	}
	const unmet = rules.filter((r) => applicable(r) && !contexts.some((c) => c.kind === ruleKind(r) && names(r, c) && c.phase === "passed"));
	return { contexts: kept, scopedOut, unmet, strict };
}

// The decision, from normalized contexts. When nothing in the basis ran or is still running, the answer is
// not-run whatever an external status says; otherwise red > pending > green. With a `scope`, see applyScope.
export function classify(all, { head = null, expectedHead = null, scope = null } = {}) {
	const { contexts, scopedOut, unmet, strict } = applyScope(all, scope);
	const required = contexts.filter((c) => c.required);
	const basis = required.length ? required : contexts.filter((c) => c.actions);
	const ran = basis.filter((c) => c.phase === "passed" || c.phase === "failed");
	const failed = contexts.filter((c) => c.phase === "failed");
	const pending = contexts.filter((c) => c.phase === "pending");
	const what = required.length ? "required check" : "GitHub Actions check run";
	const at = head ? head.slice(0, 7) : "head";
	const names = (xs) => xs.slice(0, 5).map((c) => c.name).join(", ") + (xs.length > 5 ? ` (+${xs.length - 5})` : "");
	const scoped = scopedOut.length ? `; ignored, outside the paths they are scoped to: ${names(scopedOut)}` : "";
	const base = { head, ran: ran.length > 0, basis: required.length ? "required" : "actions", ran_checks: ran.map((c) => c.name).slice(0, 10), scoped_out: scopedOut, counts: { total: contexts.length, required: required.length, skipped: contexts.filter((c) => c.phase === "skipped").length } };
	const out = (state, reason) => ({ ...base, state, reason: `${reason}${scoped}` });
	if (expectedHead && head && !sameSha(expectedHead, head)) return out("pending", `head moved: expected ${expectedHead.slice(0, 7)}, PR is at ${head.slice(0, 7)}`);
	const basisPending = basis.some((c) => c.phase === "pending");
	if (!ran.length && !basisPending) {
		const why = !contexts.length ? "no checks reported" : basis.length ? `every ${what} skipped (${basis.length})` : `no ${what} reported; only ${names(contexts)}`;
		return out("not-run", `CI not run at ${at}: ${why}`);
	}
	if (failed.length) return out("red", `${failed.length} failing: ${names(failed)}`);
	if (pending.length) return out("pending", `${pending.length} still running: ${names(pending)}`);
	if (unmet.length) {
		const need = unmet.map((r) => {
			const seen = contexts.filter((c) => !c.actions && r.name.test(c.name));
			const found = seen.length ? ` (found ${seen.slice(0, 3).map((c) => `${c.name}: a ${c.phase} ${KIND_LABEL[c.kind]}`).join(", ")}${seen.length > 3 ? ` +${seen.length - 3}` : ""})` : "";
			return `no passing ${r.name.source} ${KIND_LABEL[ruleKind(r)]}${found}`;
		});
		return out("not-run", `CI not run at ${at}: ${need.join("; ")}, which this PR needs (${strict ?? "it changes paths the check builds"})`);
	}
	return out("green", `${ran.length} ${what}${ran.length === 1 ? "" : "s"} ran and passed at ${at}`);
}

// owner/repo/number from a PR URL, or a bare number against cwd's origin.
export function prRef(pr, originUrl = () => execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" })) {
	const m = String(pr ?? "").match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/);
	if (m) return { owner: m[1], repo: m[2], number: Number(m[3]) };
	const n = String(pr ?? "").match(/(\d+)\s*$/);
	if (!n) throw new Error(`cannot read a PR number from ${pr}`);
	const [owner, repo] = originUrl().trim().replace(/\.git$/, "").split(/[/:]/).slice(-2);
	return { owner, repo, number: Number(n[1]) };
}

// The pages of a `gh api graphql` response → { head, nodes }.
export function fromResponses(pages) {
	const head = pages[0]?.data?.repository?.pullRequest?.headRefOid ?? null;
	const nodes = pages.flatMap((p) => p?.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []);
	return { head, nodes };
}

// The files API carries every patch, so a large PR passes Node's 1 MB default.
const ghRun = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

// Reads the rollup at the PR's current head through `run` (gh by default; inject a fake for tests).
export function fetchRollup(pr, { run = ghRun } = {}) {
	const { owner, repo, number } = prRef(pr);
	const pages = [];
	let after = null;
	for (let i = 0; i < 20; i++) {
		const args = ["api", "graphql", "-f", `query=${QUERY}`, "-f", `o=${owner}`, "-f", `r=${repo}`, "-F", `n=${number}`];
		if (after) args.push("-f", `after=${after}`);
		const page = JSON.parse(run(args));
		if (page.errors?.length) throw new Error(`gh graphql: ${page.errors[0].message}`);
		pages.push(page);
		const info = page?.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.pageInfo;
		if (!info?.hasNextPage) return fromResponses(pages);
		after = info.endCursor;
	}
	throw new Error("more than 2000 checks on the head");
}

// Every path the PR touches (a rename lists both names) at `head`, or null when that cannot be shown: the head moved
// while reading, the count disagrees with GitHub's changed_files, or any call failed. Never a partial list.
export function changedPaths(pr, { head, run = ghRun } = {}) {
	try {
		const { owner, repo, number } = prRef(pr);
		const api = `repos/${owner}/${repo}/pulls/${number}`;
		const meta = () => JSON.parse(run(["api", api, "--jq", "{sha: .head.sha, n: .changed_files}"]));
		const before = meta();
		const pages = JSON.parse(run(["api", "--paginate", "--slurp", `${api}/files?per_page=100`]));
		const entries = pages.flat();
		const after = meta();
		if (!sameSha(before.sha, head) || !sameSha(after.sha, head) || !before.n || entries.length !== before.n) return null;
		return entries.flatMap((f) => [f.filename, f.previous_filename]).filter(Boolean);
	} catch {
		return null;
	}
}

// Atelier's scripts (config.mjs, where `stages.ready.ci.scoped_checks` is validated and compiled); null when the atelier skill
// is not installed, in which case no check is scoped.
async function atelierScript(file) {
	const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
	const dirs = [process.env.ATELIER_DIR, join(here, "..", "..", "..", "workflow", "atelier"), join(homedir(), ".claude", "skills", "atelier"), join(homedir(), ".agents", "skills", "atelier")];
	const dir = dirs.filter(Boolean).find((d) => existsSync(join(d, "scripts", file)));
	return dir ? import(pathToFileURL(join(dir, "scripts", file)).href) : null;
}

// The repo's scoped-check rules, [] when it has none. An atelier.yml that cannot be read or is invalid throws:
// a run never continues on a policy it could not read.
export async function scopedRules(repoDir = process.cwd()) {
	if (!existsSync(join(repoDir, ".agents", "aw", "atelier.yml"))) return [];
	const config = await atelierScript("config.mjs");
	return config ? config.scopedCiChecks(repoDir) : [];
}

// "owner/repo" (lower case) of `repoDir`'s origin remote, or null when it has none.
function originRepo(repoDir) {
	try {
		const url = execFileSync("git", ["-C", repoDir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		const parts = url.trim().replace(/\.git$/, "").split(/[/:]/).slice(-2);
		return parts.length === 2 && parts[0] && parts[1] ? parts.join("/").toLowerCase() : null;
	} catch {
		return null;
	}
}

// The scope for a PR at `head`: null without rules (no extra call is made), else the rules and the changed files.
// The checkout's policy describes the checkout's own repo: for a PR in any other repo (or when the origin cannot be
// read) the files are not known, so every rule applies and its check must have passed.
export async function readScope(pr, { head, run = ghRun, repoDir = process.cwd() } = {}) {
	const rules = await scopedRules(repoDir);
	if (!rules.length) return null;
	const { owner, repo } = prRef(pr);
	const own = `${owner}/${repo}`.toLowerCase() === originRepo(repoDir);
	return { rules, files: own ? changedPaths(pr, { head, run }) : null };
}

export async function ciStatus(pr, { run = ghRun, expectedHead = null, repoDir = process.cwd() } = {}) {
	const { head, nodes } = fetchRollup(pr, { run });
	return classify(nodes.map(normalize), { head, expectedHead, scope: await readScope(pr, { head, run, repoDir }) });
}

async function selfTest() {
	let pass = 0;
	let fail = 0;
	const t = (name, ok, detail = "") => {
		if (ok) pass++;
		else {
			fail++;
			console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
		}
	};
	const cr = (name, conclusion, { required = false, app = "github-actions", status = "COMPLETED" } = {}) => ({ __typename: "CheckRun", name, status, conclusion, isRequired: required, checkSuite: { app: { slug: app } } });
	const sc = (context, state, required = false) => ({ __typename: "StatusContext", context, state, isRequired: required });
	const c = (nodes, opts) => classify(nodes.map(normalize), { head: "abc1234def", ...opts });
	const real = JSON.parse(readFileSync(new URL("./fixtures/skipped-plus-vercel.json", import.meta.url), "utf8"));
	const r0 = classify(fromResponses([real]).nodes.map(normalize), { head: fromResponses([real]).head });
	t("PR #29652 (16 skipped, Vercel status + check pass) is not-run", r0.state === "not-run" && r0.basis === "required", JSON.stringify(r0));
	t("external statuses alone never count", c([cr("lint", "SKIPPED"), sc("Vercel", "SUCCESS"), cr("Vercel Preview Comments", "SUCCESS", { app: "vercel" })]).state === "not-run");
	t("no checks at all is not-run", c([]).state === "not-run" && /no checks reported/.test(c([]).reason));
	t("one Actions run that passed, no required checks → green", c([cr("test", "SUCCESS"), cr("e2e", "SKIPPED")]).state === "green");
	t("a required check that ran and passed → green, skipped required siblings allowed", c([cr("ci", "SUCCESS", { required: true }), cr("e2e", "SKIPPED", { required: true })]).state === "green");
	t("required checks all skipped, a non-required Actions run passed → not-run", c([cr("gate", "SKIPPED", { required: true }), cr("lint", "SUCCESS")]).state === "not-run");
	t("a required external status that passed counts", c([sc("ci/jenkins", "SUCCESS", true)]).state === "green");
	t("a failing check is red", c([cr("test", "FAILURE"), cr("ok", "SUCCESS")]).state === "red");
	t("a failing external status is red", c([cr("test", "SUCCESS"), sc("Vercel", "FAILURE")]).state === "red");
	t("a running check is pending", c([cr("test", null, { status: "IN_PROGRESS" }), cr("ok", "SUCCESS")]).state === "pending");
	t("a pending status is pending", c([cr("ok", "SUCCESS"), sc("Vercel", "PENDING")]).state === "pending");
	t("red wins over pending", c([cr("a", "FAILURE"), cr("b", null, { status: "QUEUED" })]).state === "red");
	t("a short --head sha of the same commit is not a moved head", c([cr("ok", "SUCCESS")], { expectedHead: "abc1234" }).state === "green");
	t("a moved head is pending", c([cr("ok", "SUCCESS")], { expectedHead: "fff0000" }).state === "pending");
	t("skipped Actions + a pending external status is not-run, not pending", c([cr("test", "SKIPPED"), sc("Vercel", "PENDING")]).state === "not-run");
	t("skipped Actions + a failing external status is not-run, not red", c([cr("test", "SKIPPED"), sc("Vercel", "FAILURE")]).state === "not-run");
	t("a queued Actions run with nothing else ran is pending", c([cr("test", null, { status: "QUEUED" }), cr("e2e", "SKIPPED")]).state === "pending");
	t("a stale run does not count", c([cr("ok", "STALE")]).state === "not-run");
	// fetchRollup with an injected runner: pagination and owner/repo from the URL.
	const calls = [];
	const page = (nodes, next) => JSON.stringify({ data: { repository: { pullRequest: { headRefOid: "h1", commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: !!next, endCursor: next }, nodes } } } }] } } } } });
	const run = (args) => { calls.push(args); return calls.length === 1 ? page([cr("a", "SKIPPED")], "C1") : page([cr("b", "SUCCESS")], null); };
	const r1 = await ciStatus("https://github.com/acme/web/pull/41", { run });
	t("the runner is paged and both pages are read", calls.length === 2 && calls[1].includes("after=C1") && r1.state === "green" && r1.head === "h1", JSON.stringify(r1));
	t("owner/repo/number come from the URL", calls[0].includes("o=acme") && calls[0].includes("r=web") && calls[0].includes("n=41"));
	t("a bare number uses cwd origin", JSON.stringify(prRef("#7", () => "git@github.com:o/r.git\n")) === '{"owner":"o","repo":"r","number":7}');
	// changedPaths: the complete list, bound to the head.
	const api = (headSha, n, files) => (args) => args.includes("--paginate") ? JSON.stringify([files]) : JSON.stringify({ sha: headSha, n });
	const f = (filename, previous_filename) => ({ filename, previous_filename });
	t("changedPaths: a rename lists both names", JSON.stringify(changedPaths("https://github.com/a/b/pull/1", { head: "abc1234def", run: api("abc1234def", 2, [f("x/new.ts", "apps/web/old.ts"), f("y.ts")]) })) === '["x/new.ts","apps/web/old.ts","y.ts"]');
	t("changedPaths: a head that moved reads as unknown", changedPaths("https://github.com/a/b/pull/1", { head: "abc1234def", run: api("fff0000aaa", 1, [f("y.ts")]) }) === null);
	t("changedPaths: a short list reads as unknown", changedPaths("https://github.com/a/b/pull/1", { head: "abc1234def", run: api("abc1234def", 3, [f("y.ts")]) }) === null);
	t("changedPaths: a failed call reads as unknown", changedPaths("https://github.com/a/b/pull/1", { head: "abc1234def", run: () => { throw new Error("HTTP 502"); } }) === null);
	// The default runner, against a fake gh whose files answer is over 1 MB.
	const bin = mkdtempSync(join(tmpdir(), "ci-ran-gh-"));
	writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const out = process.argv.includes("--paginate") ? [[{ filename: "docs/big.md", patch: "x".repeat(2 * 1024 * 1024) }]] : { sha: "abc1234def", n: 1 };
process.stdout.write(JSON.stringify(out));
`, { mode: 0o755 });
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	t("changedPaths: a file list over 1 MB is read, not unknown", JSON.stringify(changedPaths("https://github.com/a/b/pull/1", { head: "abc1234def" })) === '["docs/big.md"]');
	process.env.PATH = path;
	rmSync(bin, { recursive: true, force: true });
	// The scoped tests need atelier (config.mjs compiles the rules); without it beside this file, prepare still stands alone.
	const lib = await atelierScript("lib.mjs");
	const config = await atelierScript("config.mjs");
	if (!lib || !config) console.log("ci-ran self-test: atelier not installed, scoped-check tests skipped");
	else {
		// Scoped checks: Vercel matters only for the paths it builds.
		const { globToRegExp } = lib;
		const rule = (name, paths, why = "builds the UI") => ({ name: new RegExp(name, "i"), paths: paths.map(globToRegExp), why });
		const web = rule("^Vercel", ["apps/web/**", "package.json", "vercel.json"]);
		const sc2 = (nodes, files, rules = [web], opts) => c(nodes, { scope: { rules, files }, ...opts });
		const actionsOk = [cr("test", "SUCCESS")];
		const vercelFail = sc("Vercel", "FAILURE");
		const vercelOk = sc("Vercel", "SUCCESS");
		const server = ["apps/server/a.ts"];
		const r2 = sc2([...actionsOk, vercelFail], server);
		t("scope: a failing Vercel status is set aside for a server-only change, and named", r2.state === "green" && r2.scoped_out[0].name === "Vercel" && /ignored, outside the paths/.test(r2.reason), JSON.stringify(r2));
		t("scope: the same failure still blocks a PR that changes a web path", sc2([...actionsOk, vercelFail], ["apps/web/x.tsx"]).state === "red");
		t("scope: a pending Vercel blocks a web change, not a server change", sc2([...actionsOk, sc("Vercel", "PENDING")], ["apps/web/x.tsx"]).state === "pending" && sc2([...actionsOk, sc("Vercel", "PENDING")], server).state === "green");
		t("scope: a web change with no Vercel context is not green", sc2(actionsOk, ["apps/web/x.tsx"]).state === "not-run");
		t("scope: a web change with only a skipped or stale Vercel check is not green", sc2([...actionsOk, cr("Vercel", "SKIPPED", { app: "vercel" })], ["package.json"]).state === "not-run" && sc2([...actionsOk, cr("Vercel", "STALE", { app: "vercel" })], ["package.json"]).state === "not-run");
		t("scope: a web change with a passing Vercel is green", sc2([...actionsOk, vercelOk], ["vercel.json"]).state === "green");
		t("scope: a server-only change with no Vercel context is green", sc2(actionsOk, server).state === "green");
		t("scope: a required context is never set aside", sc2([cr("ci", "SUCCESS", { required: true }), sc("Vercel", "FAILURE", true)], server).state === "red");
		t("scope: a GitHub Actions run of the same name is never set aside", sc2([cr("Vercel build", "FAILURE")], server).state === "red");
		t("scope: a context no rule names still counts", sc2([...actionsOk, sc("security/scan", "FAILURE")], server).state === "red");
		t("scope: unknown changed files keep every check counting", sc2([...actionsOk, vercelFail], null).state === "red" && sc2([...actionsOk, vercelFail], []).state === "red");
		t("scope: unknown changed files also need the scoped check to have passed, so a missing or skipped one is not green", sc2(actionsOk, null).state === "not-run" && sc2([...actionsOk, cr("Vercel", "SKIPPED", { app: "vercel" })], null).state === "not-run" && /not known for this head/.test(sc2(actionsOk, null).reason) && sc2([...actionsOk, vercelOk], null).state === "green");
		t("scope: a PR that changes .agents/aw needs the scoped check to pass too", sc2(actionsOk, [".agents/aw/atelier.yml"]).state === "not-run" && sc2([...actionsOk, vercelOk], [".agents/aw/atelier.yml"]).state === "green");
		t("scope: a PR that changes .agents/aw stays strict", sc2([...actionsOk, vercelFail], [".agents/aw/atelier.yml", ...server]).state === "red");
		const docs = rule("^Vercel", ["docs/**"], "builds the docs");
		t("scope: overlapping rules, one applicable, keep the context and require it", sc2([...actionsOk, vercelFail], ["docs/a.md"], [web, docs]).state === "red" && sc2(actionsOk, ["docs/a.md"], [web, docs]).state === "not-run");
		t("scope: overlapping rules, none applicable, set it aside", sc2([...actionsOk, vercelFail], server, [web, docs]).state === "green");
		const sibling = cr("Vercel Preview Comments", "SUCCESS", { app: "vercel" });
		const siblingOnly = sc2([...actionsOk, sibling], ["apps/web/x.tsx"]);
		t("scope: a passing sibling check run does not meet a ^Vercel rule on a web change", siblingOnly.state === "not-run" && /no passing \^Vercel commit status \(found Vercel Preview Comments: a passed check run\)/.test(siblingOnly.reason), JSON.stringify(siblingOnly));
		t("scope: the sibling is no help beside a missing status when the changed files are unknown", sc2([...actionsOk, sibling], null).state === "not-run");
		t("scope: the sibling does not stop a status from meeting the rule", sc2([...actionsOk, sibling, vercelOk], ["apps/web/x.tsx"]).state === "green");
		const exact = rule("^Vercel$", ["apps/web/**"]);
		t("scope: with an exact ^Vercel$ rule, a failing sibling check run is no part of it and still counts", sc2([...actionsOk, vercelOk, cr("Vercel Preview Comments", "FAILURE", { app: "vercel" })], ["apps/web/x.tsx"], [exact]).state === "red");
		// type: check_run — a rule naming a check-run-only integration (Netlify, Cloudflare Pages).
		const net = (paths = ["apps/web/**"]) => ({ ...rule("^Netlify$", paths), type: "check_run" });
		const netOk = cr("Netlify", "SUCCESS", { app: "netlify" });
		t("scope type check_run: a passing non-Actions check run meets the rule on a web change", sc2([...actionsOk, netOk], ["apps/web/x.tsx"], [net()]).state === "green");
		t("scope type check_run: a web change with no such check run is not-run, and the reason names what it needs", /no passing \^Netlify\$ check run/.test(sc2(actionsOk, ["apps/web/x.tsx"], [net()]).reason) && sc2(actionsOk, ["apps/web/x.tsx"], [net()]).state === "not-run");
		const wrongKind = sc2([...actionsOk, sc("Netlify", "SUCCESS")], ["apps/web/x.tsx"], [net()]);
		t("scope type check_run: a passing commit status of that name does not meet it, and the reason says it is the wrong kind", wrongKind.state === "not-run" && /no passing \^Netlify\$ check run \(found Netlify: a passed commit status\)/.test(wrongKind.reason), JSON.stringify(wrongKind));
		t("scope type status (default): a passing status meets it", sc2([...actionsOk, vercelOk], ["apps/web/x.tsx"], [web]).state === "green");
		t("scope type check_run: a skipped check run is not-run, and the reason says so", /found Netlify: a skipped check run/.test(sc2([...actionsOk, cr("Netlify", "SKIPPED", { app: "netlify" })], ["apps/web/x.tsx"], [net()]).reason));
		t("scope type check_run: a GitHub Actions run of that name does not meet it", sc2([...actionsOk, cr("Netlify", "SUCCESS")], ["apps/web/x.tsx"], [net()]).state === "not-run");
		t("scope type check_run: a failing check run blocks a web change and is set aside for a server-only one", sc2([...actionsOk, cr("Netlify", "FAILURE", { app: "netlify" })], ["apps/web/x.tsx"], [net()]).state === "red" && sc2([...actionsOk, cr("Netlify", "FAILURE", { app: "netlify" })], server, [net()]).state === "green");
		t("scope type check_run: a pending check run blocks a web change", sc2([...actionsOk, cr("Netlify", null, { app: "netlify", status: "IN_PROGRESS" })], ["apps/web/x.tsx"], [net()]).state === "pending");
		t("scope type check_run: a required check run is never set aside, and unknown files still need it to have passed", sc2([cr("ci", "SUCCESS", { required: true }), cr("Netlify", "FAILURE", { required: true, app: "netlify" })], server, [net()]).state === "red" && sc2([...actionsOk, netOk], null, [net()]).state === "green" && sc2(actionsOk, null, [net()]).state === "not-run");
		t("scope type: a status rule and a check_run rule for one name both need their own kind", sc2([...actionsOk, vercelOk], ["apps/web/x.tsx"], [web, { ...rule("^Vercel", ["apps/web/**"]), type: "check_run" }]).state === "not-run");
		t("scope: a head that moved is still pending", sc2([...actionsOk, vercelOk], server, [web], { expectedHead: "fff0000" }).state === "pending");
		t("scope: failing Actions stays red whatever the paths", sc2([cr("test", "FAILURE"), vercelOk], server).state === "red");
		const repo = mkdtempSync(join(tmpdir(), "ci-ran-"));
		t("scopedRules: no atelier.yml means no rules", (await scopedRules(repo)).length === 0);
		mkdirSync(join(repo, ".agents", "aw"), { recursive: true });
		writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  ready:\n    ci:\n      scoped_checks:\n        - name: \"^Vercel\"\n          paths: [\"apps/web/**\"]\n          why: \"builds the UI\"\n");
		const loaded = await scopedRules(repo);
		t("scopedRules: reads the repo policy", loaded.length === 1 && loaded[0].name.test("Vercel – app") && loaded[0].paths[0].test("apps/web/a.ts") && !loaded[0].paths[0].test("apps/server/a.ts"));
		const viaRun = (args) => (args.includes("graphql") ? page([cr("test", "SUCCESS")], null) : args.includes("--paginate") ? JSON.stringify([[f("apps/server/a.ts")]]) : JSON.stringify({ sha: "h1", n: 1 }));
		const sh = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
		const ownPr = "https://github.com/a/b/pull/1";
		const otherPr = "https://github.com/x/y/pull/1";
		t("ciStatus without a readable origin does not apply the changed-files policy: every rule applies", (await ciStatus(ownPr, { run: viaRun, repoDir: repo })).state === "not-run");
		sh("init", "-q");
		sh("remote", "add", "origin", "git@github.com:A/B.git");
		t("ciStatus applies the repo policy end to end for a PR in the checkout's repo", (await ciStatus(ownPr, { run: viaRun, repoDir: repo })).state === "green");
		t("ciStatus does not apply the policy's paths to a PR in another repo", (await ciStatus(otherPr, { run: viaRun, repoDir: repo })).state === "not-run");
		t("a failing Vercel status on a PR in another repo still blocks", (await ciStatus(otherPr, { run: (args) => (args.includes("graphql") ? page([cr("test", "SUCCESS"), sc("Vercel", "FAILURE")], null) : viaRun(args)), repoDir: repo })).state === "red");
		writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  ready:\n    ci:\n      scoped_checks:\n        - name: \"(\"\n          paths: [\"a\"]\n          why: \"x\"\n");
		let bad = "";
		try { await scopedRules(repo); } catch (e) { bad = e.message; }
		t("scopedRules: an invalid policy throws and is never ignored", /scoped_checks/.test(bad), bad);
		rmSync(repo, { recursive: true, force: true });
	}
	console.log(`ci-ran self-test: ${pass} passed, ${fail} failed`);
	return fail === 0 ? 0 : 1;
}

function arg(name) {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : null;
}

async function main() {
	if (process.argv.includes("--self-test")) process.exit(await selfTest());
	try {
		let r;
		const repoDir = arg("repo-dir") ?? process.cwd();
		if (arg("rollup-file")) {
			const { head, nodes } = fromResponses([JSON.parse(readFileSync(arg("rollup-file"), "utf8"))]);
			const rules = await scopedRules(repoDir);
			const files = arg("files-file") ? JSON.parse(readFileSync(arg("files-file"), "utf8")) : null;
			r = classify(nodes.map(normalize), { head, expectedHead: arg("head"), scope: rules.length ? { rules, files } : null });
		} else if (arg("pr")) r = await ciStatus(arg("pr"), { expectedHead: arg("head"), repoDir });
		else throw new Error("pass --pr <url|n> or --rollup-file <json>");
		console.log(JSON.stringify(r, null, 2));
		console.log(`CI: ${r.state} — ${r.reason}`);
		process.exit(r.state === "green" ? 0 : 1);
	} catch (e) {
		console.error(`ci-ran: ${e.message}`);
		process.exit(2);
	}
}

const isMain = (() => {
	try {
		return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
})();
if (isMain) main();
