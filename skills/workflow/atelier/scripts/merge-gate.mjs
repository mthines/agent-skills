#!/usr/bin/env node
// merge-gate.mjs — atelier's deterministic merge gate (rules/merge-gate.md).
//
// Refuses a merge when CI did not run green on the PR's current head, when the diff is user-visible
// and the PR body has no deployment-verify contract that names a flag (a small change the author
// classed with an `atelier:no-flag` marker is the exception, unless a hard trigger hits), when a repo with a hosted
// production service gets a PR with neither a contract nor a `deployment-verify:none` opt-out, or when
// the PR's verify report does not show every acceptance criterion proven (the proof half), or when a review
// thread is still unresolved on the head (the threads half).
// Owns no detector of its own:
//   CI ran green  = prepare's scripts/ci-ran.mjs (ciStatus/classify), read at the head right now
//   user-visible  = ui-verify's scripts/is-ui-diff.mjs, run by path
//   flag contract = deployment-verify's parseContract() from scripts/tick.mjs
//   proof         = aw-verify's checkReport() from scripts/verify-comment.mjs (the `--check` gate), plus
//                   mediaFreshnessProblems() (the same file) so a re-stamped proof whose screenshots were never
//                   recaptured since a UI-touching diff refuses the same way an unproven criterion does
//   threads       = prepare's scripts/threads.mjs (threadStatus/classify), read at the head right now
//
//   node merge-gate.mjs --pr <n|url>                          files, body, and CI via gh
//   node merge-gate.mjs --pr <n|url> --early                  the contract, and a verify report in the template shape; no CI read,
//                                                             no --proven (atelier's early gate after Build)
//   node merge-gate.mjs --pr <n|url> --contract-only          the contract half only (decision-log's user_visible fill)
//   node merge-gate.mjs --files "a.tsx,b.md" --body-file <f> (--rollup-file <json> | --early | --contract-only)   offline;
//                                                             add --comments-file <json array of bodies> for a report in a comment
//                                                             add --threads-file <json> (threads.mjs's saved graphql response) for the threads half
//   add --surface-json '<json>' | --surface-file <path>       forwarded to is-ui-diff; without either,
//                                                             the surface in <repo-dir>/.agents/aw/ui.yml is used
//   add --files-json <path>                                   offline: `gh pr view --json files` (path, additions, deletions, changeType),
//                                                             what the no-flag triggers count; without it a no-flag marker is refused
//   add --repo-dir <path>                                     where .agents/aw/ lives (default: cwd)
//   node merge-gate.mjs --self-test
//
// Prints one JSON object, then a final line `MERGE_GATE: pass|refuse — <reason>`.
// Exit: 0 pass, 1 refuse, 2 error. Adds what it saw to the open atelier run's telemetry (telemetry.mjs).

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { atelierConfig, legacyMergeValue } from "./config.mjs";
import { globToRegExp, isMain, makeTester, parseArgs, skillDir } from "./lib.mjs";
import { repoHasCi, repoMatchesPr } from "./preflight.mjs";
import { markGate } from "./telemetry.mjs";

export const CONTRACT_DOC = "skills/testing/deployment-verify/rules/contract.md";

function uiVerifyScript() {
	return join(skillDir("ui-verify", "testing", "UI_VERIFY_DIR"), "scripts", "is-ui-diff.mjs");
}

function prepareModule(file) {
	return import(pathToFileURL(join(skillDir("prepare", "delivery", "PREPARE_DIR"), "scripts", file)).href);
}

// CI at the PR's current head, through prepare's own definition of "CI ran"; `run` is injectable for tests.
export async function ciCheck(pr, { run } = {}) {
	const { ciStatus } = await prepareModule("ci-ran.mjs");
	return ciStatus(pr, run ? { run } : {});
}

// The same decision from a saved `gh api graphql` response of ci-ran.mjs's query (offline mode).
export async function ciFromRollup(json) {
	const { classify, fromResponses, normalize } = await prepareModule("ci-ran.mjs");
	const { head, nodes } = fromResponses([json]);
	return classify(nodes.map(normalize), { head });
}

// Review threads at the PR's current head, through prepare's threads.mjs; `run` is injectable for tests.
export async function threadsCheck(pr, { run, expectedHead = null } = {}) {
	const { threadStatus } = await prepareModule("threads.mjs");
	return threadStatus(pr, { ...(run ? { run } : {}), expectedHead });
}

// The same decision from a saved `gh api graphql` response of threads.mjs's query (offline mode).
export async function threadsFromResponse(json, { expectedHead = null } = {}) {
	const { classify, fromResponses } = await prepareModule("threads.mjs");
	const { head, nodes } = fromResponses([json]);
	return classify(nodes, { head, expectedHead });
}

const THREADS_HOW = {
	open: "Record this on Ready (failed), then run /atelier <pr> again: --next returns ready, and Ready runs prepare, whose implement-suggestion --resolve-all applies and resolves the threads. A thread only a human can answer: record Ready hold with Needs you: <thread link>, never merge past it.",
	pending: "The head moved while the gate read it: run the gate again on the new head.",
};

// A merge needs every review thread resolved on this head; an unresolved thread, outdated or not, is refused.
export function decideThreads(th) {
	if (th.state === "clear") return null;
	return { decision: "refuse", reason: `review threads ${th.state}: ${th.reason}`, how: THREADS_HOW[th.state] ?? THREADS_HOW.open };
}

// The proof half: aw-verify's own end-of-run gate over the PR body and its comments (newest first).
// Returns the problems `verify-comment.mjs --check --proven --media-fresh` would print; [] means `report complete`.
// --proven: a complete report can still say ❌ Not verified or ⛔ Blocked, which a merge must refuse.
// `proven: false` (the early gate) asks only that the report exists in the template shape: right after Build, before
// Ready's fixes move the head, a verdict tied to a head (or its media's freshness) is not yet the question, so
// media freshness is checked only alongside --proven, never under --early.
// `repoDir`/`surfaceJson`/`surfaceFile` feed mediaFreshnessProblems the same `git diff` and is-ui-diff.mjs
// classifier the contract half already resolved for `isUI`, so a stale screenshot is judged by the one UI-file
// definition this gate uses everywhere, never a second guess.
export async function proofCheck({ body, comments = [], ui = false, head = null, proven = true, repoDir = null, surfaceJson = null, surfaceFile = null }) {
	const { checkReport, provenProblems, mediaFreshnessProblems } = await import(pathToFileURL(join(skillDir("aw-verify", "testing", "AW_VERIFY_DIR"), "scripts", "verify-comment.mjs")).href);
	const media = proven && repoDir ? mediaFreshnessProblems(body, comments, { head, diffFiles: gitDiffFiles(repoDir), classify: (files) => userVisible(files, { surfaceJson, surfaceFile }) }) : [];
	return [...checkReport(body, comments, { ui }), ...(proven ? provenProblems(body, comments, { head }) : []), ...media];
}

// The real `diffFiles` mediaFreshnessProblems takes: changed paths between a stale media item's own capture
// sha and the PR's live head, from the PR's checkout at `repoDir`. Returns null (never proof, by design — see
// aw-verify's mediaFreshnessProblems doc comment) when `repoDir` is not a checkout `git` can read.
function gitDiffFiles(repoDir) {
	if (!existsSync(join(repoDir, ".git"))) return null;
	return (sha, head) => {
		const r = spawnSync("git", ["diff", "--name-only", `${sha}...${head}`], { cwd: repoDir, encoding: "utf8" });
		if (r.status !== 0) throw new Error((r.stderr || r.stdout || "git diff failed").trim().split("\n")[0]);
		return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
	};
}

// A merge needs proof that every acceptance criterion holds: the PR's verify report, ticked, in the template shape.
export function decideProof(problems, { ui = false, early = false } = {}) {
	if (!problems?.length) return null;
	const more = problems.length > 1 ? ` (+${problems.length - 1} more)` : "";
	const run = ui ? "/aw-verify run preview <pr>: a UI diff" : "/aw-verify run checks <pr>: no UI file, so recorded test runs prove each criterion";
	return {
		decision: "refuse",
		reason: `no proof the criteria hold: ${problems[0]}${more}`,
		how: [
			early ? `Still in Build: run ${run.split(":")[0]} now (${run}),` : `Record this on Ready (failed), then run /aw-verify on <pr> (${run}),`,
			early ? `until verify-comment.mjs --pr <pr> --check${ui ? " --ui" : ""} prints \`report complete\`, then run this early gate again. What the report lacks:`
				: `until verify-comment.mjs --pr <pr> --check${ui ? " --ui" : ""} --proven prints \`report complete\`, then re-run /atelier <pr>. What the report lacks:`,
			...problems.map((p) => `  - ${p}`),
		].join("\n"),
		proof: problems,
	};
}

function deploymentVerifyModule(file) {
	return import(pathToFileURL(join(skillDir("deployment-verify", "testing", "DEPLOYMENT_VERIFY_DIR"), "scripts", file)).href);
}

// The repo's learned UI surface, as is-ui-diff takes it; ui.yml is parsed with deployment-verify's YAML reader.
export async function repoSurface(repoDir) {
	const path = join(repoDir, ".agents", "aw", "ui.yml");
	if (!existsSync(path)) return null;
	const { parseYaml } = await deploymentVerifyModule("yaml-lite.mjs");
	const surface = parseYaml(readFileSync(path, "utf8"))?.surface;
	return surface ? JSON.stringify(surface) : null;
}

// Runs is-ui-diff by path; its `UI_DIFF:` line is the answer, never its exit code.
export function userVisible(files, { surfaceJson, surfaceFile } = {}) {
	const args = [uiVerifyScript(), "--files", files.join(",")];
	if (surfaceJson) args.push("--surface-json", surfaceJson);
	if (surfaceFile) args.push("--surface-file", surfaceFile);
	const r = spawnSync(process.execPath, args, { encoding: "utf8" });
	const line = (r.stdout || "").match(/^UI_DIFF: (yes|no)$/m);
	if (!line) throw new Error(`is-ui-diff gave no UI_DIFF line: ${(r.stderr || r.stdout || "").trim().slice(0, 200)}`);
	let matched = [];
	try {
		matched = JSON.parse(r.stdout.slice(0, line.index)).matched?.map((m) => m.path) ?? [];
	} catch {
		/* the JSON is informational; the line decides */
	}
	return { isUI: line[1] === "yes", matched };
}

// deployment-verify's own parse and validation: a contract the gate passes is one /deployment-verify accepts,
// except for the flag's provider. The gate asks "behind a flag a human can turn off", not "can
// /deployment-verify step it": with no matching provider in release.yml (or no release.yml, or
// `providers: []`), or a contract that names no provider, passes with NO_PROVIDER_WARNING and the cohort, which only a provider
// can split on, is not required. Every other validateContract() failure still refuses.
// A release.yml that exists but does not load refuses, because /deployment-verify would stop on it too.
export const NO_PROVIDER_WARNING = "deployment-verify cannot step this flag here: no provider; a human flips it";

export async function flagContract(body, repoDir = process.cwd()) {
	const { parseContract, loadConfig, validateContract } = await deploymentVerifyModule("tick.mjs");
	const { contract, error } = parseContract(body || "");
	const parsed = !error && contract && typeof contract === "object";
	let config;
	const releaseDir = join(repoDir, ".agents", "aw");
	if (existsSync(join(releaseDir, "release.yml")) || existsSync(join(releaseDir, "release.json"))) {
		try {
			config = loadConfig((parsed && contract.env) || "production", { cwd: repoDir });
		} catch (e) {
			// An unparsed contract has no environment to load: the refusal below names the parse failure instead.
			if (parsed) return { has: false, missing: "invalid", detail: e.message, providers: [] };
		}
	} else {
		const { DEFAULT_THRESHOLDS } = await deploymentVerifyModule("decide.mjs");
		config = { flags: { providers: [] }, thresholds: DEFAULT_THRESHOLDS };
	}
	const providers = (config?.flags?.providers || []).map((p) => p.name).filter(Boolean);
	// A `rollout: pr` provider splits no traffic, so a refusal asks for a cohort only when another provider could.
	const cohort = (config?.flags?.providers || []).some((p) => p?.name && p.rollout !== "pr");
	// Exposed for the door-tier checks below: `reversibility` (does a flag-contained door's contract keep its
	// automatic flag-off rollback active?) and `rootSpans` (does a before/after contract actually watch a span
	// this diff touches, for the large-two-way-door bypass). Both are the raw contract's own fields, never
	// re-derived, so the gate reads exactly what a human reviewing the contract would read.
	const out = (r) => ({ ...r, providers, cohort, reversibility: parsed ? (contract.reversibility ?? null) : null, rootSpans: parsed && Array.isArray(contract.root_spans) ? contract.root_spans : [] });
	if (error) return out({ has: false, missing: error.startsWith("no contract") ? "contract" : "valid-json", detail: error });
	if (!parsed) return out({ has: false, missing: "valid-json", detail: "the contract is not a JSON object" });
	const key = contract.flag?.key;
	// A contract with no flag is measured before/after the deploy: valid for a non-UI diff in a hosted repo, never for a UI one.
	if (typeof key !== "string" || !key.trim()) return out({ has: false, missing: "flag", detail: "the contract names no flag", noFlag: !contract.flag && config ? !validateContract(contract, config) : false, noFlagDetail: config ? validateContract(contract, config) : null });
	const steppable = providers.includes(contract.flag.provider);
	// A provider name release.yml does not declare, in a repo that declares some, is a typo, not "no provider":
	// passing it would silently drop the stepped rollout the author asked for.
	if (!steppable && providers.length && contract.flag.provider) {
		return out({ has: false, missing: "invalid", detail: `unknown provider ${contract.flag.provider} (release.yml declares ${providers.join(", ")})` });
	}
	// No provider to step it: validate the rest against a stand-in provider, and a cohort nobody can split on is not asked for.
	const checked = steppable ? contract : { ...contract, cohort: contract.cohort ?? { unused: "no provider" } };
	const checkedConfig = steppable ? config : { ...config, flags: { ...config.flags, providers: [{ name: contract.flag.provider }] } };
	const invalid = validateContract(checked, checkedConfig);
	if (invalid) return out({ has: false, missing: "invalid", detail: invalid });
	return out({ has: true, flag: key, warning: steppable ? null : NO_PROVIDER_WARNING });
}

// A repo whose release.yml production environment detects its deploys has a service deployment-verify can watch.
// `detect: manual`, no release.yml, or one that does not load → not hosted: today's rule (a contract only for a UI diff).
export async function hostedRepo(repoDir = process.cwd()) {
	const releaseDir = join(repoDir, ".agents", "aw");
	if (!existsSync(join(releaseDir, "release.yml")) && !existsSync(join(releaseDir, "release.json"))) return false;
	const { loadConfig } = await deploymentVerifyModule("tick.mjs");
	try {
		const detect = loadConfig("production", { cwd: repoDir }).environment?.deploy?.detect;
		return Boolean(detect) && detect !== "manual";
	} catch {
		return false;
	}
}

// `<!-- deployment-verify:none — <reason> -->`: the author's word that the change deploys nothing to watch.
export const OPT_OUT_RE = /<!--\s*deployment-verify:none\b\s*[—–-]*\s*([\s\S]*?)\s*-->/;
export function optOut(body) {
	const m = (body || "").match(OPT_OUT_RE);
	return m ? { reason: m[1].trim() } : null;
}

// Reversibility decides whether a diff needs a flag (rules/flag-policy.md § Two-way and one-way doors).
// A two-way door is undone by a plain revert with nothing left over, so it ships with no flag: the author
// names it with the no-flag marker, and the class is illustrative, not a closed list — any word plus a real
// reason passes by default (a repo that wants the old closed-list discipline sets `flag_policy.classes`).
// A one-way door is hard to reverse or has consequences on revert, so it ships only behind a flag and/or with
// a human's `--human-verified` approval, whatever class the author gave it: the gate's own mechanical signals
// (below) decide this half, because an author's word that a change is "just a reorder" is the very thing a
// migration hiding under that label would also say. These six are the everyday two-way-door examples, kept as
// the default illustration in docs and error messages; they are not the enum the gate checks.
export const NO_FLAG_CLASSES = ["bugfix", "copy", "style", "a11y", "refactor", "internal", "already-flagged"];
// The three one-way-door tiers (rules/flag-policy.md § The one-way tiers), ordered from least to most strict.
// "two-way" sorts below all three so a hard trigger always outranks the absence of one; "n/a" is a separate
// state (no door question applies at all) and is never compared against a real tier by maxTier/hardTier below.
//   one-way-flag-contained — the risky behavior sits behind a default-off flag with no effect until it is on;
//     Atelier may ship it autonomously (merge flag-off, deploy, verify, flip, verify again, auto-revert on a
//     failed verify) once the contract proves it can: `reversibility` must be "flag" (or omitted, which
//     deployment-verify already treats as "flag" for a contract that carries one).
//   one-way-outward — an effect that reaches outside this deploy (an email sent, a webhook fired, a row written
//     to another service) ships flag-off the same as a two-way door, but the flip itself needs a human: Atelier
//     never runs deployment-verify's stepping controller for this tier, so nothing flips until a person runs
//     /deployment-verify by hand, the same way it already works for every flagged change today.
//   one-way-irreversible — destructive migrations and data rewrites, data deletion, a breaking public API or
//     schema change, and auth/billing/permission changes: a flag does not make reverting these free (the rows
//     a migration already ran stay changed whether or not the flag that gated the code path is off), so a
//     flag contract alone never passes one — a human's `--human-verified` approval is required before the merge,
//     whether or not the diff also carries a flag.
export const DOOR_TIER_ORDER = ["two-way", "one-way-flag-contained", "one-way-outward", "one-way-irreversible"];
function tierRank(t) {
	const i = DOOR_TIER_ORDER.indexOf(t);
	return i === -1 ? 0 : i;
}
// The stricter of two tiers — mechanical signals and the author's marker only ever raise the bar, so every
// place that combines more than one trigger's tier picks the max, never an average or the first one seen.
export function maxTier(a, b) {
	return tierRank(b) > tierRank(a) ? b : a;
}
// The overall tier of a list of hard (non-size) trigger tiers: the strictest one that fired, or "two-way" when
// the list is empty (no hard trigger at all — the caller decides what "two-way" means for its own context,
// since a diff with a flag contract but no trigger still reads as a one-way door at the `decide()` level).
export function hardTier(hardTiers) {
	return (hardTiers || []).reduce((acc, t) => maxTier(acc, t), "two-way");
}
// Path globs that are a schema or API-contract file on their own, whatever the diff's class or size: another
// service has already read this contract, so a plain revert of the file does not undo what it already did —
// rules/flag-policy.md § The one-way tiers. Always `one-way-irreversible`: unlike a migration (below),
// the gate has no mechanical way to tell a breaking schema change from a backward-compatible one, so it never
// guesses safe. Checked against every changed file, not only the UI-matched ones, because most of these never
// match is-ui-diff.mjs's surface at all.
export const DEFAULT_ONE_WAY_GLOBS = ["**/schema.prisma", "**/*.proto", "**/openapi*.yaml", "**/openapi*.yml", "**/openapi*.json", "**/*.graphql", "**/*.gql"];
// Migration and raw-data files: a one-way door too, but one the gate can partly tell apart by content
// (classifyMigration, below) — an additive migration (a new nullable column, a new table, a new index) is
// `one-way-flag-contained`; a destructive one (a drop, a truncate, a delete, a rename) or content the gate
// could not classify is `one-way-irreversible`, because "additive ones ... can count as flag-contained" is a
// concession the user asked for explicitly, not a default the gate extends to everything it cannot read.
export const DEFAULT_MIGRATION_GLOBS = ["**/migrations/**", "**/migrate/**", "**/*.sql"];
// Files whose presence in the diff the gate reads as "a redirect for the removed route lives here" (it never
// reads what the file says, only that the author touched the place redirects live) — rules/flag-policy.md §
// Removed route. API route handlers are a separate glob list from page routes: their callers are programs,
// not a browser that gets a 404 page, so losing one is its own trigger, never folded into "removed route".
export const DEFAULT_REDIRECT_GLOBS = ["**/next.config.*", "**/vercel.json", "**/_redirects", "**/redirects.json", "**/netlify.toml"];
export const DEFAULT_API_ROUTE_GLOBS = ["**/api/**/route.{ts,js,mjs,jsx,tsx}", "**/pages/api/**", "**/app/api/**"];
// Auth, billing, and permission paths (rules/flag-policy.md § The one-way tiers): `one-way-irreversible` by
// default, the same reasoning as the schema globs above — a flag can hide the code path, but an auth check
// that already ran, a charge that already went through, or a permission already granted is not undone by
// flipping it back off. A changed *code path* here is the one narrow exception (flagTriggers' billingAuth
// block, below): fully behind a declared flag, nothing in it runs at all until a human flips that flag on, so
// it is contained the same way an additive migration is — the flag-off merge itself does nothing irreversible.
// Never downgraded, whatever the flag says, because nothing mechanical tells them apart from a code path that
// merely touches these directories: a migration or raw-data file under one of these globs (also matched by
// `migrationGlobs`, or whose extension is not an ordinary source-code one — CODE_EXT_RE below), and anything
// matched with no declared flag at all — "signals only upgrade, never downgrade" (rules/flag-policy.md § The
// one-way tiers) means the glob match's default stays the strictest reading, not a guess that a non-code file
// is safe to contain.
// Deliberately no generic "billing" glob: "billing" is a common, ordinary-sounding path segment (this very
// file's own self-tests use `src/app/billing/page.tsx` as a plain route fixture), so a bare `**/billing/**`
// would false-positive on routine route and page changes far more often than it would catch a real charge or
// entitlement path. `**/payments/**` and the more specific entries below name the risk without that collision.
export const DEFAULT_BILLING_AUTH_GLOBS = ["**/payments/**", "**/permissions/**", "**/rbac/**", "**/entitlements/**", "**/auth/**"];
// A billing/auth path is contained only when it also reads as source code: anything else — a migration (this
// file's own migrationGlobs), or any extension that is not an ordinary source-code one (.sql, .yml, .yaml,
// .json, .csv, .toml, no extension at all, …) — is permission-grant data, role/entitlement data, or billing
// config/pricing: it takes effect on deploy the moment the file lands, with no runtime check a flag could
// gate, so a flag cannot contain it. The default stays the conservative "not code" reading for an extension
// this list does not recognize, same as `classifyMigration`'s "unknown" never guessing additive.
const CODE_EXT_RE = /\.(mjs|cjs|jsx?|tsx?|py|rb|go|java|kt|kts|rs|php|cs|scala)$/i;

// A Storybook-only UI file (`*.stories.*`, or Storybook's own `.storybook/` config) changes no production UI:
// it counts against no size limit, and `gate.story_lines` carries its lines. A folder merely named `stories/`
// is not enough: a product can have a "stories" feature, and its files must not escape the limits.
const STORY_RE = /\.stories\.[^/]+$|(?:^|\/)\.storybook\//i;

// A refusal whose only open trigger is a size limit (the two `sizeHits` lines `flagTriggers` writes): the change
// itself is not in question, a threshold is. state.mjs reads this to say so on the comment; a hard trigger beside
// the size line, or a one-way reason that merely uses the same words, is never size-only.
const SIZE_HIT_RE = /^\d+ (?:changed UI lines|new UI files), over the limit of \d+$/;
export function isSizeOnlyRefusal(reason) {
	const hits = /^(?:MERGE_GATE: refuse — )?user-visible diff, a flag is required: (.+)$/.exec(String(reason ?? "").trim())?.[1];
	return Boolean(hits) && hits.split("; ").every((h) => SIZE_HIT_RE.test(h));
}

// Outward side effects (rules/flag-policy.md § The one-way tiers): an email, a webhook, or data written to
// another service, where the flag-off merge is as safe as any two-way door but the flip itself needs a human
// to have looked, because a bad rollout here cannot be un-sent. A repo whose own paths do not match this
// default list declares its own in `.agents/aw/merge.yml` (`flag_policy.outward_globs`), or an author names the
// effect directly with `<!-- atelier:one-way:outward — <why> -->` (rules/flag-policy.md § Author-declared one-way doors).
export const DEFAULT_OUTWARD_GLOBS = ["**/emails/**", "**/mailers/**", "**/webhooks/**", "**/notifications/**"];
export const DEFAULT_FLAG_POLICY = {
	maxUnflaggedLines: 150,
	maxNewUiFiles: 2,
	// Next.js App Router page files only. A bare "**/pages/**" used to sit here for the old Pages
	// Router convention, but it matches any directory literally named "pages" anywhere in a repo —
	// including a feature-folder convention unrelated to routing (dash0hq/dash0's
	// `pages/agent0-page/components/...`) — and false-flagged an added test file there as a new
	// route. A repo still on the Pages Router declares its own narrower pattern in
	// `.agents/aw/merge.yml`'s `flag_policy.route_globs`.
	routeGlobs: ["**/app/**/page.tsx", "**/app/**/page.ts", "**/app/**/page.jsx", "**/app/**/page.js"],
	alwaysFlag: [],
	oneWayGlobs: DEFAULT_ONE_WAY_GLOBS,
	migrationGlobs: DEFAULT_MIGRATION_GLOBS,
	redirectGlobs: DEFAULT_REDIRECT_GLOBS,
	apiRouteGlobs: DEFAULT_API_ROUTE_GLOBS,
	billingAuthGlobs: DEFAULT_BILLING_AUTH_GLOBS,
	outwardGlobs: DEFAULT_OUTWARD_GLOBS,
	// Documents which query/URL-state params are public API, for a human or Intake to check a removed or
	// renamed one against (rules/flag-policy.md § Removed route, case d) — a file list alone cannot see a
	// parameter change, so this list is read by nothing in this file; it exists so the repo has somewhere
	// to declare the answer instead of an agent guessing it.
	publicUrlParams: [],
	classes: NO_FLAG_CLASSES,
	classesRestricted: false,
	requireFlag: false,
};
export const NO_DEPLOY_VERIFY_WARNING = "no deploy verify runs here: nothing watches this change after the merge";

// `stages.merge.flag_policy` from .agents/aw/atelier.yml, else `flag_policy` from the legacy .agents/aw/merge.yml (also
// when atelier.yml exists but sets none), over the defaults; neither → defaults. A value that cannot be read throws:
// the gate then exits 2 and never merges on a policy it misread.
export async function loadFlagPolicy(repoDir) {
	const legacy = await legacyMergeValue(repoDir, "stages.merge.flag_policy", "flag_policy");
	if (legacy) return flagPolicyFrom(legacy, ".agents/aw/merge.yml flag_policy");
	const cfg = await atelierConfig(repoDir);
	return cfg ? flagPolicyFrom(cfg.stages?.merge?.flag_policy, ".agents/aw/atelier.yml stages.merge.flag_policy") : DEFAULT_FLAG_POLICY;
}

function flagPolicyFrom(raw, label) {
	if (!raw) return DEFAULT_FLAG_POLICY;
	const list = (v) => (v === undefined || v === null ? undefined : (Array.isArray(v) ? v : [v]).map(String));
	const number = (v, what) => {
		if (v === undefined || v === null) return undefined;
		const n = Number(v);
		if (!Number.isFinite(n) || n < 0) throw new Error(`${label}.${what} must be a non-negative number, got ${v}`);
		return n;
	};
	// Narrowing `classes:` restores the old closed-list discipline for a repo that wants it; leaving it unset
	// keeps the class open (any word plus a reason), because the mechanical one-way signals are the real guard.
	const classes = list(raw.classes);
	const unknown = (classes ?? []).filter((c) => !NO_FLAG_CLASSES.includes(c));
	if (unknown.length) throw new Error(`${label}.classes has unknown ${unknown.join(", ")} (one of ${NO_FLAG_CLASSES.join(", ")})`);
	if (raw.require_flag !== undefined && raw.require_flag !== "always") throw new Error(`${label}.require_flag must be "always", got ${raw.require_flag}`);
	return {
		maxUnflaggedLines: number(raw.max_unflagged_lines, "max_unflagged_lines") ?? DEFAULT_FLAG_POLICY.maxUnflaggedLines,
		maxNewUiFiles: number(raw.max_new_ui_files, "max_new_ui_files") ?? DEFAULT_FLAG_POLICY.maxNewUiFiles,
		routeGlobs: list(raw.route_globs) ?? DEFAULT_FLAG_POLICY.routeGlobs,
		alwaysFlag: list(raw.always_flag) ?? DEFAULT_FLAG_POLICY.alwaysFlag,
		oneWayGlobs: list(raw.one_way_globs) ?? DEFAULT_FLAG_POLICY.oneWayGlobs,
		migrationGlobs: list(raw.migration_globs) ?? DEFAULT_FLAG_POLICY.migrationGlobs,
		redirectGlobs: list(raw.redirect_globs) ?? DEFAULT_FLAG_POLICY.redirectGlobs,
		apiRouteGlobs: list(raw.api_route_globs) ?? DEFAULT_FLAG_POLICY.apiRouteGlobs,
		billingAuthGlobs: list(raw.billing_auth_globs) ?? DEFAULT_FLAG_POLICY.billingAuthGlobs,
		outwardGlobs: list(raw.outward_globs) ?? DEFAULT_FLAG_POLICY.outwardGlobs,
		publicUrlParams: list(raw.public_url_params) ?? DEFAULT_FLAG_POLICY.publicUrlParams,
		classes: classes ?? DEFAULT_FLAG_POLICY.classes,
		classesRestricted: classes !== undefined,
		requireFlag: raw.require_flag === "always",
	};
}

// Whether the proof half (acceptance criteria + a verify report, including a UI diff's ui-verify spec
// block) is enforced for this repo at all. This is config-driven, not universal: a repo carries no
// criteria format and no stack to verify against until it sets aw-verify up for itself (a missing
// .agents/aw/environments.yml means, by aw-verify's own rules/config.md, "the suite is not set up"), so
// the gate never invents the requirement for a repo that never configured it — it reports proof as not
// required instead of refusing forever. An explicit atelier.yml stages.ready.proof (else the legacy merge.yml
// stage_requirements.proof, also when atelier.yml sets none) always wins, in either direction, over environments.yml.
export async function proofRequired(repoDir) {
	const legacy = await legacyMergeValue(repoDir, "stages.ready.proof", "stage_requirements.proof");
	if (legacy !== undefined) {
		if (legacy !== "always" && legacy !== "never") throw new Error(`.agents/aw/merge.yml stage_requirements.proof must be "always" or "never", got ${legacy}`);
		return legacy === "always";
	}
	const proof = (await atelierConfig(repoDir))?.stages?.ready?.proof;
	if (proof === "always" || proof === "never") return proof === "always";
	return existsSync(join(repoDir, ".agents", "aw", "environments.yml"));
}

// `gh pr view --json files` ([{ path, additions, deletions, changeType }]) as { [path]: { status, additions, deletions } }.
// `previousPath` (from `gh api .../pulls/<n>/files`'s `previous_filename`, or a caller's own `previousPath`) is
// optional and powers the dynamic-segment-shape check in routeChangeTriggers() below; a caller with no source
// for it (the plain `gh pr view --json files` the live `--pr` path reads) simply leaves every file without one,
// and that one check is skipped — the renamed-without-redirect check below needs no previous path at all.
export function diffStats(input) {
	const files = Array.isArray(input) ? input : input?.files;
	return Object.fromEntries((files || []).map((f) => [f.path, { status: String(f.changeType || f.status || "").toLowerCase(), additions: Number(f.additions) || 0, deletions: Number(f.deletions) || 0, previousPath: f.previousPath ?? f.previous_filename ?? null }]));
}

// A route's dynamic segments, in order: `/checks/[id]/page.tsx` → `["[id]"]`. Two paths with the same segment
// *names* in the same order are the same route shape; anything else (`[id]` → `[slug]`, one more or fewer
// segment) is a shape change, and an old link built from the old shape no longer resolves.
function bracketSegments(path) {
	return String(path).match(/\[[^\]]*\]/g) || [];
}

// Routes and API handlers, precisely (rules/flag-policy.md § Removed route). Four mechanical cases, all
// one-way doors a plain revert does not undo for someone who already has the old URL:
//  (a) a route file is deleted, or renamed/moved, and the PR adds no redirect for it (a `redirectGlobs` file
//      touched anywhere in the diff counts as "added a redirect" — the gate does not read what the redirect
//      says, only that the author touched the place redirects live).
//  (b) a route file is renamed and its dynamic segments change shape (`[id]` → `[slug]`), even with a
//      redirect: a redirect from the old path still breaks whatever used the old segment *name*.
//      Needs `stats[path].previousPath`; silently skipped when a caller has no source for it (diffStats()'s doc).
//  (c) an API route handler (`apiRouteGlobs`) is deleted or renamed — its own trigger, named "API route" rather
//      than folded into "removed route", because its callers are programs, not browsers with a 404 page.
//  (d) a public URL query/state parameter is removed or renamed — mechanical detection needs the diff's content,
//      which a file list cannot give; this case is a documented limit, not implemented here (see flag-policy.md).
function routeChangeTriggers({ files, stats, policy }) {
	const any = (p, globs) => globs.map(globToRegExp).some((re) => re.test(p));
	const hits = [];
	const redirectTouched = files.some((p) => any(p, policy.redirectGlobs));
	const gone = files.filter((p) => ["removed", "renamed"].includes(stats[p]?.status) && any(p, policy.routeGlobs));
	if (gone.length && !redirectTouched) hits.push(`removed route ${gone[0]}${gone.length > 1 ? ` (+${gone.length - 1} more)` : ""}, no redirect added in this PR, a one-way door on its own`);
	const reshaped = files.filter((p) => stats[p]?.status === "renamed" && stats[p]?.previousPath && any(p, policy.routeGlobs) && JSON.stringify(bracketSegments(stats[p].previousPath)) !== JSON.stringify(bracketSegments(p)));
	if (reshaped.length) hits.push(`${reshaped[0]}'s dynamic segment changed shape from \`${stats[reshaped[0]].previousPath}\`${reshaped.length > 1 ? ` (+${reshaped.length - 1} more)` : ""}, a one-way door for anyone with the old URL`);
	const apiGone = files.filter((p) => ["removed", "renamed"].includes(stats[p]?.status) && any(p, policy.apiRouteGlobs));
	if (apiGone.length) hits.push(`API route ${apiGone[0]}${apiGone.length > 1 ? ` (+${apiGone.length - 1} more)` : ""} removed or moved, a one-way door for its callers`);
	return hits;
}

// A migration/SQL file's new content, read from the checkout at `repoDir` — the same local-checkout
// assumption the rest of this file already makes (gitDiffFiles, hostedRepo, loadFlagPolicy all read
// `repoDir` directly). `null` when the content cannot be read: the file was removed (nothing left to read),
// `repoDir` was not given (an offline `--files` run with no checkout), or the path does not exist there for
// any other reason. `null` always classifies as "unknown" below, never as "additive" — the gate never assumes
// a migration is safe because it could not check.
function readMigrationContent(repoDir, path) {
	if (!repoDir) return null;
	try {
		return readFileSync(join(repoDir, path), "utf8");
	} catch {
		return null;
	}
}

// Additive vs. destructive, by content (rules/flag-policy.md § Migrations, precisely): "additive" only when
// the file contains a recognized additive statement and nothing that looks destructive; "destructive" when a
// drop, truncate, delete, rename, or a NOT NULL added to an existing column shows up; "unknown" — content the
// gate could not read, or recognized neither as additive nor destructive — reads the same as "destructive" at
// every call site, because a migration this check cannot explain is never assumed to be the safe kind. This is
// deliberately narrow: a stored procedure, a raw UPDATE, or a vendor-specific DDL form is "unknown", not a
// false "additive".
const DESTRUCTIVE_MIGRATION_RE = /\b(DROP\s+(TABLE|COLUMN|INDEX|CONSTRAINT|DATABASE|SCHEMA)|TRUNCATE(?:\s+TABLE)?|DELETE\s+FROM|RENAME\s+(COLUMN|TABLE|TO)|ALTER\s+COLUMN\s+\S+\s+SET\s+NOT\s+NULL|UPDATE\s+\S+\s+SET)\b/i;
const ADDITIVE_MIGRATION_RE = /\b(CREATE\s+TABLE|ADD\s+COLUMN|CREATE\s+(UNIQUE\s+)?INDEX)\b/i;
export function classifyMigration(content) {
	if (content == null) return "unknown";
	if (DESTRUCTIVE_MIGRATION_RE.test(content)) return "destructive";
	if (ADDITIVE_MIGRATION_RE.test(content)) return "additive";
	return "unknown";
}

// The hard triggers: why this diff needs a flag (or a human's --human-verified) whatever the author says. [] = none hit.
// `null` = unknown (no stats, a file missing from them, or a file with no change type): the caller fails closed.
// Unlike the old UI-only reading, these run on every diff, UI or not: a migration or an always-flag path is a
// one-way door whether or not it also happens to touch a pixel, so it must not pass just because is-ui-diff.mjs
// (which was built to answer "is there a pixel to see", not "is this reversible") says the diff is not user-visible.
// `matched` are the diff's UI files (is-ui-diff already leaves tests out) — only the size/new-file counts stay
// scoped to them, because those two measure a *user-visible* diff's blast radius; routes, always-flag, and the
// one-way-door globs look at every changed file.
// A route that is renamed or copied into a route glob is a new URL, so it counts as new; a rename adds no code, so it is not a new file.
// `oneWayMarker` is the author's own `<!-- atelier:one-way — <why> -->` declaration (rules/flag-policy.md §
// Author-declared one-way doors): it counts as a hard trigger like any other, so it can only ever raise the
// bar — a `<!-- atelier:no-flag -->` marker on the same PR never reaches `noFlagProblem()` ahead of it, because
// `decide()`/`decideNoFlag()` already check the hard-trigger list before the no-flag marker's own class.
// Tags the array `flagTriggers()` returns with how many of its trailing entries are size-only hits, and with
// the door tier each hard (non-size) hit carries, so `splitTriggers()` can split and grade by provenance
// instead of pattern-matching the rendered message — both non-enumerable so neither shows up in a
// JSON.stringify of the gate's output. Rendering an `atelier:one-way` reason or a migration path into English
// and then testing that English for the words "changed UI lines" was how this used to work, and an author who
// phrased their own one-way reason using those ordinary words (a job change too "over the limit of" what a
// human reviewed, say) would have had it silently reclassified as bypassable; tagging by origin at the point
// each hit is pushed makes that collision impossible instead of merely unlikely.
function tagMeta(hits, meta) {
	if (hits === null) return null;
	for (const [k, v] of Object.entries(meta)) Object.defineProperty(hits, k, { value: v, enumerable: false });
	return hits;
}

export function flagTriggers({ files, matched, stats, policy = DEFAULT_FLAG_POLICY, oneWayMarker = null, repoDir = null, hasFlag = false }) {
	const any = (p, globs) => globs.map(globToRegExp).some((re) => re.test(p));
	const hits = [];
	const tiers = [];
	// Which rule each hit came from (`gate.trigger_kinds` telemetry) — tagged by origin at the point it is
	// pushed, same reasoning as `tiers` above: reading it back from the rendered English would collide with
	// an author's own `atelier:one-way` wording.
	const kinds = [];
	const push = (text, tier, kind) => { hits.push(text); tiers.push(tier); kinds.push(kind); };
	// These need only the file list — a path, never a change type or a line count — so they are checked
	// whether or not `stats` is available below. A migration file is a one-way door regardless of how large
	// the diff is, and an unknown size must never make a path match it already found disappear: the offline
	// CLI (`--files` with no `--files-json`) runs with no stats at all, and a one-way-door file must still
	// refuse there, not silently pass because the gate could not also check the diff's size.
	// `always_flag`'s own tier is "two-way": a repo-declared always-flag path forces a flag (unchanged from
	// before this PR) but, unlike the tiers below, adds no reversibility escalation of its own — once behind
	// a flag it reads as whatever the rest of the diff is, same as any ordinary flagged change.
	if (oneWayMarker) {
		if (oneWayMarker.tier === "invalid") push(`the atelier:one-way marker names an unknown tier \`${oneWayMarker.suffix}\` (one of flag-contained, outward, irreversible)`, "one-way-irreversible", "one_way_marker");
		else if (!oneWayMarker.reason) push("the atelier:one-way marker gives no reason", oneWayMarker.tier, "one_way_marker");
		else push(`the PR is marked atelier:one-way${oneWayMarker.suffix ? `:${oneWayMarker.suffix}` : ""}: ${oneWayMarker.reason}`, oneWayMarker.tier, "one_way_marker");
	}
	const always = files.filter((p) => any(p, policy.alwaysFlag));
	if (always.length) push(`${always[0]} is on the repo's always-flag list${always.length > 1 ? ` (+${always.length - 1} more)` : ""}`, "two-way", "always_flag");
	// A billing/auth code path contained entirely behind a declared flag reads as one-way-flag-contained,
	// same as an additive migration; a migration/data file under the same globs, or any match with no
	// declared flag, keeps the old always-irreversible reading — CODE_EXT_RE's comment above explains why.
	const billingAuth = files.filter((p) => any(p, policy.billingAuthGlobs));
	const billingAuthData = billingAuth.filter((p) => any(p, policy.migrationGlobs) || !CODE_EXT_RE.test(p));
	const billingAuthCode = billingAuth.filter((p) => !billingAuthData.includes(p));
	if (billingAuthData.length) push(`${billingAuthData[0]} is billing/auth data, config, or a migration file — irreversible whatever the flag says${billingAuthData.length > 1 ? ` (+${billingAuthData.length - 1} more)` : ""}`, "one-way-irreversible", "billing_auth");
	if (billingAuthCode.length && hasFlag) push(`${billingAuthCode[0]} is an auth, billing, or permissions code path behind a declared flag — flag-contained${billingAuthCode.length > 1 ? ` (+${billingAuthCode.length - 1} more)` : ""}`, "one-way-flag-contained", "billing_auth");
	else if (billingAuthCode.length) push(`${billingAuthCode[0]} is an auth, billing, or permissions path — irreversible with no declared flag${billingAuthCode.length > 1 ? ` (+${billingAuthCode.length - 1} more)` : ""}`, "one-way-irreversible", "billing_auth");
	const oneWay = files.filter((p) => any(p, policy.oneWayGlobs));
	if (oneWay.length) push(`${oneWay[0]} is a one-way-door path (schema or API contract) — another service may already have read it${oneWay.length > 1 ? ` (+${oneWay.length - 1} more)` : ""}`, "one-way-irreversible", "one_way_door");
	const outward = files.filter((p) => any(p, policy.outwardGlobs));
	if (outward.length) push(`${outward[0]} is an outward side effect (email, webhook, or externally persisted data)${outward.length > 1 ? ` (+${outward.length - 1} more)` : ""}`, "one-way-outward", "outward");
	// A migration's content, not just its path, decides the tier (classifyMigration, rules/flag-policy.md §
	// Migrations, precisely): additive is flag-contained (the user's own concession for a new nullable column
	// or table); destructive, or content the gate could not read or recognize, is irreversible — never guessed safe.
	const migrations = files.filter((p) => any(p, policy.migrationGlobs));
	for (const p of migrations) {
		const cls = classifyMigration(readMigrationContent(repoDir, p));
		if (cls === "additive") push(`${p} is an additive migration (a new table, column, or index) — flag-contained, not irreversible`, "one-way-flag-contained", "migration");
		else push(`${p} is a migration${cls === "destructive" ? " with a destructive statement (drop, truncate, delete, or rename)" : " whose content could not be read or classified as additive-only"} — treated as irreversible`, "one-way-irreversible", "migration");
	}
	// Routes, API handlers, and size need the diff's change type and line counts; an unknown one here fails
	// the rest of the check closed, same as always — but only the rest: a path-only hit above already
	// stands, whether or not the diff's size is also known. `uiLines`/`storyLines` stay null here too: with
	// no stats there is no line count to split.
	if (!stats || files.some((p) => !stats[p]?.status)) return tagMeta(hits.length ? hits : null, { sizeCount: 0, tiers, kinds, authorDeclared: Boolean(oneWayMarker), uiLines: null, storyLines: null });
	const routes = files.filter((p) => ["added", "renamed", "copied"].includes(stats[p]?.status) && any(p, policy.routeGlobs));
	if (routes.length) push(`new route ${routes[0]}${routes.length > 1 ? ` (+${routes.length - 1} more)` : ""}`, "two-way", "route");
	// A removed, reshaped, or moved route or API handler is a breaking public-interface change: a plain revert
	// does not undo it for someone who already has the old URL or already called the old endpoint, the same
	// "breaking public API/schema change" reasoning as the schema globs above.
	for (const text of routeChangeTriggers({ files, stats, policy })) push(text, "one-way-irreversible", "route");
	const sizeHits = [];
	const sizeKinds = [];
	const lines = matched.reduce((n, p) => n + stats[p].additions + stats[p].deletions, 0);
	// The size limits are about production UI: a Storybook file (STORY_RE) ships to no user, so neither its
	// lines nor the file itself count against them. `gate.ui_lines`/`gate.story_lines` carry the split either way.
	const storyLines = matched.filter((p) => STORY_RE.test(p)).reduce((n, p) => n + stats[p].additions + stats[p].deletions, 0);
	const uiLines = lines - storyLines;
	if (uiLines > policy.maxUnflaggedLines) { sizeHits.push(`${uiLines} changed UI lines, over the limit of ${policy.maxUnflaggedLines}`); sizeKinds.push("size_lines"); }
	const added = matched.filter((p) => !STORY_RE.test(p) && ["added", "copied"].includes(stats[p].status)).length;
	if (added > policy.maxNewUiFiles) { sizeHits.push(`${added} new UI files, over the limit of ${policy.maxNewUiFiles}`); sizeKinds.push("size_files"); }
	return tagMeta([...hits, ...sizeHits], { sizeCount: sizeHits.length, tiers, kinds: [...kinds, ...sizeKinds], authorDeclared: Boolean(oneWayMarker), uiLines, storyLines });
}

// Is the human-verified signal (`findHumanVerified`) still good at `head`? Valid at the sha it names, or at any
// later head the diff since then never touches a UI file — the exact staleness test `mediaFreshnessProblems`
// (aw-verify's `verify-comment.mjs`) applies to a screenshot, reused here by path (`gitDiffFiles`, `userVisible`
// wrapping `is-ui-diff.mjs`) so a stale signal is judged by the one UI-file definition this gate uses everywhere.
// `null` in, `null` out (no signal recorded). With no `head` to compare (the early gate never calls this), the
// signal is taken as still good: freshness is a question for the head it is actually judged against.
export function humanVerifiedStatus(hv, { head = null, repoDir = null, surfaceJson, surfaceFile } = {}) {
	if (!hv?.by || !hv?.sha) return null;
	if (!head || sameSha(hv.sha, head)) return { ...hv, valid: true };
	const diff = repoDir && gitDiffFiles(repoDir);
	if (!diff) return { ...hv, valid: false, stale: `the head moved to \`${head.slice(0, 7)}\` since, with no checkout to confirm the UI is unchanged` };
	let files;
	try {
		files = diff(hv.sha, head);
	} catch (e) {
		return { ...hv, valid: false, stale: `could not diff \`${hv.sha.slice(0, 7)}\`..\`${head.slice(0, 7)}\` to confirm the UI is unchanged: ${e.message}` };
	}
	if (!userVisible(files, { surfaceJson, surfaceFile }).isUI) return { ...hv, valid: true };
	return { ...hv, valid: false, stale: `the diff since \`${hv.sha.slice(0, 7)}\` touches a UI file` };
}

// A human verified this change directly: the flag it ships behind was a safety net for the fact nobody had
// looked, and that fact no longer holds. Offered, never forced — removing a flag already live for users is
// its own call, so the gate only names it.
export const flagRemovableWarning = (flag) => `a human verified this change directly; the flag ${flag} is no longer required for safety here — remove it, and its deployment-verify:v1 contract, if it adds no rollout you still want`;

// `<!-- atelier:no-flag — <class>: <why> -->` (`already-flagged <flag>: <why>` names the flag): the author's word that
// this small change needs no rollout. Returns the parts; whether they are acceptable is noFlagProblem()'s call.
export const NO_FLAG_RE = /<!--\s*atelier:no-flag\b\s*[—–-]*\s*([\s\S]*?)\s*-->/;
export function parseNoFlag(body) {
	const match = (body || "").match(NO_FLAG_RE);
	if (!match) return null;
	const parts = match[1].trim().match(/^([A-Za-z][A-Za-z0-9-]*)(?:[ \t]+([^\s:]+))?[ \t]*(?::\s*([\s\S]*))?$/);
	return parts ? { class: parts[1].toLowerCase(), flag: parts[2] || "", reason: (parts[3] || "").trim() } : { class: "", flag: "", reason: "" };
}

export function noFlagProblem(marker, policy = DEFAULT_FLAG_POLICY) {
	if (!marker.class) return "the atelier:no-flag marker names no class";
	// The class is open by default — it documents why the author believes this is a two-way door, it does not
	// grant the pass itself (the mechanical one-way-door signals in flagTriggers() do that). Only a repo that
	// narrowed `flag_policy.classes` in .agents/aw/merge.yml gets the old closed-list check back.
	if (policy.classesRestricted && !policy.classes.includes(marker.class)) return `the atelier:no-flag class "${marker.class}" is not allowed (one of ${policy.classes.join(", ")})`;
	if (marker.class === "already-flagged" && !marker.flag) return "already-flagged needs the flag key: <!-- atelier:no-flag — already-flagged <flag>: <why> -->";
	if (!marker.reason) return "the atelier:no-flag marker gives no reason";
	return null;
}

// `<!-- atelier:one-way — <why> -->`: the author's own word that a change is a one-way door even though no
// mechanical signal would have caught it (an external side effect: a job that writes to another service, a
// backfill, a third-party API call that cannot be called back) — rules/flag-policy.md § Author-declared
// one-way doors. It can only raise the bar, never lower one flagTriggers() already found: `flagTriggers()`
// folds it into the same hard-trigger list a migration file or an always-flag path produces, so it wins over
// a `<!-- atelier:no-flag -->` marker on the same PR exactly the way every other hard trigger already does.
// `<!-- atelier:one-way:<tier> — <why> -->`: an author can name the tier directly — `flag-contained`,
// `outward`, or `irreversible` (rules/flag-policy.md § The one-way tiers) — so an agent writing this marker,
// including during Intake on an existing PR, states the door it believes this is, not just that one exists.
// A bare `<!-- atelier:one-way — <why> -->`, with no `:tier` suffix, defaults to `one-way-outward`: every
// documented example of this marker (a job that writes to another service, a backfill, a third-party call
// that cannot be recalled) is an outward effect, not a destructive migration or a breaking schema change, and
// the default has to match what authors actually reach for it to document, not the theoretically strictest
// tier nobody uses this marker to mean. This never lowers the bar flagTriggers() already found: an
// author-declared hit always still blocks the no-flag and flag-off-free paths regardless of its tier
// (flagTriggers' own `authorDeclared` tag, read by decideNoFlag and decideNonUI) — only a *mechanical* outward
// signal (the outward-glob path match below) ships flag-off for free; the author explicitly calling this out
// is itself the reason it still needs a flag or a human to look, the same as every other hard trigger. An
// unrecognized suffix (a typo, or a class from a different scheme) is reported as `tier: "invalid"` and
// flagTriggers() treats it as irreversible — the strictest tier is the safe default for a declaration the gate
// could not even parse — naming the bad suffix in its hit text so the fix is visible, not silently downgraded.
export const ONE_WAY_TIERS = { "flag-contained": "one-way-flag-contained", outward: "one-way-outward", irreversible: "one-way-irreversible" };
export const ONE_WAY_RE = /<!--\s*atelier:one-way(?::([A-Za-z-]+))?\s*[—–-]*\s*([\s\S]*?)\s*-->/;
export function parseOneWay(body) {
	const match = (body || "").match(ONE_WAY_RE);
	if (!match) return null;
	const suffix = match[1] ? match[1].toLowerCase() : null;
	const tier = suffix ? (ONE_WAY_TIERS[suffix] ?? "invalid") : "one-way-outward";
	return { reason: match[2].trim(), tier, suffix };
}

// Which of flagTriggers()'s hits are a blast-radius measure (the diff is simply large) rather than a one-way
// door of their own. Only these two are bypassable (rules/flag-policy.md § Large two-way doors); every other
// hit — a migration, a removed route, the author's own `atelier:one-way` marker, and so on — names a reason a
// plain revert cannot undo, and no amount of evidence about *this* deploy changes that.
// Splits on `flagTriggers()`'s own `sizeCount` tag (the trailing N entries it pushed as size hits), never by
// matching the rendered trigger text: a trigger string is English for a human to read, and testing it for
// words like "changed UI lines" would also match an author's own `atelier:one-way` reason if it happened to
// use those ordinary words — this reads where a hit came from, not what it happens to say.
// `tier` is the diff's actual door, computed from the hard triggers' own per-hit tiers (flagTriggers' `tiers`
// tag), never a flat "one-way": "n/a" when the size is unknown (`triggers` is `null`, so nothing about the
// diff can be told at all), "two-way" when `hard` is empty (no one-way-door trigger fired), or the strictest
// tier among the hard hits (hardTier/maxTier) otherwise — a migration mixed with an outward effect reads as
// whichever of the two is harder to reverse, never the first one `flagTriggers()` happened to push.
export function splitTriggers(triggers) {
	if (!triggers) return { hard: null, size: [], tier: "n/a", authorDeclared: false };
	const n = triggers.sizeCount ?? 0;
	const hard = n ? triggers.slice(0, triggers.length - n) : triggers;
	const size = n ? triggers.slice(triggers.length - n) : [];
	return { hard, size, tier: hardTier(triggers.tiers), authorDeclared: Boolean(triggers.authorDeclared) };
}

// A large but honest two-way door (no one-way-door trigger hit, only a size one) clears the size trigger with
// real evidence instead of a flag — rules/flag-policy.md § Large two-way doors: a before/after contract whose
// `root_spans` name something the diff actually touches (so Deliver has a window and a span to compare, not a
// contract filled in just to satisfy this check), or a fresh human-verified signal, which already bypasses
// every other trigger the same way. Neither → the size trigger stands and still forces the flag path.
export function sizeBypass({ contract, humanVerified }) {
	if (humanVerified?.valid) return true;
	return Boolean(contract?.noFlag && Array.isArray(contract.rootSpans) && contract.rootSpans.length > 0);
}

// The hosted-repo rule for a non-UI diff: a valid contract (flag or before/after) or an opt-out with a reason.
// `doorTier: "n/a"` on every branch: `decideHosted` is only reached when no one-way-door trigger hit
// (`decideNonUI` below calls it only from its own `!triggers?.length` branch), so the contract-or-opt-out
// requirement here is about Deliver having something to compare before and after the deploy, never a
// reversibility question — there is no door to name.
function decideHosted(contract, opt) {
	if (contract.has) return { decision: "pass", reason: `not user-visible, behind flag ${contract.flag}`, doorTier: "n/a" };
	if (contract.noFlag) return { decision: "pass", reason: "not user-visible; before/after deployment-verify contract", doorTier: "n/a" };
	if (contract.missing === "contract" && opt?.reason) return { decision: "pass", reason: `deploys nothing to verify: ${opt.reason}`, doorTier: "n/a" };
	const what = contract.missing !== "contract"
		? `the deployment-verify:v1 contract is not valid (${contract.missing === "flag" ? contract.noFlagDetail || "a flag with no key" : contract.detail})`
		: opt ? "the deployment-verify:none marker gives no reason" : "neither a deployment-verify:v1 contract nor a deployment-verify:none marker in the PR body";
	return {
		decision: "refuse",
		reason: `hosted production service, ${what}`,
		doorTier: "n/a",
		how: [
			"Every change to a repo with a hosted service is verified after its deploy. Before the merge, either:",
			"node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>   # prints a draft from the PR's criteria",
			'fill "service" and "root_spans" (no "flag": it is measured before/after the deploy) and put the JSON between',
			`<!-- deployment-verify:v1 --> and <!-- /deployment-verify:v1 --> (${CONTRACT_DOC}); or, for a change that deploys nothing,`,
			"add <!-- deployment-verify:none — <why nothing deployed can change> --> to the PR body.",
		].join("\n"),
	};
}

// A user-visible diff with no flag: allowed only for a small change the author classed, with no hard trigger
// that blocks it (a plain two-way change, or a one-way-outward effect — rules/flag-policy.md § The one-way
// tiers — ships flag-off the same way), and in a hosted repo only with the before/after contract that lets
// Deliver watch the deploy. flag-contained and irreversible triggers still block this path: the first needs a
// flag Atelier (or a human) can step, the second needs a human's recorded word, whatever class the author gave it.
// `triggers` is the unsplit list flagTriggers() returned; split here (not by the caller) so every path into
// this function — the live gate, and every self-test that calls it directly — applies the same size-bypass
// rule (rules/flag-policy.md § Large two-way doors) the one way.
// `doorTier` names the diff's actual reversibility, independent of whether this call passes or refuses: a
// blocking hard trigger always overrides the marker's two-way claim with its own tier; a size-only trigger, an
// invalid marker, or a hosted-contract gap never changes what the diff itself is, so those refusals still
// carry the hard tier (outward or two-way — the size trigger is a blast-radius check, not a reversibility one,
// rules/flag-policy.md § Large two-way doors); only an unknown size, where nothing about the diff can be told
// at all, is "n/a".
function decideNoFlag({ marker, triggers, contract, hosted, policy, flagRefusal, humanVerified = null }) {
	const refuse = (why, how, doorTier = "two-way") => ({ decision: "refuse", reason: `user-visible diff, ${why}`, how: how ?? flagRefusal.how, doorTier });
	// Computed before the marker-validity check below: a malformed marker (no reason, an unknown class) is a
	// problem with the marker, not with the diff, and the diff's own triggers are already known — a migration
	// sitting under a broken marker is still a one-way door, and `door.tier` should say so even though the
	// gate refuses for an unrelated reason (the marker). Only an unknown size (`tier === "n/a"`) leaves the
	// door itself undetermined.
	const { hard, size, tier, authorDeclared } = splitTriggers(triggers);
	const problem = noFlagProblem(marker, policy);
	if (problem) return refuse(problem, undefined, tier);
	if (hard === null) return refuse("the diff's size is unknown, so the no-flag marker cannot be checked", "Run the gate with --pr, or offline with --files-json <gh pr view --json files>, so it can count lines and new files.", "n/a");
	// A *mechanical* outward-only trigger does not block the no-flag path: the merge itself is as safe as any
	// two-way door, and the only thing that actually needs a human — flipping the flag — is already Atelier's
	// own hard rule ("No flag flips, no deploys"), never this marker's business. flag-contained and
	// irreversible still block, because flag-contained needs a flag (even an autonomous one) and irreversible
	// needs a human's word, neither of which a bare class-and-reason marker provides. An author-declared
	// `atelier:one-way` hit never gets this exemption, whatever tier it names: the whole point of writing that
	// marker is that no mechanical signal would have caught this on its own, so it still needs a flag or a
	// human to look (rules/flag-policy.md § Author-declared one-way doors) — only the gate's own `outwardGlobs`
	// match ships flag-off for free.
	if (hard.length && (tier !== "one-way-outward" || authorDeclared)) return { ...flagRefusal, reason: `user-visible diff, a flag is required: ${hard.join("; ")}`, doorTier: tier };
	const bypassed = size.length > 0 && sizeBypass({ contract, humanVerified });
	if (size.length && !bypassed) return { ...flagRefusal, reason: `user-visible diff, a flag is required: ${size.join("; ")}`, doorTier: tier };
	const sizeNote = bypassed ? `; large, but cleared by ${humanVerified?.valid ? `human-verified by ${humanVerified.by}` : "a before/after contract naming the touched span"} (rules/flag-policy.md § Large two-way doors)` : "";
	const label = `no flag (${marker.class}${marker.flag ? ` ${marker.flag}` : ""}): ${marker.reason}${sizeNote}`;
	if (!hosted) return { decision: "pass", reason: `user-visible, ${label}; ${NO_DEPLOY_VERIFY_WARNING}`, warning: NO_DEPLOY_VERIFY_WARNING, doorTier: tier };
	if (contract.noFlag) return { decision: "pass", reason: `user-visible, ${label}; verified on the deploy`, doorTier: tier };
	const why = contract.missing === "contract" ? "no deployment-verify:v1 contract in the PR body"
		: `the deployment-verify:v1 contract is not valid (${contract.missing === "flag" ? contract.noFlagDetail || "a flag with no key" : contract.detail})`;
	return refuse(`a no-flag change in a hosted repo needs a before/after contract: ${why}`, [
		"Without a flag, Deliver watches the deploy instead. Add the before/after contract to the PR body:",
		"node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>   # prints a draft from the PR's criteria",
		'fill "service" and "root_spans" (no "flag": it is measured before/after the deploy) and put the JSON between',
		`<!-- deployment-verify:v1 --> and <!-- /deployment-verify:v1 --> (${CONTRACT_DOC}); or ship the change behind a flag.`,
	].join("\n"), tier);
}

// A person verified this change directly (rules/flag-policy.md § Human-verified): the flag, and every hard
// trigger and `require_flag` policy that would otherwise force one, exist because nobody had looked — once
// someone explicitly has, none of that applies. A hosted repo still needs deployment-verify's before/after
// contract: a human reading the diff is not a post-deploy watch, so Deliver still needs something to watch,
// the same requirement a classed `atelier:no-flag` marker carries.
// `visible` is the phrase the reason opens with — "user-visible" for the normal UI path, "not user-visible"
// when a non-UI diff reaches here because a one-way-door trigger hit (decideNonUI below): the wording still
// names what the gate actually saw, whichever path called it.
// `triggers` is the unsplit list the caller already computed: the door the human-verified signal bypassed is
// still whatever it actually was — a one-way door a person approved reads as "one-way" in the audit trail, not
// as if it had been an ordinary two-way change all along. `null` (unknown size) stays "n/a"; empty or
// size-only reads "two-way", since a size trigger alone was never a reversibility question.
function decideHumanVerified({ humanVerified: hv, contract, hosted, visible = "user-visible", triggers = null }) {
	const doorTier = splitTriggers(triggers).tier;
	const label = `human-verified by ${hv.by} at \`${hv.sha.slice(0, 7)}\`${hv.note ? `: ${hv.note}` : ""}`;
	if (contract.has) {
		// A contract may already carry its own warning (no provider to step it): never drop it silently.
		const warning = [contract.warning, flagRemovableWarning(contract.flag)].filter(Boolean).join("; ");
		return { decision: "pass", reason: `${visible}, behind flag ${contract.flag}; ${label}; ${warning}`, warning, doorTier };
	}
	if (!hosted) return { decision: "pass", reason: `${visible}, ${label}; ${NO_DEPLOY_VERIFY_WARNING}`, warning: NO_DEPLOY_VERIFY_WARNING, doorTier };
	if (contract.noFlag) return { decision: "pass", reason: `${visible}, ${label}; verified on the deploy`, doorTier };
	const why = contract.missing === "contract" ? "no deployment-verify:v1 contract in the PR body"
		: `the deployment-verify:v1 contract is not valid (${contract.missing === "flag" ? contract.noFlagDetail || "a flag with no key" : contract.detail})`;
	return {
		decision: "refuse",
		reason: `${visible} diff, ${label}; a human-verified signal does not replace the deploy-verify contract this hosted repo needs: ${why}`,
		doorTier,
		how: [
			"A human verified this change directly, so no flag is required. Deliver still watches the deploy: add the before/after contract to the PR body:",
			"node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>   # prints a draft from the PR's criteria",
			'fill "service" and "root_spans" (no "flag": it is measured before/after the deploy) and put the JSON between',
			`<!-- deployment-verify:v1 --> and <!-- /deployment-verify:v1 --> (${CONTRACT_DOC}); or ship behind a flag instead.`,
		].join("\n"),
	};
}

// A non-UI diff (is-ui-diff.mjs counts no pixel) with no hard trigger is exactly as free as it always was: a
// docs fix, a backend refactor, a test. But a trigger — most often now the migration, schema-contract, or
// billing/auth globs, since routes and always-flag paths are rarely non-UI — is a one-way door whether or not
// anyone can see it, so it needs the same way through a UI one-way door needs: a flag-contained trigger needs
// a flag contract, an irreversible one needs a human's recorded approval whatever flag it also carries, and an
// outward one ships flag-off exactly like a two-way diff (the flip, not the merge, is what needs a human).
// There is no no-flag marker here: the old rule already let a non-UI diff through for free, and a trigger hit
// is the proof that was wrong for this one — except for an outward trigger, which still reads as free.
function decideNonUI({ contract, hosted, opt, triggers, humanVerified }) {
	if (!triggers?.length) return hosted ? decideHosted(contract, opt) : { decision: "pass", reason: "not user-visible — no UI file in the diff", doorTier: "n/a" };
	// Every branch below runs only because `triggers.length` is already truthy, so every one is some tier of
	// one-way door — a non-UI diff has no two-way marker path at all, size triggers never fire here (they
	// scope to `matched`, always empty for a non-UI diff), so a non-empty trigger list here is never "two-way".
	const { tier, authorDeclared } = splitTriggers(triggers);
	if (humanVerified?.valid) return decideHumanVerified({ humanVerified, contract, hosted, visible: "not user-visible", triggers });
	// A flag alone never clears an irreversible trigger (rules/flag-policy.md § The one-way tiers): the
	// code path it gates can be turned off, but the migration it ran, the row it deleted, or the permission it
	// already granted is not undone by that. Fall through to the refusal below, which asks for a human instead.
	if (contract.has && tier !== "one-way-irreversible") {
		const reason = `not user-visible, behind flag ${contract.flag}`;
		return contract.warning ? { decision: "pass", reason: `${reason}; ${contract.warning}`, warning: contract.warning, doorTier: tier } : { decision: "pass", reason, doorTier: tier };
	}
	// A *mechanical* outward trigger ships flag-off just like a two-way door (rules/flag-policy.md § Outward
	// side effects): nothing here is any harder to revert than an ordinary merge — the actual risk is in
	// flipping a flag, which Atelier never does by itself (SKILL.md's "No flag flips, no deploys"), so there is
	// nothing left for this gate to hold the merge on. An author-declared `atelier:one-way` hit never gets this
	// free pass, even when it names `:outward` itself: the marker exists because nothing mechanical would have
	// caught this, so it still has to be looked at (a flag, or a human — the refusal below).
	if (tier === "one-way-outward" && !contract.has && !authorDeclared) {
		return { decision: "pass", reason: `not user-visible, ships flag-off (outward side effect): ${triggers.join("; ")}`, doorTier: tier };
	}
	const staleNote = humanVerified && !humanVerified.valid ? `; its human-verified signal from \`${humanVerified.sha.slice(0, 7)}\` went stale: ${humanVerified.stale}` : "";
	const needsHuman = tier === "one-way-irreversible";
	return {
		decision: "refuse",
		reason: `not user-visible, but a${needsHuman ? "n irreversible" : ""} one-way door: ${triggers.join("; ")}${staleNote}`,
		doorTier: tier,
		how: (needsHuman
			? [
				"No UI file changed, but this is an irreversible one-way door the gate counts whether or not it is user-visible (rules/flag-policy.md § The one-way tiers).",
				"A flag only hides the code path; it does not undo a destructive migration, a deletion, or a breaking API/auth/billing change. This needs a human's recorded word:",
			]
			: [
				"No UI file changed, but this is a one-way door the gate counts whether or not it is user-visible (rules/flag-policy.md § Two-way and one-way doors).",
				"Ship it behind a flag, then add the contract to the PR body before the merge:",
				"node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>   # prints a draft from the PR's criteria",
				'fill "service" and "root_spans", add "flag": {"key": "<flag>"},',
				`and put the JSON between <!-- deployment-verify:v1 --> and <!-- /deployment-verify:v1 --> (${CONTRACT_DOC}).`,
			]
		).concat('Once a person has tested it directly, record it: node state.mjs --human-verified --by "<name>" --head <sha> (rules/flag-policy.md § Human-verified).').join("\n"),
	};
}

export function decide({ isUI, contract, hosted = false, optOut: opt = null, noFlag = null, triggers = null, policy = DEFAULT_FLAG_POLICY, humanVerified = null }) {
	if (!isUI) return decideNonUI({ contract, hosted, opt, triggers, humanVerified });
	if (humanVerified?.valid) return decideHumanVerified({ humanVerified, contract, hosted, triggers });
	// The diff's own reversibility, independent of whatever `require_flag`, a contract, or a marker decide: an
	// unknown size tells nothing ("n/a"), a hard (non-size) trigger is whichever tier it carries (hardTier
	// already picks the strictest when more than one fires), and anything else — no trigger at all, or only
	// the bypassable size one — is two-way. Computed up front so the contract.has branch below can also read
	// it: a flag-contained or outward trigger passes behind a flag the same as before, but an irreversible one
	// needs a human's word even with a flag already in place (rules/flag-policy.md § The one-way tiers).
	const { hard, size, tier: fallbackTier } = splitTriggers(triggers);
	if (contract.has && fallbackTier !== "one-way-irreversible") {
		// A flag is a rollout tool: carrying one is itself the one-way-door declaration, whatever the diff's
		// own triggers say — the flag answers the reversibility question with a mechanism, not a claim. So the
		// reported tier is never lower than "flag-contained" (a flag with nothing else wrong is the textbook
		// flag-contained door — rules/flag-policy.md § The one-way tiers), but a stronger signal already
		// present (an outward trigger alongside the flag) still outranks that floor via maxTier.
		const doorTier = maxTier(fallbackTier === "n/a" ? "two-way" : fallbackTier, "one-way-flag-contained");
		const reason = `user-visible, behind flag ${contract.flag}`;
		return contract.warning ? { decision: "pass", reason: `${reason}; ${contract.warning}`, warning: contract.warning, doorTier } : { decision: "pass", reason, doorTier };
	}
	const what = {
		contract: "no <!-- deployment-verify:v1 --> contract in the PR body",
		"valid-json": `the deployment-verify:v1 contract does not parse (${contract.detail})`,
		flag: "the deployment-verify:v1 contract names no flag",
		invalid: `deployment-verify would refuse the contract (${contract.detail})`,
	}[contract.missing];
	// Name a provider only when release.yml declares one: never send the author after one that does not exist.
	const providers = contract.providers || [];
	const flagLine = providers.length
		? `Fill "service" and "root_spans", add "flag": {"key": "<flag>", "provider": "${providers.join('" | "')}"}${contract.cohort === false ? "" : ' and "cohort"'},`
		: 'Fill "service" and "root_spans", add "flag": {"key": "<flag>"} (release.yml declares no flag provider, so a human flips it),';
	const flagHow = [
		"Ship the change behind a flag, then add the contract to the PR body before the merge:",
		"node <deployment-verify>/scripts/tick.mjs --draft-contract --pr <n>   # prints a draft from the PR's criteria",
		flagLine,
		`and put the JSON between <!-- deployment-verify:v1 --> and <!-- /deployment-verify:v1 --> (${CONTRACT_DOC}).`,
	];
	// A signal that went stale (the head moved since, over a UI file) is not read as absent: say so, so the
	// fix is re-verifying at this head, not just that none was ever recorded.
	const staleNote = humanVerified && !humanVerified.valid ? `; its human-verified signal from \`${humanVerified.sha.slice(0, 7)}\` went stale: ${humanVerified.stale}` : "";
	// `contract.has` reaching here means the tier is irreversible: the flag it names is not enough, so the
	// refusal asks for a human instead of describing the contract as missing (it is not — it just cannot clear this tier alone).
	const flagRefusal = contract.has
		? { decision: "refuse", reason: `user-visible diff, behind flag ${contract.flag}, but an irreversible one-way door needs a human's recorded approval whatever flag it carries${staleNote}`, how: 'A flag only hides the code path; it does not undo a destructive migration, a deletion, or a breaking API/auth/billing change. Once a person has tested it directly, record it: node state.mjs --human-verified --by "<name>" --head <sha> (rules/flag-policy.md § Human-verified).' }
		: { decision: "refuse", reason: `user-visible diff, ${what}${staleNote}`, how: flagHow.join("\n") };
	if (policy.requireFlag && !contract.has) return { ...flagRefusal, doorTier: fallbackTier };
	if (noFlag && !contract.has) return decideNoFlag({ marker: noFlag, triggers, contract, hosted, policy, flagRefusal, humanVerified });
	if (contract.has) return { ...flagRefusal, doorTier: fallbackTier };
	// A *mechanical* outward trigger with no flag and no no-flag marker ships flag-off just like a two-way
	// door (rules/flag-policy.md § The one-way tiers): the merge itself carries no more risk than an ordinary
	// change once nothing is actually flagged on, and Atelier never flips a flag by itself whatever tier it is
	// (SKILL.md's "No flag flips, no deploys"), so there is nothing left for this gate to hold a plain merge on.
	// An author-declared `atelier:one-way` hit never gets this free pass, even when it names `:outward` itself —
	// the marker exists exactly because nothing mechanical would have caught this, so it still needs a flag or
	// the no-flag marker's own honest class-and-reason to pass (decideNoFlag's authorDeclared check, above).
	if (fallbackTier === "one-way-outward" && !splitTriggers(triggers).authorDeclared) {
		return { decision: "pass", reason: `user-visible, ships flag-off (outward side effect): ${hard.join("; ")}`, doorTier: fallbackTier };
	}
	if (hard?.length) {
		const needsHuman = fallbackTier === "one-way-irreversible";
		const how = needsHuman
			? 'A flag only hides the code path; it does not undo a destructive migration, a deletion, or a breaking API/auth/billing change. Once a person has tested it directly, record it: node state.mjs --human-verified --by "<name>" --head <sha> (rules/flag-policy.md § Human-verified).'
			: flagRefusal.how;
		return { ...flagRefusal, reason: `${flagRefusal.reason}; ${needsHuman ? "a human's recorded approval is required" : "a flag is required"}: ${hard.join("; ")}`, doorTier: fallbackTier, how };
	}
	// No marker either way, so this still refuses — the gate never guesses whether an unmarked diff is a
	// two-way door — but a size trigger the author could clear (rules/flag-policy.md § Large two-way doors)
	// gets its own line instead of reading as unconditional, so the author is not sent after a flag they
	// could skip by adding the marker over evidence they may already have.
	if (size.length) {
		const bypassed = sizeBypass({ contract, humanVerified });
		return {
			...flagRefusal,
			reason: `${flagRefusal.reason}; ${bypassed ? "large, but cleared by evidence — only the atelier:no-flag marker is missing" : `a flag is required: ${size.join("; ")}`}`,
			doorTier: "two-way",
			how: bypassed
				? `This diff is large (${size.join("; ")}), but a ${humanVerified?.valid ? "human-verified signal" : "before/after contract naming the touched span"} already clears that on its own (rules/flag-policy.md § Large two-way doors). Add <!-- atelier:no-flag — <class>: <why> --> to the PR body to use it.`
				: flagHow.join("\n"),
		};
	}
	// A two-way door has a second way through; a hard trigger (above) never does, because a trigger is itself
	// a mechanical one-way-door signal the author's word cannot override.
	flagHow.push(
		`Or, if this is a two-way door a plain revert fully undoes (${policy.classesRestricted ? policy.classes.join(", ") : `e.g. ${policy.classes.join(", ")}, or any other reason that shows it`}), add <!-- atelier:no-flag — <class>: <why> --> to the PR body${hosted ? " and the same contract with no \"flag\"" : ""} (rules/flag-policy.md).`,
	);
	return { ...flagRefusal, how: flagHow.join("\n"), doorTier: fallbackTier };
}

// A repo with no workflow that runs on a PR reports no checks on every head; with `noCi` (repoHasCi() false)
// that exact evidence passes the CI half. A repo that has CI and reports nothing is still refused.
export const isNoCiEvidence = (ci) => ci?.state === "not-run" && /no checks reported/.test(String(ci.reason ?? ""));
export const NO_CI_NOTE = "no CI in this repo (no workflow runs on pull_request or push)";

// A merge needs CI that ran and passed on this head; a skipped, pending, or red head is refused.
export function decideCi(ci, { noCi = false } = {}) {
	if (ci.state === "green") return null;
	if (noCi && isNoCiEvidence(ci)) return null;
	const at = ci.head ? ci.head.slice(0, 7) : "head";
	const reason = ci.state === "not-run" ? ci.reason : `CI ${ci.state} at ${at}: ${ci.reason}`;
	const how = {
		"not-run": "Record this on Ready (hold), get CI to run on this head (undraft the PR, or push), then re-run /atelier <pr>: --next returns ready until Ready records green CI evidence.",
		pending: "Wait for the checks with ci-wait.mjs (SKILL.md, Waiting for CI) and run the gate again; if the wait ends still pending, record this on Ready (hold), then re-run /atelier <pr>.",
		red: "Record this on Ready (failed), then run /atelier <pr> again: Ready runs prepare, which fixes the failing CI.",
	}[ci.state];
	return { decision: "refuse", reason, how };
}

const STATE_RE = /<!-- atelier:v1:state (\{.*?\}) -->/s;
const STATE_HOW = "Record Ready before the merge: node state.mjs --record --stage ready --decision proceed --head <sha> --ci-file ci.json --threads-file threads.json --pr <url> > next.md, then --upsert it (SKILL.md, Stages step 1). A reconstructed (--backfill) entry is for after the merge and does not count here.";

// The atelier comment's Ready entry must be a live `proceed` on `head`. null when it is.
export function readyRecordProblem(comments, head) {
	const m = comments.map((b) => (b.startsWith("<!-- atelier:v1 -->") ? b.match(STATE_RE) : null)).find(Boolean);
	if (!m) return "no atelier state comment on the PR: Build and Ready were never recorded";
	let ready;
	try { ready = JSON.parse(m[1])?.stages?.ready; } catch { return "the atelier state comment is unreadable"; }
	if (!ready || ready.decision !== "proceed") return "Ready is not recorded proceed on the PR's atelier comment";
	if (ready.backfilled) return "Ready was recorded after the fact (backfill), not live";
	const at = String(head || "");
	if (!ready.sha || !at || !(ready.sha === at || (Math.min(ready.sha.length, at.length) >= 7 && (ready.sha.startsWith(at) || at.startsWith(ready.sha))))) return `Ready was recorded on ${String(ready.sha || "?").slice(0, 7)}, not on the current head ${at.slice(0, 7)}`;
	return null;
}

// Two shas name the same commit when one is a short prefix of the other. Duplicated in every script that
// needs it (state.mjs, prepare's ci-ran.mjs, approval-wait.mjs, ci-wait.mjs) rather than shared, so this
// file keeps no sibling import into state.mjs, which already imports the other way (isNoCiEvidence above).
function sameSha(a, b) {
	return !!a && !!b && (a === b || (Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a))));
}

// The human-verified signal (rules/flag-policy.md § Human-verified): a person's explicit word that they
// looked at this change directly, recorded on the PR's atelier state comment by `state.mjs --human-verified`
// — never a bot approval, a review state, or silence, which this reads nothing from. null when no signal
// was recorded, or the comment names no `by`/`sha`.
export function findHumanVerified(comments) {
	if (!comments) return null;
	const m = comments.map((b) => (b.startsWith("<!-- atelier:v1 -->") ? b.match(STATE_RE) : null)).find(Boolean);
	if (!m) return null;
	let hv;
	try { hv = JSON.parse(m[1])?.human_verified; } catch { return null; }
	return hv?.by && hv?.sha ? hv : null;
}

// `ci` is ci-ran.mjs's result for the head and `comments` the PR's comment bodies (newest first) the proof
// half reads with the body; both `null` only for the contract-only early gate. `threads` is threads.mjs's result for the head,
// `null` when not read. Halves decide in order: contract, CI, threads, proof, state.
// `early`: the contract and the report's shape after Build; no CI, no --proven.
export async function gate({ files, body, surfaceJson, surfaceFile, repoDir = process.cwd(), ci = null, threads = null, comments = null, early = false, noCiRepoKnown = true, requireState = false, stats = null }) {
	if (!surfaceJson && !surfaceFile) surfaceJson = await repoSurface(repoDir);
	const ui = userVisible(files, { surfaceJson, surfaceFile });
	const contract = await flagContract(body, repoDir);
	const hosted = await hostedRepo(repoDir);
	const policy = await loadFlagPolicy(repoDir);
	// Computed for every diff, not only a user-visible one: a migration or an always-flag path is a one-way
	// door whether or not it also touches a pixel (flagTriggers' own comment; rules/flag-policy.md § Two-way and one-way doors).
	const oneWayMarker = parseOneWay(body);
	const triggers = flagTriggers({ files, matched: ui.matched, stats, policy, oneWayMarker, repoDir, hasFlag: contract.has });
	const noFlag = parseNoFlag(body);
	// Only ever at the full gate, where a head to judge freshness against exists; the early gate (right after
	// Build) runs before anyone could have verified anything by hand. Read for a non-UI diff too, now that a
	// one-way-door trigger on one can also be cleared by a human's recorded approval.
	const humanVerifiedRaw = (ui.isUI || triggers?.length) && !early ? findHumanVerified(comments) : null;
	const humanVerified = humanVerifiedRaw ? humanVerifiedStatus(humanVerifiedRaw, { head: ci?.head ?? null, repoDir, surfaceJson, surfaceFile }) : null;
	let d = decide({ isUI: ui.isUI, contract, hosted, optOut: optOut(body), noFlag, triggers, policy, humanVerified });
	let refusedBy = d.decision === "refuse" ? "contract" : null;
	// Explain the door decision (rules/flag-policy.md § Explain the door decision): `decide()` and every path
	// it delegates to (decideNoFlag, decideNonUI, decideHumanVerified, decideHosted) already worked out the
	// diff's actual reversibility while deciding pass or refuse, and attach it as `doorTier` — read that back
	// verbatim rather than re-deriving a tier here from loose booleans (has/noFlag/humanVerified/isUI), which
	// can disagree with the real decision path in cases those booleans do not capture (an ordinary hosted
	// backend diff with no trigger at all, a migration cleared by human-verified with an unrelated marker
	// also present, a size-only refusal). Captured before CI, threads, or proof can overwrite `d` below — the
	// door is a question about reversibility, not about whether CI happened to be green this time.
	const door = { tier: d.doorTier ?? "n/a", why: d.reason };
	// noCiRepoKnown: repoDir is the PR's repo (the CLI checks origin under --pr). Unknown → no-CI never passes.
	const noCi = !!ci && noCiRepoKnown && isNoCiEvidence(ci) && !repoHasCi(repoDir);
	const ciRefusal = d.decision === "pass" && ci ? decideCi(ci, { noCi }) : null;
	if (ciRefusal) [d, refusedBy] = [ciRefusal, "ci"];
	else if (noCi && d.decision === "pass") d = { ...d, reason: `${d.reason}; ${NO_CI_NOTE}` };
	const threadsRefusal = d.decision === "pass" && threads && !early ? decideThreads(threads) : null;
	if (threadsRefusal) [d, refusedBy] = [threadsRefusal, "threads"];
	// Proof (acceptance criteria + a verify report, including a UI diff's ui-verify spec block) is enforced
	// only when this repo has it configured (proofRequired): a repo that never set aw-verify up carries no
	// criteria format and no stack to prove against, so it is never asked for proof it has no way to give.
	// Tied to the head CI was read at: a report recorded before a later push is not proof of this head.
	const proofReq = await proofRequired(repoDir);
	const proof = proofReq && comments ? await proofCheck({ body, comments, ui: ui.isUI, head: ci?.head ?? null, proven: !early, repoDir, surfaceJson, surfaceFile }) : null;
	const proofRefusal = proofReq && d.decision === "pass" && proof ? decideProof(proof, { ui: ui.isUI, early }) : null;
	if (proofRefusal) [d, refusedBy] = [proofRefusal, "proof"];
	else if (proof && d.decision === "pass") d = { ...d, reason: `${d.reason}; ${early ? "verify report present (proven at Ready)" : "every criterion proven (verify report complete)"}` };
	else if (!proofReq && d.decision === "pass") d = { ...d, reason: `${d.reason}; proof not required (not configured for this repo)` };
	// The run's record: Ready `proceed` on this head, written live. A run that merges without one leaves the PR no history.
	const stateProblem = requireState && !early && comments && ci && d.decision === "pass" ? readyRecordProblem(comments, ci.head) : null;
	if (stateProblem) [d, refusedBy] = [{ decision: "refuse", reason: stateProblem, how: STATE_HOW }, "state"];
	const skipped = early ? "not checked (--early)" : "not checked (--contract-only)";
	const ciOut = ci ? { state: ci.state, head: ci.head, reason: noCi ? `${ci.reason}; ${NO_CI_NOTE}` : ci.reason, ...(noCi ? { no_ci: true } : {}) } : skipped;
	const threadsOut = threads && !early ? { state: threads.state, head: threads.head, count: threads.count, reason: threads.reason } : ci && !early ? "not checked (no thread read)" : skipped;
	const proofOut = !proofReq ? "not required (not configured for this repo)" : proof ? (proof.length ? proof : "report complete") : skipped;
	const { proof: _, ...rest } = d;
	// no_flag_class is set only when the no-flag marker is what let the diff through.
	const passedNoFlag = d.decision === "pass" && ui.isUI && !contract.has && !!noFlag;
	const humanVerifiedOut = humanVerified && { by: humanVerified.by, sha: humanVerified.sha, note: humanVerified.note || null, valid: humanVerified.valid, ...(humanVerified.valid ? {} : { stale: humanVerified.stale }) };
	// Which rules fired (gate.trigger_kinds, e.g. "route,size_lines"), deduped and in first-hit order — read
	// off flagTriggers()'s own non-enumerable `kinds` tag, never re-derived from the rendered trigger text
	// (the same reasoning as `tiers`/`splitTriggers` above). `ui_lines`/`story_lines` are the matched-UI-diff
	// line count this run saw, split by STORY_RE; both null when there were no stats to measure from.
	const triggerKinds = triggers?.kinds?.length ? [...new Set(triggers.kinds)].join(",") : null;
	return { ...rest, refused_by: refusedBy, user_visible: ui.isUI, hosted, has_flag_contract: contract.has, flag: contract.flag ?? null, no_flag_class: passedNoFlag ? noFlag.class : null, human_verified: humanVerifiedOut ?? null, flag_triggers: triggers, trigger_kinds: triggerKinds, ui_lines: typeof triggers?.uiLines === "number" ? triggers.uiLines : null, story_lines: typeof triggers?.storyLines === "number" ? triggers.storyLines : null, warning: d.warning ?? null, ui_files: ui.matched, ci: ciOut, threads: threadsOut, proof_required: proofReq, proof: proofOut, door };
}

async function fromGh(pr, { contractOnly, early = false }) {
	const gh = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const files = gh(["pr", "diff", String(pr), "--name-only"]).split("\n").filter(Boolean);
	const view = JSON.parse(gh(["pr", "view", String(pr), "--json", "body,comments,files"]));
	const body = view.body || "";
	// Newest first, as verify-comment.mjs --check reads them.
	const comments = (view.comments || []).map((c) => c.body || "").reverse();
	// Read last, so the CI answer is about the head as it is right before the merge.
	const ci = contractOnly || early ? null : await ciCheck(pr);
	const threads = contractOnly || early ? null : await threadsCheck(pr, { expectedHead: ci?.head ?? null });
	return { files, body, comments, ci, threads, stats: diffStats(view.files) };
}

// A complete checks-only verify report (aw-verify's checksReport over its fixtures), and a green CI rollup.
const PROOF_BODY = readFileSync(new URL("./fixtures/proof-body.md", import.meta.url), "utf8");
const GREEN_ROLLUP = JSON.parse(readFileSync(new URL("./fixtures/green-rollup.json", import.meta.url), "utf8"));

// A valid flag contract body; the CLI check `--files … --body-file fixtures/flag-body.md` reads the same file.
const FLAG_BODY = readFileSync(new URL("./fixtures/flag-body.md", import.meta.url), "utf8");
const NOFLAG_BODY = FLAG_BODY.replace(/"flag": \{[^}]*\}, "cohort": \{[^}]*\}, /, "");

async function selfTest() {
	const { t, done } = makeTester("merge-gate");
	const empty = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	// Every proof-focused test below assumes this repo has aw-verify configured (proofRequired() default),
	// so it carries an environments.yml: aw-verify's own rule is "a missing environments.yml means the
	// suite is not set up" (rules/config.md). The "not required" default is exercised separately, below,
	// against a repo with no .agents/aw/ directory at all.
	mkdirSync(join(empty, ".agents", "aw"), { recursive: true });
	writeFileSync(join(empty, ".agents", "aw", "environments.yml"), "version: 1\nenvironments:\n  local: { url: http://x }\n");
	const run = (files, body) => gate({ files, body, repoDir: empty });
	let r = await run(["src/components/Header.tsx"], "no contract");
	t("UI diff without a contract refuses", r.decision === "refuse" && !r.has_flag_contract && r.user_visible);
	t("refusal names the marker", /deployment-verify:v1/.test(r.reason));
	t("refusal says how to add it", /--draft-contract/.test(r.how) && /"flag"/.test(r.how));
	t("with no provider declared, the refusal names none", !/"provider"/.test(r.how) && /declares no flag provider/.test(r.how), r.how);
	r = await run(["src/components/Header.tsx"], NOFLAG_BODY);
	t("UI diff with a no-flag contract refuses on the flag", r.decision === "refuse" && /names no flag/.test(r.reason));
	r = await run(["src/components/Header.tsx"], FLAG_BODY);
	t("UI diff with a flag contract passes", r.decision === "pass" && r.flag === "newHeader" && r.has_flag_contract);
	t("without release.yml the pass carries the no-provider warning", r.warning === NO_PROVIDER_WARNING && r.reason.includes(NO_PROVIDER_WARNING), r.reason);
	r = await run(["src/components/Header.tsx"], FLAG_BODY.replace('"service"', 'service'));
	t("a contract that does not parse refuses", r.decision === "refuse" && /does not parse/.test(r.reason));
	r = await run(["docs/guide.md", "README.md"], "");
	t("docs-only diff passes without a contract", r.decision === "pass" && !r.user_visible);
	r = await run(["scripts/build.mjs", "src/components/Header.test.tsx"], "");
	t("tooling and tests pass without a contract", r.decision === "pass" && !r.user_visible);
	r = await gate({ files: ["server/x.ts"], body: "", surfaceJson: '{"extensions":[".ts"]}', repoDir: empty });
	t("the surface is forwarded to is-ui-diff", r.user_visible && r.decision === "refuse");
	r = await run(["src/components/Header.tsx"], FLAG_BODY.replace(/"service": "ui", "root_spans": \["GET \/x"\], /, ""));
	t("a flag contract deployment-verify would refuse is refused", r.decision === "refuse" && /missing "service"/.test(r.reason), r.reason);
	r = await run(["src/components/Header.tsx"], FLAG_BODY.replace(/\{ "service"[\s\S]*?"flag" \}/, "null"));
	t("a null contract refuses", r.decision === "refuse" && /not a JSON object/.test(r.reason), r.reason);
	const withSurface = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	mkdirSync(join(withSurface, ".agents", "aw"), { recursive: true });
	writeFileSync(join(withSurface, ".agents", "aw", "ui.yml"), "surface:\n  extensions: [\".ts\"]\n");
	r = await gate({ files: ["server/x.ts"], body: "", repoDir: withSurface });
	t("the repo's ui.yml surface is read when no surface flag is given", r.user_visible && r.decision === "refuse", JSON.stringify(r));
	writeFileSync(join(withSurface, ".agents", "aw", "release.yml"), "environments:\n  staging:\n    url: x\n");
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY, repoDir: withSurface });
	t("a release.yml that lacks the contract's environment refuses", r.decision === "refuse" && /production/.test(r.reason), r.reason);
	// providers: [] — a repo that declares no flag provider on purpose (no cohort to split on).
	const noProv = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	mkdirSync(join(noProv, ".agents", "aw"), { recursive: true });
	writeFileSync(join(noProv, ".agents", "aw", "release.yml"), "environments:\n  production:\n    url: x\nflags:\n  providers: []\n");
	const NOCOHORT_BODY = FLAG_BODY.replace(/, "cohort": \{[^}]*\}/, "").replace(', "provider": "posthog"', "");
	r = await gate({ files: ["src/components/Header.tsx"], body: NOCOHORT_BODY, repoDir: noProv });
	t("providers: [] passes a flag contract with the warning", r.decision === "pass" && r.has_flag_contract && r.warning === NO_PROVIDER_WARNING, JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY, repoDir: noProv });
	t("providers: [] passes a contract naming an undeclared provider, with the warning", r.decision === "pass" && r.warning === NO_PROVIDER_WARNING, JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: NOFLAG_BODY, repoDir: noProv });
	t("providers: [] still refuses a contract with no flag, naming no provider", r.decision === "refuse" && /names no flag/.test(r.reason) && !/"provider"/.test(r.how), r.how);
	r = await gate({ files: ["src/components/Header.tsx"], body: NOCOHORT_BODY.replace(/"service": "ui", /, ""), repoDir: noProv });
	t("providers: [] still refuses another validateContract failure", r.decision === "refuse" && /missing "service"/.test(r.reason), r.reason);
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY.replace('"reversibility"', '"thresholds": { "max_latency_ratio": 9 }, "reversibility"'), repoDir: noProv });
	t("providers: [] still refuses a loosened threshold", r.decision === "refuse" && /loosens/.test(r.reason), r.reason);
	const withProv = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	mkdirSync(join(withProv, ".agents", "aw"), { recursive: true });
	writeFileSync(join(withProv, ".agents", "aw", "release.yml"), "environments:\n  production:\n    url: x\nflags:\n  providers:\n    - name: posthog\n      rollout: percent\n");
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY, repoDir: withProv });
	t("a declared matching provider passes with no warning", r.decision === "pass" && r.warning === null, JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: NOCOHORT_BODY.replace('"newHeader"', '"newHeader", "provider": "posthog"'), repoDir: withProv });
	t("a steppable flag still needs its cohort", r.decision === "refuse" && /missing "cohort"/.test(r.reason), r.reason);
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY.replace('"posthog"', '"postHog"'), repoDir: withProv });
	t("a provider name release.yml does not declare refuses as a typo", r.decision === "refuse" && /unknown provider postHog \(release.yml declares posthog\)/.test(r.reason), r.reason);
	r = await gate({ files: ["src/components/Header.tsx"], body: NOCOHORT_BODY, repoDir: withProv });
	t("a contract naming no provider passes with the warning where providers exist", r.decision === "pass" && r.warning === NO_PROVIDER_WARNING, JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: "no contract", repoDir: withProv });
	t("with a provider declared, the refusal names it", /"provider": "posthog"/.test(r.how), r.how);
	// rollout: pr — a follow-up PR flips the flag: a declared provider, so no warning, and no cohort to split on.
	const prProv = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	mkdirSync(join(prProv, ".agents", "aw"), { recursive: true });
	writeFileSync(join(prProv, ".agents", "aw", "release.yml"), "environments:\n  production:\n    url: x\nflags:\n  providers:\n    - name: registry\n      rollout: pr\n      flip: src/flags.ts\n");
	r = await gate({ files: ["src/components/Header.tsx"], body: NOCOHORT_BODY.replace('"newHeader"', '"newHeader", "provider": "registry"'), repoDir: prProv });
	t("rollout: pr passes a flag contract with no cohort and no warning", r.decision === "pass" && r.has_flag_contract && r.warning === null, JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: "no contract", repoDir: prProv });
	t("rollout: pr only: the refusal names the provider and asks for no cohort", /"provider": "registry"\},/.test(r.how) && !/cohort/.test(r.how), r.how);
	// CI at the head (F17/F18): a contract that passes still merges only on CI that ran green.
	const page = (nodes) => JSON.stringify({ data: { repository: { pullRequest: { headRefOid: "h1", commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes } } } }] } } } } });
	const cr = (name, conclusion, extra = {}) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion, isRequired: false, checkSuite: { app: { slug: "github-actions" } }, ...extra });
	const skippedOnly = page([cr("test", "SKIPPED"), cr("ci", "SKIPPED", { isRequired: true }), { __typename: "StatusContext", context: "Vercel", state: "SUCCESS", isRequired: false }]);
	let calls = 0;
	const ci = await ciCheck("https://github.com/acme/web/pull/41", { run: () => { calls++; return skippedOnly; } });
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY, repoDir: empty, ci });
	t("skipped-only CI refuses even with a valid flag contract", calls === 1 && r.decision === "refuse" && /^CI not run at h1/.test(r.reason) && /undraft/.test(r.how), JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "", repoDir: empty, ci });
	t("skipped-only CI refuses a docs-only diff too", r.decision === "refuse" && r.ci.state === "not-run", JSON.stringify(r));
	const green = await ciCheck("https://github.com/acme/web/pull/41", { run: () => page([cr("test", "SUCCESS"), cr("e2e", "SKIPPED")]) });
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY, repoDir: empty, ci: green });
	t("green CI with a valid contract passes", r.decision === "pass" && r.ci.state === "green", JSON.stringify(r));
	const pending = await ciCheck("https://github.com/a/b/pull/1", { run: () => page([cr("test", null, { status: "IN_PROGRESS" })]) });
	r = await gate({ files: ["docs/guide.md"], body: "", repoDir: empty, ci: pending });
	t("pending CI refuses", r.decision === "refuse" && /^CI pending at h1/.test(r.reason), r.reason);
	const red = await ciCheck("https://github.com/a/b/pull/1", { run: () => page([cr("test", "FAILURE")]) });
	r = await gate({ files: ["docs/guide.md"], body: "", repoDir: empty, ci: red });
	t("red CI refuses", r.decision === "refuse" && /^CI red/.test(r.reason), r.reason);
	r = await gate({ files: ["src/components/Header.tsx"], body: "no contract", repoDir: empty, ci: green });
	t("a contract refusal still wins with green CI", r.decision === "refuse" && /deployment-verify:v1/.test(r.reason) && r.refused_by === "contract");
	r = await gate({ files: ["src/components/Header.tsx"], body: "no contract", repoDir: empty, ci });
	t("a contract refusal on skipped CI is refused_by contract, not ci", r.decision === "refuse" && r.refused_by === "contract" && /deployment-verify:v1/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "", repoDir: empty, ci });
	t("a CI refusal is refused_by ci", r.refused_by === "ci");
	t("a pass has no refused_by", (await gate({ files: ["docs/guide.md"], body: "", repoDir: empty, ci: green })).refused_by === null);
	// The proof half (aw-verify's --check): a merge needs every criterion proven in the PR's verify report.
	const greenCi = await ciFromRollup(GREEN_ROLLUP);
	r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: empty, ci: greenCi, comments: [] });
	t("green CI with no verify report refuses on proof", r.decision === "refuse" && r.refused_by === "proof" && /no intent region/.test(r.reason) && /\/aw-verify run checks/.test(r.how), JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: greenCi, comments: [] });
	t("green CI with a complete checks-only report passes", r.decision === "pass" && r.refused_by === null && r.proof === "report complete" && /every criterion proven/.test(r.reason), JSON.stringify(r));
	// The threads half: every review thread resolved on the head CI was read at.
	const thFile = (n) => JSON.parse(readFileSync(join(skillDir("prepare", "delivery", "PREPARE_DIR"), "scripts", "fixtures", n), "utf8"));
	const openTh = await threadsFromResponse(thFile("open-threads.json"), { expectedHead: greenCi.head });
	const clearTh = await threadsFromResponse(thFile("clear-threads.json"), { expectedHead: greenCi.head });
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: greenCi, threads: openTh, comments: [] });
	t("✗ an unresolved review thread refuses on threads, naming it and the way back to Ready", r.refused_by === "threads" && /1 unresolved/.test(r.reason) && /create-automation-card/.test(r.reason) && /Ready \(failed\)/.test(r.how) && /resolve-all/.test(r.how) && r.threads.state === "open", JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: greenCi, threads: clearTh, comments: [] });
	t("✓ every thread resolved passes the threads half and the gate", r.decision === "pass" && r.refused_by === null && r.threads.state === "clear", JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: greenCi, threads: await threadsFromResponse(thFile("clear-threads.json"), { expectedHead: "fff0000" }), comments: [] });
	t("✗ threads read on another head are pending and refuse", r.refused_by === "threads" && /pending/.test(r.reason) && /run the gate again/.test(r.how), JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: { ...greenCi, state: "red", reason: "1 failed" }, threads: openTh, comments: [] });
	t("red CI still refuses on ci before threads", r.refused_by === "ci", JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: empty, ci: greenCi, threads: openTh, comments: [] });
	t("open threads refuse before proof", r.refused_by === "threads", JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: empty, threads: openTh, comments: [], early: true });
	t("the early gate never reads threads", r.refused_by === "proof" && r.threads === "not checked (--early)", JSON.stringify(r));
	const thCalls = [];
	const th = await threadsCheck("https://github.com/acme/web/pull/41", { run: (args) => { thCalls.push(args); return JSON.stringify(thFile("open-threads.json")); } });
	t("threadsCheck reads the PR through threads.mjs's runner", th.state === "open" && thCalls[0].includes("n=41"), JSON.stringify(th));
	const stateOf = (sha, extra = {}) => `<!-- atelier:v1 -->\n<!-- atelier:v1:state ${JSON.stringify({ v: 1, stages: { ready: { decision: "proceed", sha, ...extra } } })} -->`;
	const withState = (c) => gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: greenCi, comments: c, requireState: true });
	r = await withState([]);
	t("a PR with no atelier comment is refused by the state half", r.refused_by === "state" && /never recorded/.test(r.reason), JSON.stringify(r));
	r = await withState([stateOf(greenCi.head, { backfilled: true })]);
	t("a backfilled Ready is not a live record", r.refused_by === "state" && /after the fact/.test(r.reason), JSON.stringify(r));
	r = await withState([stateOf("zzzzzzz")]);
	t("a Ready recorded on another head is refused", r.refused_by === "state" && /not on the current head/.test(r.reason), JSON.stringify(r));
	r = await withState([stateOf(greenCi.head)]);
	t("a live Ready on this head passes the state half", r.decision === "pass", JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "see the comment", repoDir: empty, ci: greenCi, comments: ["unrelated", PROOF_BODY.slice(PROOF_BODY.indexOf("<!-- verify:report -->"))] });
	t("a verify report in a comment counts", r.decision === "pass", JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: { ...greenCi, head: "deadbeef00" }, comments: [] });
	t("a report run on an older commit than the CI head refuses on proof", r.refused_by === "proof" && /abc1234/.test(r.reason) && /deadbee/.test(r.reason), JSON.stringify(r));
	const { checksReport, withBlock, splice } = await import(pathToFileURL(join(skillDir("aw-verify", "testing", "AW_VERIFY_DIR"), "scripts", "verify-comment.mjs")).href);
	const fx = (f) => readFileSync(join(skillDir("aw-verify", "testing", "AW_VERIFY_DIR"), "scripts", "fixtures", "checks", f), "utf8");
	const failed = checksReport(fx("plan.md"), JSON.parse(fx("runs-fail.json")));
	r = await gate({ files: ["docs/guide.md"], body: withBlock("t", splice(splice("", "intent", failed.intent), "aggregate", failed.report)), repoDir: empty, ci: greenCi, comments: [] });
	t("a complete but ❌ Not verified report refuses on proof", r.refused_by === "proof" && /AC-2/.test(r.reason) && r.proof.some((p) => /Not verified/.test(p)), JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY.replace(/✅&nbsp;AC‑2/, "⬜&nbsp;AC‑2"), repoDir: empty, ci: greenCi, comments: [] });
	t("a criterion left ⬜ refuses on proof, naming it", r.refused_by === "proof" && /AC-2/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY + PROOF_BODY, repoDir: empty, ci: greenCi, comments: [] });
	t("a UI diff also needs its ui-verify spec block, and the how names run preview", r.refused_by === "proof" && /ui-verify spec/.test(r.how) && /run preview/.test(r.how), JSON.stringify(r));
	// Media freshness (rules/pr-comment.md § Media provenance): the gate's proof half also refuses a
	// re-stamped report whose screenshot is older than the head and the diff since then touches a UI file —
	// the dash0hq/dash0#30978/#30955/#30951 case, caught here with a real git repo, not a fake diffFiles.
	{
		const mediaRepo = mkdtempSync(join(tmpdir(), "atelier-gate-media-"));
		const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: mediaRepo, encoding: "utf8" });
		git("init", "-q", "-b", "main");
		// These tests exercise the proof half's media-freshness check, so this repo needs proof configured.
		mkdirSync(join(mediaRepo, ".agents", "aw"), { recursive: true });
		writeFileSync(join(mediaRepo, ".agents", "aw", "environments.yml"), "version: 1\nenvironments:\n  local: { url: http://x }\n");
		writeFileSync(join(mediaRepo, "README.md"), "x\n");
		git("add", "."); git("commit", "-qm", "base");
		const staleSha = git("rev-parse", "HEAD").trim();
		mkdirSync(join(mediaRepo, "components", "ui"), { recursive: true });
		writeFileSync(join(mediaRepo, "components", "ui", "Header.tsx"), "export const Header = () => null;\n");
		git("add", "."); git("commit", "-qm", "restyle header");
		const headSha = git("rev-parse", "HEAD").trim();
		const mediaIntent = "<details><summary>📋 Acceptance criteria — 1 criterion · 1 ✅</summary>\n\n| | Criterion | Proof |\n| :-- | :-- | :-- |\n| ✅&nbsp;AC‑1 | Header renders | ui:/x · browser |\n\n</details>";
		const mediaSpec = "<!-- ui-verify:v2 -->\n<details><summary>spec</summary>\n</details>\n<!-- /ui-verify:v2 -->\n";
		// The region's own <sub> sha is always the (re-stamped) head — upsert always advances it on every
		// write — while `itemSha` is what the embedded screenshot's own caption names: the exact gap this
		// closes, where provenProblems alone sees a report "run on the head" that still shows old media.
		const mediaAgg = (itemSha, extra = "") => withBlock(`${FLAG_BODY}\n${mediaSpec}`, splice(splice("", "intent", mediaIntent), "aggregate",
			`## ✅ Verified — x\n\n<img src="https://github.com/user-attachments/assets/aaaa" width="420" alt="Header renders · AC-1 · ${itemSha}">\n\n<sub>\`${headSha}\` · preview · 0 findings · updated now</sub>\n\n<details><summary>Details</summary>\n\nmore\n\n</details>${extra}`, { now: new Date(), head: headSha }));
		const mediaCi = { ...greenCi, head: headSha };
		r = await gate({ files: ["components/ui/Header.tsx"], body: mediaAgg(staleSha), repoDir: mediaRepo, ci: mediaCi, comments: [] });
		t("✗ a re-stamped report whose screenshot predates a UI-touching diff refuses on proof, naming the stale sha and the fix", r.refused_by === "proof" && r.proof.some((p) => p.includes(staleSha.slice(0, 7)) && p.includes("touches a UI file")), JSON.stringify(r));
		r = await gate({ files: ["components/ui/Header.tsx"], body: mediaAgg(headSha), repoDir: mediaRepo, ci: mediaCi, comments: [] });
		t("✓ a screenshot captured at the live head passes the media-freshness check", r.decision === "pass", JSON.stringify(r));
		const justified = `<!-- media:unchanged-since=${staleSha} — only copy changed, confirmed by hand -->\n${mediaAgg(staleSha)}`;
		r = await gate({ files: ["components/ui/Header.tsx"], body: justified, repoDir: mediaRepo, ci: mediaCi, comments: [] });
		t("✓ a media:unchanged-since justification naming the exact stale sha excuses it", r.decision === "pass", JSON.stringify(r));
		r = await gate({ files: ["components/ui/Header.tsx"], body: mediaAgg(staleSha), repoDir: mediaRepo, ci: mediaCi, comments: [], early: true });
		t("the early gate never checks media freshness (no verdict tied to a head yet)", r.decision === "pass", JSON.stringify(r));
		rmSync(mediaRepo, { recursive: true, force: true });
	}
	// proofRequired (rules: a repo never gets a new requirement it did not configure). A repo with no
	// .agents/aw/ at all has no criteria format and no stack to verify against, so proof is not required —
	// never refused, never invented, reported as "not required" rather than "not run": the clarification
	// behind dash0hq/dash0#31309's "/aw-verify is disproportionate" excuse is that proof is config-driven,
	// not that an unconfigured repo should still be asked and then let off with an excuse.
	{
		const noConfig = mkdtempSync(join(tmpdir(), "atelier-gate-noconfig-"));
		t("proofRequired: false by default with no .agents/aw/ at all", (await proofRequired(noConfig)) === false);
		mkdirSync(join(noConfig, ".agents", "aw"), { recursive: true });
		writeFileSync(join(noConfig, ".agents", "aw", "environments.yml"), "version: 1\nenvironments:\n  local: { url: http://x }\n");
		t("proofRequired: true once environments.yml exists (aw-verify is set up)", (await proofRequired(noConfig)) === true);
		writeFileSync(join(noConfig, ".agents", "aw", "merge.yml"), "version: 1\nstage_requirements:\n  proof: never\n");
		t("proofRequired: an explicit stage_requirements.proof: never overrides environments.yml", (await proofRequired(noConfig)) === false);
		writeFileSync(join(noConfig, ".agents", "aw", "merge.yml"), "version: 1\nstage_requirements:\n  proof: always\n");
		rmSync(join(noConfig, ".agents", "aw", "environments.yml"), { force: true });
		t("proofRequired: an explicit stage_requirements.proof: always overrides a missing environments.yml", (await proofRequired(noConfig)) === true);
		writeFileSync(join(noConfig, ".agents", "aw", "merge.yml"), "version: 1\nstage_requirements:\n  proof: sometimes\n");
		let threw = "";
		try { await proofRequired(noConfig); } catch (e) { threw = e.message; }
		t("proofRequired: an unknown value throws, never defaults to a guess", /must be "always" or "never"/.test(threw), threw);
		rmSync(join(noConfig, ".agents", "aw", "merge.yml"), { force: true });
		// .agents/aw/atelier.yml wins over merge.yml; its `auto` falls back to environments.yml.
		const atelierYml = join(noConfig, ".agents", "aw", "atelier.yml");
		writeFileSync(join(noConfig, ".agents", "aw", "merge.yml"), "version: 1\nstage_requirements:\n  proof: always\n");
		writeFileSync(atelierYml, "version: 1\nstages:\n  ready:\n    proof: never\n");
		t("proofRequired: atelier.yml stages.ready.proof wins over merge.yml", (await proofRequired(noConfig)) === false);
		writeFileSync(atelierYml, "version: 1\n");
		t("proofRequired: merge.yml's proof still applies when atelier.yml sets none", (await proofRequired(noConfig)) === true);
		writeFileSync(atelierYml, "version: 1\nstages:\n  ready:\n    proof: auto\n");
		t("proofRequired: atelier.yml with proof auto ignores merge.yml and reads environments.yml", (await proofRequired(noConfig)) === existsSync(join(noConfig, ".agents", "aw", "environments.yml")));
		writeFileSync(atelierYml, "version: 1\nstages:\n  ready:\n    proof: sometimes\n");
		threw = "";
		try { await proofRequired(noConfig); } catch (e) { threw = e.message; }
		t("✗ proofRequired: an invalid atelier.yml throws, naming the path", /atelier\.yml is invalid: stages\.ready\.proof/.test(threw), threw);
		rmSync(atelierYml, { force: true });
		rmSync(join(noConfig, ".agents", "aw", "merge.yml"), { force: true });
		// gate(): with no config at all, a diff with no verify report still passes — proof is not required,
		// not refused, and the field says so rather than reading as a generic "not checked".
		r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: noConfig, ci: greenCi, comments: [] });
		t("✓ an unconfigured repo's diff with no report passes: proof is not required, not refused", r.decision === "pass" && r.refused_by === null && r.proof_required === false && r.proof === "not required (not configured for this repo)" && /proof not required/.test(r.reason), JSON.stringify(r));
		r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY, repoDir: noConfig, ci: greenCi, comments: [] });
		t("✓ an unconfigured repo's UI diff with a flag contract but no ui-verify spec still passes — visual-test proof is part of the same unconfigured proof half", r.decision === "pass" && r.proof_required === false, JSON.stringify(r));
		r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: noConfig, comments: [], early: true });
		t("✓ the early gate on an unconfigured repo never refuses on proof either", r.decision === "pass" && r.proof_required === false, JSON.stringify(r));
		// Opting in: a repo with no environments.yml can still require proof explicitly.
		mkdirSync(join(noConfig, ".agents", "aw"), { recursive: true });
		writeFileSync(join(noConfig, ".agents", "aw", "merge.yml"), "version: 1\nstage_requirements:\n  proof: always\n");
		r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: noConfig, ci: greenCi, comments: [] });
		t("✓ stage_requirements.proof: always refuses on proof even with no environments.yml", r.decision === "refuse" && r.refused_by === "proof" && r.proof_required === true, JSON.stringify(r));
		rmSync(noConfig, { recursive: true, force: true });
		// And the configured case (the repos above with environments.yml) names proof_required: true.
		r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: greenCi, comments: [] });
		t("✓ a configured repo's complete report still passes, and says proof_required: true", r.decision === "pass" && r.proof_required === true && r.proof === "report complete", JSON.stringify(r));
	}
	r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: empty, ci: red, comments: [] });
	t("red CI still refuses on ci before proof", r.refused_by === "ci", JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: "no contract", repoDir: empty, ci: greenCi, comments: [] });
	t("a contract refusal still wins over proof", r.refused_by === "contract");
	r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: empty, comments: [], early: true });
	t("✓ the early gate refuses a PR with no verify report, while still in Build", r.refused_by === "proof" && /no intent region/.test(r.reason) && /Still in Build/.test(r.how) && r.ci === "not checked (--early)", JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: withBlock("t", splice(splice("", "intent", failed.intent), "aggregate", failed.report)), repoDir: empty, comments: [], early: true });
	t("the early gate asks for the report's shape, not --proven: a ❌ verdict is Ready's to fix", r.decision === "pass" && /proven at Ready/.test(r.reason), JSON.stringify(r));
	const noChecks = { state: "not-run", ran: false, head: "abc1234", reason: "CI not run at abc1234: no checks reported" };
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: noChecks, comments: [] });
	t("✓ no checks reported in a repo with no CI workflow passes the CI half, and says so", r.refused_by === null && r.ci.no_ci === true && /no CI in this repo/.test(r.reason), JSON.stringify(r));
	const withCi = mkdtempSync(join(tmpdir(), "atelier-gate-ci-"));
	mkdirSync(join(withCi, ".github", "workflows"), { recursive: true });
	writeFileSync(join(withCi, ".github", "workflows", "ci.yml"), "on:\n  pull_request:\njobs: {}\n");
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: withCi, ci: noChecks, comments: [] });
	t("✗ no checks reported in a repo that has a CI workflow still refuses on ci", r.refused_by === "ci" && !r.ci.no_ci, JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: noChecks, comments: [], noCiRepoKnown: false });
	t("✗ a directory not known to be the PR's repo never passes no CI (fails closed)", r.refused_by === "ci" && !r.ci.no_ci, JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: PROOF_BODY, repoDir: empty, ci: { ...noChecks, reason: "CI not run at abc1234: every required check skipped (4)" }, comments: [] });
	t("✗ skipped checks are never read as no CI", r.refused_by === "ci", JSON.stringify(r));
	rmSync(withCi, { recursive: true, force: true });
	r = await gate({ files: ["docs/guide.md"], body: "no report", repoDir: empty });
	t("the contract-only gate never checks proof", r.decision === "pass" && r.proof === "not checked (--contract-only)", JSON.stringify(r));
	const real = await ciFromRollup(JSON.parse(readFileSync(join(skillDir("prepare", "delivery", "PREPARE_DIR"), "scripts", "fixtures", "skipped-plus-vercel.json"), "utf8")));
	r = await gate({ files: ["src/components/Header.tsx"], body: FLAG_BODY, repoDir: empty, ci: real });
	t("PR #29652's real rollup (16 skipped + Vercel) refuses", r.decision === "refuse" && /CI not run/.test(r.reason), r.reason);
	// A hosted production service (deploy detection is not manual): every PR needs a contract or an opt-out.
	const hostedDir = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	mkdirSync(join(hostedDir, ".agents", "aw"), { recursive: true });
	writeFileSync(join(hostedDir, ".agents", "aw", "release.yml"), "environments:\n  production:\n    url: x\n    deploy:\n      detect: { attribute: service.version, equals: merge_sha }\nflags:\n  providers: []\n");
	const BEFORE_AFTER = FLAG_BODY.replace(/, "flag": \{[^}]*\}, "cohort": \{[^}]*\}, "reversibility": "flag"/, "");
	t("hostedRepo: detect attribute is hosted, manual and none are not", (await hostedRepo(hostedDir)) && !(await hostedRepo(noProv)) && !(await hostedRepo(empty)));
	r = await gate({ files: ["scripts/worker.mjs"], body: "no contract", repoDir: hostedDir });
	t("hosted: a non-UI diff with neither contract nor marker refuses, naming both fixes", r.decision === "refuse" && r.hosted && /--draft-contract/.test(r.how) && /deployment-verify:none/.test(r.how), JSON.stringify(r));
	r = await gate({ files: ["scripts/worker.mjs"], body: BEFORE_AFTER, repoDir: hostedDir });
	t("hosted: a before/after contract passes a non-UI diff", r.decision === "pass" && /before\/after/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["scripts/worker.mjs"], body: FLAG_BODY, repoDir: hostedDir });
	t("hosted: a flag contract passes a non-UI diff", r.decision === "pass" && r.flag === "newHeader", JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "x\n<!-- deployment-verify:none — docs only, nothing deploys -->", repoDir: hostedDir });
	t("hosted: an opt-out with a reason passes, quoting it", r.decision === "pass" && /docs only, nothing deploys/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "x\n<!-- deployment-verify:none — -->", repoDir: hostedDir });
	t("hosted: an opt-out with no reason refuses", r.decision === "refuse" && /gives no reason/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["scripts/worker.mjs"], body: BEFORE_AFTER.replace(/"service": "ui", /, ""), repoDir: hostedDir });
	t("hosted: an invalid before/after contract refuses with deployment-verify's reason", r.decision === "refuse" && /missing "service"/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: "x\n<!-- deployment-verify:none — trust me -->", repoDir: hostedDir });
	t("hosted: a UI diff still needs a flag contract, the opt-out does not pass it", r.decision === "refuse" && /user-visible/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["scripts/worker.mjs"], body: "no contract", repoDir: noProv });
	t("not hosted (no deploy detection): a non-UI diff passes as before", r.decision === "pass" && r.hosted === false, JSON.stringify(r));
	// A small user-visible change may ship without a flag (rules/flag-policy.md): marker + no trigger, and in a hosted repo the before/after contract.
	const st = (o) => Object.fromEntries(Object.entries(o).map(([path, [changeType, additions, deletions]]) => [path, { path, changeType, additions, deletions }]));
	const stats = (o) => diffStats(Object.values(st(o)));
	const HDR = "src/components/Header.tsx";
	const mark = (text) => `x\n<!-- atelier:no-flag — ${text} -->`;
	const small = stats({ [HDR]: ["MODIFIED", 3, 2] });
	t("parseNoFlag: class, flag and reason", JSON.stringify(parseNoFlag(mark("already-flagged newHeader: behind the live flag"))) === JSON.stringify({ class: "already-flagged", flag: "newHeader", reason: "behind the live flag" }) && parseNoFlag(mark("copy: fix a typo")).reason === "fix a typo" && parseNoFlag("no marker") === null);
	t("parseNoFlag: a class with a digit (a11y) parses and passes its class check", parseNoFlag(mark("a11y: add an aria-label")).class === "a11y" && noFlagProblem(parseNoFlag(mark("a11y: add an aria-label"))) === null);
	t("diffStats: takes the gh object form and the bare array alike", JSON.stringify(diffStats({ files: [{ path: "a.tsx", additions: 1, deletions: 0, changeType: "MODIFIED" }] })) === JSON.stringify(diffStats([{ path: "a.tsx", additions: 1, deletions: 0, changeType: "MODIFIED" }])));
	t("noFlagProblem: an unlisted class is open by default (reversibility, not an enum), missing reason, and already-flagged with no flag", noFlagProblem(parseNoFlag(mark("tweak: x"))) === null && /no reason/.test(noFlagProblem(parseNoFlag(mark("copy")))) && /needs the flag key/.test(noFlagProblem(parseNoFlag(mark("already-flagged: x")))) && noFlagProblem(parseNoFlag(mark("bugfix: x"))) === null);
	r = await gate({ files: [HDR], body: mark("copy: fix a typo in the header"), repoDir: empty, stats: small });
	t("no flag: a classed small change in a repo that is not hosted passes, saying nothing watches it", r.decision === "pass" && r.no_flag_class === "copy" && r.warning === NO_DEPLOY_VERIFY_WARNING && !r.has_flag_contract && r.flag_triggers.length === 0, JSON.stringify(r));
	r = await gate({ files: [HDR], body: `${BEFORE_AFTER}\n${mark("bugfix: restore the sort order")}`, repoDir: hostedDir, stats: small });
	t("no flag: in a hosted repo the marker plus a before/after contract passes, verified on the deploy", r.decision === "pass" && r.no_flag_class === "bugfix" && /verified on the deploy/.test(r.reason) && r.warning === null, JSON.stringify(r));
	r = await gate({ files: [HDR], body: mark("bugfix: restore the sort order"), repoDir: hostedDir, stats: small });
	t("no flag: in a hosted repo the marker alone refuses and asks for the before/after contract", r.decision === "refuse" && /needs a before\/after contract/.test(r.reason) && /--draft-contract/.test(r.how), JSON.stringify(r));
	r = await gate({ files: [HDR], body: `${BEFORE_AFTER.replace(/"service": "ui", /, "")}\n${mark("bugfix: x")}`, repoDir: hostedDir, stats: small });
	t("no flag: an invalid before/after contract refuses with deployment-verify's reason", r.decision === "refuse" && /missing "service"/.test(r.reason), r.reason);
	r = await gate({ files: [HDR], body: `${FLAG_BODY}\n${mark("copy: x")}`, repoDir: empty, stats: small });
	t("a flag contract wins over a marker: it passes as before, with no no-flag class", r.decision === "pass" && r.flag === "newHeader" && r.no_flag_class === null, JSON.stringify(r));
	const route = stats({ "src/app/billing/page.tsx": ["ADDED", 20, 0] });
	r = await gate({ files: ["src/app/billing/page.tsx"], body: mark("internal: a small page"), repoDir: empty, stats: route });
	t("trigger: a new route needs a flag whatever the marker says", r.decision === "refuse" && /a flag is required: new route src\/app\/billing\/page\.tsx/.test(r.reason) && /"flag"/.test(r.how) && !/atelier:no-flag/.test(r.how), JSON.stringify(r));
	r = await gate({ files: [HDR], body: mark("refactor: split the header"), repoDir: empty, stats: stats({ [HDR]: ["MODIFIED", 120, 60] }) });
	t("trigger: a diff over the line limit needs a flag", r.decision === "refuse" && /180 changed UI lines, over the limit of 150/.test(r.reason), r.reason);
	t("a refusal with only the line limit open is size-only, with or without the MERGE_GATE prefix", isSizeOnlyRefusal(r.reason) && isSizeOnlyRefusal(`MERGE_GATE: refuse — ${r.reason}`), r.reason);
	t("✗ a hard trigger beside the size line, a missing marker, or a one-way reason using the same words is not size-only", !isSizeOnlyRefusal("user-visible diff, a flag is required: new route src/app/x/page.tsx; 180 changed UI lines, over the limit of 150") && !isSizeOnlyRefusal("user-visible diff without a flag contract; a flag is required: 180 changed UI lines, over the limit of 150") && !isSizeOnlyRefusal("user-visible diff, a flag is required: this changed UI lines, over the limit of what a human reviewed") && !isSizeOnlyRefusal("") && !isSizeOnlyRefusal(null));
	t("gate() surfaces which rule fired and the full UI line count when nothing is Storybook", r.trigger_kinds === "size_lines" && r.ui_lines === 180 && r.story_lines === 0, JSON.stringify(r));
	const routeAndSize = stats({ "src/app/billing/page.tsx": ["ADDED", 20, 0], [HDR]: ["MODIFIED", 120, 60] });
	r = await gate({ files: ["src/app/billing/page.tsx", HDR], body: mark("internal: a page plus a big header edit"), repoDir: empty, stats: routeAndSize });
	t("gate() dedupes and orders trigger_kinds by first hit: route before size_lines", r.decision === "refuse" && r.trigger_kinds === "route,size_lines", JSON.stringify(r));
	const STORY = "src/components/Header.stories.tsx";
	const storySplit = stats({ [HDR]: ["MODIFIED", 100, 0], [STORY]: ["MODIFIED", 80, 0] });
	r = await gate({ files: [HDR, STORY], body: mark("internal: header plus its story"), repoDir: empty, stats: storySplit });
	t("gate() splits ui_lines from story_lines, and only the production UI lines count against the limit", r.decision === "pass" && r.trigger_kinds === null && r.ui_lines === 100 && r.story_lines === 80, JSON.stringify(r));
	r = await gate({ files: [HDR, STORY], body: mark("internal: a big header edit plus its story"), repoDir: empty, stats: stats({ [HDR]: ["MODIFIED", 151, 0], [STORY]: ["MODIFIED", 80, 0] }) });
	t("production UI lines over the limit still need a flag, and the reason counts them alone", r.decision === "refuse" && r.trigger_kinds === "size_lines" && /151 changed UI lines, over the limit of 150/.test(r.reason), JSON.stringify(r));
	const FEED = "src/components/stories/StoryFeed.tsx";
	r = await gate({ files: [FEED], body: mark("internal: the stories feed"), repoDir: empty, stats: stats({ [FEED]: ["MODIFIED", 151, 0] }) });
	t("✗ a product file under a folder named stories/ is production UI and counts against the limit", r.decision === "refuse" && r.trigger_kinds === "size_lines" && r.ui_lines === 151 && r.story_lines === 0, JSON.stringify(r));
	const storyOnly = stats({ [STORY]: ["ADDED", 200, 0] });
	r = await gate({ files: [STORY], body: mark("internal: a big new story"), repoDir: empty, stats: storyOnly });
	t("a Storybook-only diff is never over the size limit: its lines and its file are not production UI", r.decision === "pass" && r.trigger_kinds === null && r.ui_lines === 0 && r.story_lines === 200, JSON.stringify(r));
	const stories = stats({ "src/components/A.stories.tsx": ["ADDED", 5, 0], "src/components/B.stories.tsx": ["ADDED", 5, 0], "src/components/C.stories.tsx": ["ADDED", 5, 0], "src/components/A.tsx": ["ADDED", 5, 0] });
	r = await gate({ files: Object.keys(stories), body: mark("internal: a component and its stories"), repoDir: empty, stats: stories });
	t("new Storybook files do not count against the new-UI-file limit", r.decision === "pass" && r.trigger_kinds === null, JSON.stringify(r));
	r = await gate({ files: ["scripts/worker.mjs"], body: "no contract", repoDir: empty, stats: diffStats([{ path: "scripts/worker.mjs", changeType: "MODIFIED", additions: 3, deletions: 1 }]) });
	t("a non-UI diff with no trigger records no trigger_kinds, and a zero UI/story line split (no matched UI files to measure)", r.decision === "pass" && r.trigger_kinds === null && r.ui_lines === 0 && r.story_lines === 0, JSON.stringify(r));
	r = await gate({ files: [HDR], body: mark("copy: fix a typo"), repoDir: empty });
	t("no stats at all: ui_lines/story_lines stay null, not zero — there is nothing to measure from", r.decision === "refuse" && r.ui_lines === null && r.story_lines === null && r.trigger_kinds === null, JSON.stringify(r));
	const three = stats({ "src/components/A.tsx": ["ADDED", 5, 0], "src/components/B.tsx": ["ADDED", 5, 0], "src/components/C.tsx": ["ADDED", 5, 0] });
	r = await gate({ files: Object.keys(three), body: mark("internal: extract"), repoDir: empty, stats: three });
	t("trigger: more than two new UI files needs a flag", r.decision === "refuse" && /3 new UI files, over the limit of 2/.test(r.reason), r.reason);
	t("a refusal with only the new-file limit open is size-only", isSizeOnlyRefusal(r.reason), r.reason);
	const noType = diffStats(Object.keys(three).map((path) => ({ path, additions: 5, deletions: 0 })));
	r = await gate({ files: Object.keys(three), body: mark("internal: extract"), repoDir: empty, stats: noType });
	t("a file with no change type is unknown, so the marker is refused (fails closed)", r.decision === "refuse" && /size is unknown/.test(r.reason) && r.flag_triggers === null, JSON.stringify(r));
	const renamed = stats({ "src/app/billing/page.tsx": ["RENAMED", 0, 0] });
	r = await gate({ files: ["src/app/billing/page.tsx"], body: mark("refactor: move the page"), repoDir: empty, stats: renamed });
	t("trigger: a page renamed into a route glob is a new route", r.decision === "refuse" && /new route src\/app\/billing\/page\.tsx/.test(r.reason), r.reason);
	const copied = stats({ "src/app/billing/page.tsx": ["COPIED", 20, 0] });
	r = await gate({ files: ["src/app/billing/page.tsx"], body: mark("internal: copy"), repoDir: empty, stats: copied });
	t("trigger: a page copied into a route glob is a new route", r.decision === "refuse" && /new route/.test(r.reason), r.reason);
	const moved = stats({ "src/components/A.tsx": ["RENAMED", 0, 0], "src/components/B.tsx": ["RENAMED", 0, 0], "src/components/C.tsx": ["RENAMED", 0, 0] });
	r = await gate({ files: Object.keys(moved), body: mark("refactor: move three components"), repoDir: empty, stats: moved });
	t("renamed components add no code, so they are not counted as new UI files", r.decision === "pass" && r.no_flag_class === "refactor", JSON.stringify(r));
	r = await gate({ files: ["src/app/billing/page.tsx"], body: "no contract", repoDir: empty, stats: route });
	t("a trigger with no marker refuses on the flag, naming the trigger and offering no no-flag way", r.decision === "refuse" && /no <!-- deployment-verify:v1 -->.*a flag is required: new route/.test(r.reason) && !/atelier:no-flag/.test(r.how), r.reason);
	r = await gate({ files: [HDR], body: mark("tweak: x, with a real reason"), repoDir: empty, stats: small });
	t("an unlisted class passes by default: the class documents the reason, the gate no longer enforces an enum", r.decision === "pass" && r.no_flag_class === "tweak", JSON.stringify(r));
	r = await gate({ files: [HDR], body: mark("copy"), repoDir: empty, stats: small });
	t("a marker with no reason refuses", r.decision === "refuse" && /no reason/.test(r.reason), r.reason);
	r = await gate({ files: [HDR], body: mark("copy: fix a typo"), repoDir: empty });
	t("no stats: the marker is refused (fails closed), saying how to give them", r.decision === "refuse" && /size is unknown/.test(r.reason) && /--files-json/.test(r.how) && r.flag_triggers === null, JSON.stringify(r));
	r = await gate({ files: [HDR], body: mark("copy: fix a typo"), repoDir: empty, stats: stats({}) });
	t("a UI file missing from the stats is unknown too", r.decision === "refuse" && /size is unknown/.test(r.reason), r.reason);
	r = await gate({ files: [HDR], body: mark("already-flagged newHeader: inside the live flag"), repoDir: empty, stats: small });
	t("already-flagged names the flag and passes", r.decision === "pass" && /no flag \(already-flagged newHeader\)/.test(r.reason), r.reason);
	r = await gate({ files: [HDR], body: "no contract", repoDir: empty, stats: small });
	t("without a marker the refusal names both ways through", r.decision === "refuse" && /--draft-contract/.test(r.how) && /atelier:no-flag/.test(r.how) && !/cohort/.test(r.how), r.how);
	r = await gate({ files: ["docs/guide.md"], body: mark("copy: x"), repoDir: empty, stats: stats({ "docs/guide.md": ["MODIFIED", 1, 1] }) });
	t("a marker on a docs-only diff changes nothing", r.decision === "pass" && r.no_flag_class === null && !r.user_visible, JSON.stringify(r));
	// The repo's own policy (.agents/aw/merge.yml flag_policy) over the defaults.
	const policyDir = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	mkdirSync(join(policyDir, ".agents", "aw"), { recursive: true });
	const setPolicy = (yml) => writeFileSync(join(policyDir, ".agents", "aw", "merge.yml"), `version: 1\nflag_policy:\n${yml}`);
	setPolicy("  max_unflagged_lines: 4\n");
	r = await gate({ files: [HDR], body: mark("copy: x"), repoDir: policyDir, stats: small });
	t("policy: a lower max_unflagged_lines refuses a diff the defaults allow", r.decision === "refuse" && /5 changed UI lines, over the limit of 4/.test(r.reason), r.reason);
	setPolicy("  always_flag:\n    - src/components/Header.tsx\n");
	r = await gate({ files: [HDR], body: mark("copy: x"), repoDir: policyDir, stats: small });
	t("policy: an always_flag path needs a flag whatever its size", r.decision === "refuse" && /Header\.tsx is on the repo's always-flag list/.test(r.reason), r.reason);
	setPolicy("  route_globs: [\"src/screens/**\"]\n");
	const screen = stats({ "src/screens/Home.tsx": ["ADDED", 9, 0] });
	r = await gate({ files: ["src/screens/Home.tsx"], body: mark("internal: x"), repoDir: policyDir, stats: screen });
	t("policy: route_globs replace the default routes", r.decision === "refuse" && /new route src\/screens\/Home\.tsx/.test(r.reason), r.reason);
	r = await gate({ files: ["src/app/billing/page.tsx"], body: mark("internal: a small page"), repoDir: policyDir, stats: route });
	t("policy: a default route is no route once route_globs is set", r.decision === "pass", JSON.stringify(r));
	setPolicy("  classes: [bugfix]\n");
	r = await gate({ files: [HDR], body: mark("copy: x"), repoDir: policyDir, stats: small });
	t("policy: a narrowed class list refuses a class the repo dropped", r.decision === "refuse" && /class "copy" is not allowed \(one of bugfix\)/.test(r.reason), r.reason);
	setPolicy("  require_flag: always\n");
	r = await gate({ files: [HDR], body: mark("copy: x"), repoDir: policyDir, stats: small });
	t("policy: require_flag: always keeps the flag rule for every user-visible diff", r.decision === "refuse" && /names no flag|no <!-- deployment-verify:v1/.test(r.reason) && !/atelier:no-flag/.test(r.how), JSON.stringify(r));
	r = await gate({ files: [HDR], body: FLAG_BODY, repoDir: policyDir, stats: small });
	t("policy: require_flag: always still passes a flag contract", r.decision === "pass", JSON.stringify(r));
	for (const [yml, why] of [["  max_unflagged_lines: lots\n", /non-negative number/], ["  classes: [hotfix]\n", /unknown hotfix/], ["  require_flag: never\n", /must be "always"/]]) {
		setPolicy(yml);
		let threw = "";
		try {
			await loadFlagPolicy(policyDir);
		} catch (e) {
			threw = e.message;
		}
		t(`policy: ${yml.trim()} throws, so the gate exits 2 and never merges on a misread policy`, why.test(threw), threw);
	}
	writeFileSync(join(policyDir, ".agents", "aw", "merge.yml"), "version: 1\napproval:\n  wait_for: [x]\n");
	t("policy: a merge.yml with no flag_policy gives the defaults", (await loadFlagPolicy(policyDir)) === DEFAULT_FLAG_POLICY && (await loadFlagPolicy(empty)) === DEFAULT_FLAG_POLICY);
	writeFileSync(join(policyDir, ".agents", "aw", "merge.yml"), "version: 1\nflag_policy:\n  max_unflagged_lines: 999\n");
	writeFileSync(join(policyDir, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  merge:\n    flag_policy:\n      always_flag: [\"src/billing/**\"]\n      max_new_ui_files: 4\n");
	let fromAtelier = await loadFlagPolicy(policyDir);
	t("policy: atelier.yml stages.merge.flag_policy wins over merge.yml, over the defaults", JSON.stringify(fromAtelier.alwaysFlag) === '["src/billing/**"]' && fromAtelier.maxNewUiFiles === 4 && fromAtelier.maxUnflaggedLines === 150 && fromAtelier.routeGlobs === DEFAULT_FLAG_POLICY.routeGlobs, JSON.stringify(fromAtelier));
	writeFileSync(join(policyDir, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  merge:\n    flag_policy:\n      require_flag: sometimes\n");
	let atelierThrew = "";
	try { await loadFlagPolicy(policyDir); } catch (e) { atelierThrew = e.message; }
	t("✗ policy: an invalid atelier.yml flag_policy throws, so the gate never merges on it", /atelier\.yml is invalid: stages\.merge\.flag_policy\.require_flag/.test(atelierThrew), atelierThrew);
	writeFileSync(join(policyDir, ".agents", "aw", "atelier.yml"), "version: 1\n");
	t("policy: merge.yml flag_policy still applies when atelier.yml sets none", (await loadFlagPolicy(policyDir)).maxUnflaggedLines === 999);
	rmSync(join(policyDir, ".agents", "aw", "atelier.yml"), { force: true });
	t("diffStats reads gh's changeType", diffStats([{ path: "a", additions: 1, deletions: 2, changeType: "ADDED" }]).a.status === "added");

	// Human-verified (rules/flag-policy.md § Human-verified): a person's explicit word, recorded on the PR's
	// atelier state comment by state.mjs --human-verified, bypasses the flag requirement entirely — hard
	// triggers and require_flag included — because both exist only for a change nobody had looked at. Never
	// inferred: a plain approval comment, a bot's, or silence, is read as nothing.
	t("findHumanVerified: no comments, and a state comment carrying none, are both null", findHumanVerified([]) === null && findHumanVerified([stateOf(greenCi.head)]) === null);
	t("findHumanVerified: a comment that is not the atelier state comment is never read as one", findHumanVerified(["Approved, looks good to me!", "LGTM, ship it"]) === null);
	const hvStateOf = (sha, by = "Mads", note = "") => `<!-- atelier:v1 -->\n<!-- atelier:v1:state ${JSON.stringify({ v: 1, stages: {}, human_verified: { by, sha, note, at: "2026-01-01T00:00:00Z" } })} -->`;
	t("findHumanVerified reads by, sha, and note off the state comment", JSON.stringify(findHumanVerified([hvStateOf("abc1234", "Mads", "tested on preview")])) === JSON.stringify({ by: "Mads", sha: "abc1234", note: "tested on preview", at: "2026-01-01T00:00:00Z" }));
	const malformedHv = `<!-- atelier:v1 -->\n<!-- atelier:v1:state ${JSON.stringify({ v: 1, stages: {}, human_verified: { note: "no by or sha" } })} -->`;
	t("findHumanVerified refuses a signal missing by or sha, rather than guessing", findHumanVerified([malformedHv]) === null);
	t("humanVerifiedStatus: no signal, or one missing by/sha, is null", humanVerifiedStatus(null) === null && humanVerifiedStatus({ by: "Mads" }) === null);
	t("humanVerifiedStatus: with no head to compare against, a signal is taken as still good", humanVerifiedStatus({ by: "Mads", sha: "abc1234" }, {}).valid === true);
	t("humanVerifiedStatus: the same head is fresh", humanVerifiedStatus({ by: "Mads", sha: "abc1234" }, { head: "abc1234" }).valid === true);
	t("humanVerifiedStatus: a short sha matching a longer head is fresh", humanVerifiedStatus({ by: "Mads", sha: "abc1234" }, { head: "abc1234def0" }).valid === true);
	const noCheckout = humanVerifiedStatus({ by: "Mads", sha: "aaa1111" }, { head: "bbb2222" });
	t("humanVerifiedStatus: a moved head with no checkout to confirm the UI is unchanged goes stale", noCheckout.valid === false && /no checkout/.test(noCheckout.stale), JSON.stringify(noCheckout));

	// A real repo, so staleness is judged on an actual diff — the same is-ui-diff.mjs classifier the gate
	// uses everywhere else, the exact logic mediaFreshnessProblems applies to a stale screenshot.
	const hvRepo = mkdtempSync(join(tmpdir(), "atelier-gate-hv-"));
	const hvGit = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: hvRepo, encoding: "utf8" });
	hvGit("init", "-q", "-b", "main");
	writeFileSync(join(hvRepo, "README.md"), "x\n");
	mkdirSync(join(hvRepo, "components", "ui"), { recursive: true });
	writeFileSync(join(hvRepo, "components", "ui", "Header.tsx"), "export const Header = () => null;\n");
	hvGit("add", "."); hvGit("commit", "-qm", "base");
	const verifiedSha = hvGit("rev-parse", "HEAD").trim();
	writeFileSync(join(hvRepo, "README.md"), "x\ny\n");
	hvGit("add", "."); hvGit("commit", "-qm", "docs only");
	const docsHead = hvGit("rev-parse", "HEAD").trim();
	writeFileSync(join(hvRepo, "components", "ui", "Header.tsx"), "export const Header = () => <div />;\n");
	hvGit("add", "."); hvGit("commit", "-qm", "restyle header");
	const uiHead = hvGit("rev-parse", "HEAD").trim();
	t("humanVerifiedStatus: a docs-only diff since the verified sha stays fresh", humanVerifiedStatus({ by: "Mads", sha: verifiedSha }, { head: docsHead, repoDir: hvRepo }).valid === true);
	const staleStatus = humanVerifiedStatus({ by: "Mads", sha: verifiedSha }, { head: uiHead, repoDir: hvRepo });
	t("humanVerifiedStatus: a diff touching a UI file since the verified sha goes stale", staleStatus.valid === false && /touches a UI file/.test(staleStatus.stale), JSON.stringify(staleStatus));

	// gate()/decide(): a valid signal passes a user-visible diff with none of the usual ways through. These
	// cases reach the proof half too (comments carry the signal, so proofCheck runs), so the body also
	// carries a complete report and a ui-verify spec block: the point under test is the contract half alone.
	// The verified sha is the one the proof fixture's own report names (greenCi.head), so the same evidence
	// passes the proof half and ties the human-verified signal to the live head, the way a real run would.
	const hvCi = (head) => ({ ...greenCi, head });
	const hvHead = greenCi.head;
	const hvProof = (contractText = "") => `${contractText}\n${PROOF_BODY}\n<!-- ui-verify:v2 -->\n<details><summary>spec</summary>\n</details>\n<!-- /ui-verify:v2 -->\n`;
	r = await gate({ files: ["src/app/billing/page.tsx"], body: hvProof("no contract"), repoDir: empty, stats: route, ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads", "tested on the preview deploy")] });
	t("human-verified: bypasses a hard trigger (new route) a no-flag marker alone could never clear", r.decision === "pass" && /human-verified by Mads/.test(r.reason) && /tested on the preview deploy/.test(r.reason) && r.human_verified?.valid === true, JSON.stringify(r));
	setPolicy("  require_flag: always\n");
	r = await gate({ files: [HDR], body: hvProof("no contract"), repoDir: policyDir, stats: small, ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads")] });
	t("human-verified: bypasses require_flag: always too — the policy exists for work nobody looked at", r.decision === "pass", JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: hvProof(FLAG_BODY), repoDir: empty, ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads", "double-checked the copy")] });
	t("human-verified: with a flag contract already, passes and offers to remove it (keeping the no-provider warning too)", r.decision === "pass" && r.flag === "newHeader" && /human-verified by Mads/.test(r.reason) && r.warning === [NO_PROVIDER_WARNING, flagRemovableWarning("newHeader")].join("; "), JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: hvProof("no contract"), repoDir: empty, ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads", "checked it myself")] });
	t("human-verified: in a repo with no hosted service, passes with the no-deploy-verify warning", r.decision === "pass" && r.warning === NO_DEPLOY_VERIFY_WARNING, JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: hvProof(BEFORE_AFTER), repoDir: hostedDir, ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads")] });
	t("human-verified: in a hosted repo, a before/after contract passes — verified on the deploy", r.decision === "pass" && /verified on the deploy/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["src/components/Header.tsx"], body: "no contract", repoDir: hostedDir, ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads")] });
	t("human-verified: in a hosted repo with no contract at all, still refuses — a human's review is not a deploy watch", r.decision === "refuse" && /does not replace the deploy-verify contract/.test(r.reason) && /before\/after contract/.test(r.how), JSON.stringify(r));
	r = await gate({ files: ["components/ui/Header.tsx"], body: "no contract", repoDir: hvRepo, ci: hvCi(uiHead), comments: [hvStateOf(verifiedSha, "Mads", "tested the old header")], stats: stats({ "components/ui/Header.tsx": ["MODIFIED", 3, 2] }) });
	t("human-verified: a stale signal (UI touched since) never bypasses the flag, and the refusal says why", r.decision === "refuse" && r.human_verified?.valid === false && /went stale/.test(r.reason) && /touches a UI file/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["src/app/billing/page.tsx"], body: "no contract", repoDir: empty, stats: route, ci: hvCi("cafe123"), comments: ["Approved by codereview-bot", "LGTM! ship it"] });
	t("human-verified: a bot's or a human's plain approval is never read as this signal", r.human_verified === null && r.decision === "refuse" && /a flag is required: new route/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["src/app/billing/page.tsx"], body: "no contract", repoDir: empty, comments: [hvStateOf("whatever", "Mads")], early: true });
	t("the early gate never reads the human-verified signal: nobody could have verified a report that does not exist yet", r.human_verified === null, JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "x", repoDir: empty, ci: hvCi("cafe123"), comments: [hvStateOf("cafe123", "Mads")] });
	t("a non-UI diff with no one-way-door trigger never looks at the human-verified signal — nothing there needs bypassing", r.human_verified === null && !r.user_visible, JSON.stringify(r));
	r = await gate({ files: ["db/migrations/0005_add_orders.sql"], body: hvProof("no contract"), repoDir: empty, stats: stats({ "db/migrations/0005_add_orders.sql": ["ADDED", 40, 0] }), ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads", "reviewed the migration and ran it on staging")] });
	t("human-verified also clears a one-way-door trigger on a non-UI diff (a migration), naming it as not-user-visible", r.decision === "pass" && !r.user_visible && /not user-visible, human-verified by Mads/.test(r.reason) && r.human_verified?.valid === true, JSON.stringify(r));
	rmSync(hvRepo, { recursive: true, force: true });

	rmSync(policyDir, { recursive: true, force: true });

	// Reversibility (rules/flag-policy.md § Two-way and one-way doors; dash0hq/dash0#31239): the door the
	// diff is, not the vocabulary the author used for it, decides the gate. A two-way door (undone by a plain
	// revert) ships on any honest class and reason; a one-way door (a migration, a schema/contract file, an
	// always-flag path, a removed route — the gate's own mechanical signals) needs a flag or a human's
	// approval whatever class the author gave it, because the author's word is exactly what a mislabeled
	// one-way change would also say.
	const migrationStats = stats({ "db/migrations/0007_drop_legacy_column.sql": ["ADDED", 12, 0] });
	r = await gate({ files: ["src/components/MenuDropdown.tsx"], body: mark("reorder: reorder and reword the dropdown's menu items to match the sidebar order"), repoDir: empty, stats: stats({ "src/components/MenuDropdown.tsx": ["MODIFIED", 8, 8] }) });
	t("dash0hq/dash0#31239: a reorder/reword two-way door passes with no flag, though its class is not one of the six examples", r.decision === "pass" && r.no_flag_class === "reorder" && r.warning === NO_DEPLOY_VERIFY_WARNING, JSON.stringify(r));
	for (const cls of ["bugfix", "copy", "style", "a11y", "refactor", "internal"]) {
		r = await gate({ files: [HDR], body: mark(`${cls}: a real reason for ${cls}`), repoDir: empty, stats: small });
		t(`regression: the ${cls} two-way-door example still passes by default`, r.decision === "pass" && r.no_flag_class === cls, JSON.stringify(r));
	}
	r = await gate({ files: ["db/migrations/0007_drop_legacy_column.sql"], body: "no contract", repoDir: empty, stats: migrationStats });
	t("a migration file is a one-way-door signal even though it is not a UI diff at all", r.decision === "refuse" && !r.user_visible && /one-way door/.test(r.reason) && /is a migration.*treated as irreversible/.test(r.reason), JSON.stringify(r));
	// Path-only signals (always_flag, one-way-door globs) need no stats at all, so an unknown size must
	// never make them disappear: the offline CLI (`--files` with no `--files-json`) runs with no stats, the
	// exact shape the real gate takes with `--contract-only` and no `--files-json` (SKILL.md's early gate).
	// A migration passing there for lack of line counts would reopen the whole gap this PR exists to close.
	r = await gate({ files: ["db/migrations/0007_drop_legacy_column.sql"], body: "no contract", repoDir: empty });
	t("a one-way-door path refuses even with no stats at all — an unknown size never erases a path match", r.decision === "refuse" && r.flag_triggers?.length === 1 && /is a migration.*treated as irreversible/.test(r.flag_triggers[0]), JSON.stringify(r));
	r = await gate({ files: ["docs/guide.md"], body: "", repoDir: empty });
	t("…while a diff with no path-only hit and no stats stays exactly as free as before (flag_triggers null, not refused)", r.decision === "pass" && r.flag_triggers === null, JSON.stringify(r));
	r = await gate({ files: ["db/migrations/0007_drop_legacy_column.sql"], body: mark("refactor: tidy the migration, output unchanged"), repoDir: empty, stats: migrationStats });
	const bareMigrationRefusal = await gate({ files: ["db/migrations/0007_drop_legacy_column.sql"], body: "no contract", repoDir: empty, stats: migrationStats });
	t("a one-way-door signal overrides a two-way class the author gave it — the mechanical check, not the label, decides, and the marker's class is never even read", r.decision === "refuse" && r.reason === bareMigrationRefusal.reason, JSON.stringify(r));
	// Migrations, precisely (rules/flag-policy.md § Migrations, precisely): the gate reads the file's own
	// content, not just its path, to tell an additive migration (flag-contained — the user's own stated
	// concession for a new nullable column or table) from a destructive one or one it could not classify
	// (irreversible, never guessed safe). `empty` has no such file on disk, so unreadable content is the
	// default for every bare `stats`-only test above; these two cases write the file for real.
	const migRepo = mkdtempSync(join(tmpdir(), "atelier-gate-mig-"));
	mkdirSync(join(migRepo, "db", "migrations"), { recursive: true });
	writeFileSync(join(migRepo, "db", "migrations", "0007_add_nickname.sql"), "ALTER TABLE users ADD COLUMN nickname text;\n");
	const additiveStats = stats({ "db/migrations/0007_add_nickname.sql": ["ADDED", 1, 0] });
	r = await gate({ files: ["db/migrations/0007_add_nickname.sql"], body: "no contract", repoDir: migRepo, stats: additiveStats });
	t("an additive migration (ADD COLUMN) is flag-contained, not irreversible, by its own content", r.decision === "refuse" && r.door?.tier === "one-way-flag-contained", JSON.stringify(r));
	r = await gate({ files: ["db/migrations/0007_add_nickname.sql"], body: FLAG_BODY, repoDir: migRepo, stats: additiveStats });
	t("…and a flag-contained migration passes behind a flag contract alone, even though it never touches a UI file", r.decision === "pass" && r.flag === "newHeader" && !r.user_visible && r.door?.tier === "one-way-flag-contained", JSON.stringify(r));
	writeFileSync(join(migRepo, "db", "migrations", "0008_drop_legacy.sql"), "ALTER TABLE users DROP COLUMN legacy_flag;\n");
	const destructiveStats = stats({ "db/migrations/0008_drop_legacy.sql": ["ADDED", 1, 0] });
	r = await gate({ files: ["db/migrations/0008_drop_legacy.sql"], body: FLAG_BODY, repoDir: migRepo, stats: destructiveStats });
	t("…but a destructive migration (DROP COLUMN) is irreversible even with the file right there to read — a flag alone still cannot pass it, it needs a human's word", r.decision === "refuse" && r.door?.tier === "one-way-irreversible" && /human's recorded word/.test(r.how), JSON.stringify(r));
	r = await gate({ files: ["db/migrations/0007_drop_legacy_column.sql"], body: FLAG_BODY, repoDir: empty, stats: migrationStats });
	t("a migration whose content cannot be read (no checkout, or the path given offline) still refuses behind a flag alone — unreadable is never assumed safe", r.decision === "refuse" && r.door?.tier === "one-way-irreversible", JSON.stringify(r));
	rmSync(migRepo, { recursive: true, force: true });
	const removedRoute = stats({ "src/app/legacy-reports/page.tsx": ["REMOVED", 0, 40] });
	r = await gate({ files: ["src/app/legacy-reports/page.tsx"], body: mark("internal: dead page, nobody links to it"), repoDir: empty, stats: removedRoute });
	t("removing a route is its own one-way door: the page is gone for whoever already has the link, not just reverted", r.decision === "refuse" && /removed route src\/app\/legacy-reports\/page\.tsx/.test(r.reason), r.reason);
	r = await gate({ files: [HDR], body: mark("reorder: large reorder of the settings page"), repoDir: empty, stats: stats({ [HDR]: ["MODIFIED", 120, 60] }) });
	t("size/blast-radius: even a two-way-door reorder past the line limit still needs a flag or a human, the same escalation a UI diff already had", r.decision === "refuse" && /180 changed UI lines, over the limit of 150/.test(r.reason), r.reason);

	// Large two-way doors (rules/flag-policy.md § Large two-way doors): the size trigger alone — no one-way-door
	// trigger hit — clears with real evidence instead of a flag. A before/after contract whose root_spans name
	// something touched is one way through; a fresh human-verified signal (already unconditional before this
	// change for the pass/refuse decision, since decideHumanVerified never looked at triggers to decide that)
	// is the other — it does now read triggers to tag the door's tier (below), never to decide pass or refuse.
	const bigStats = stats({ [HDR]: ["MODIFIED", 120, 60] });
	r = await gate({ files: [HDR], body: `${BEFORE_AFTER}\n${mark("reorder: large reorder, the contract watches the span it touches")}`, repoDir: empty, stats: bigStats });
	t("large two-way door: a before/after contract naming a touched span clears the size trigger with no flag", r.decision === "pass" && r.no_flag_class === "reorder" && /cleared by a before\/after contract naming the touched span/.test(r.reason), JSON.stringify(r));
	const emptySpansContract = BEFORE_AFTER.replace('"root_spans": ["GET /x"]', '"root_spans": []');
	r = await gate({ files: [HDR], body: `${emptySpansContract}\n${mark("reorder: large reorder, but the contract names no span")}`, repoDir: empty, stats: bigStats });
	t("…but an empty root_spans list names nothing the change touches, so it does not count as evidence", r.decision === "refuse" && /a flag is required: 180 changed UI lines/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: [HDR], body: hvProof(mark("reorder: large reorder, Mads looked at it directly")), repoDir: empty, stats: bigStats, ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads", "clicked through every variant")] });
	t("large two-way door: a fresh human-verified signal clears the size trigger too (decideHumanVerified never read triggers at all)", r.decision === "pass" && r.no_flag_class === "reorder" && r.human_verified?.valid === true, JSON.stringify(r));
	r = await gate({ files: [HDR], body: mark("reorder: large reorder, no evidence either way"), repoDir: empty, stats: bigStats });
	t("…and without either, the size trigger still stands even though it is the only thing wrong", r.decision === "refuse" && /a flag is required: 180 changed UI lines/.test(r.reason) && /atelier:no-flag/.test(r.how) === false, JSON.stringify(r));
	r = await gate({ files: [HDR], body: `${BEFORE_AFTER}\n${mark("reorder: large reorder with evidence")}`, repoDir: empty, stats: bigStats });
	t("no_flag_class is still set on the bypass path — it is a two-way door, not a one-way one with no flag", r.no_flag_class === "reorder", JSON.stringify(r));
	r = await gate({ files: [HDR], body: `${BEFORE_AFTER}\n"no contract"`, repoDir: empty, stats: bigStats });
	t("without a no-flag marker at all, the size-only refusal names the bypass that is already available, not a flag", r.decision === "refuse" && /large, but cleared by evidence — only the atelier:no-flag marker is missing/.test(r.reason) && /atelier:no-flag/.test(r.how), JSON.stringify(r));

	// Removed/renamed routes and API routes, precisely (rules/flag-policy.md § Removed route; motivated by
	// dash0hq/dash0#31239's reorder, where a rename with no redirect would otherwise have slipped through free).
	const renamedNoRedirect = stats({ "src/app/billing/page.tsx": ["RENAMED", 5, 0] });
	r = await gate({ files: ["src/app/billing/page.tsx"], body: mark("refactor: move the billing page"), repoDir: empty, stats: renamedNoRedirect });
	t("(a) a renamed route with no redirect touched in the PR is a one-way door, same as a plain delete", r.decision === "refuse" && /removed route src\/app\/billing\/page\.tsx, no redirect added in this PR/.test(r.reason), r.reason);
	const renamedWithRedirect = diffStats([{ path: "src/app/billing/page.tsx", changeType: "RENAMED", additions: 5, deletions: 0 }, { path: "next.config.js", changeType: "MODIFIED", additions: 3, deletions: 0 }]);
	r = await gate({ files: ["src/app/billing/page.tsx", "next.config.js"], body: "no contract", repoDir: empty, stats: renamedWithRedirect });
	t("…but a redirect-config file touched in the same PR clears the removed-route half specifically, leaving only the new-route trigger (a separate, unaffected hard trigger of its own)", r.decision === "refuse" && !/no redirect added/.test(r.reason) && /new route/.test(r.reason), r.reason);
	const reshapedStats = diffStats([{ path: "src/app/checks/[slug]/page.tsx", changeType: "RENAMED", additions: 4, deletions: 0, previousPath: "src/app/checks/[id]/page.tsx" }]);
	r = await gate({ files: ["src/app/checks/[slug]/page.tsx"], body: mark("refactor: rename the dynamic segment"), repoDir: empty, stats: reshapedStats });
	t("(b) a dynamic segment that changes shape ([id] -> [slug]) is a one-way door for anyone with the old URL, even when it is \"just a rename\"", r.decision === "refuse" && /dynamic segment changed shape from `src\/app\/checks\/\[id\]\/page\.tsx`/.test(r.reason), r.reason);
	const sameShapeStats = diffStats([{ path: "src/app/checks/[id]/page.tsx", changeType: "RENAMED", additions: 2, deletions: 0, previousPath: "src/app/checks/old/[id]/page.tsx" }]);
	r = await gate({ files: ["src/app/checks/[id]/page.tsx"], body: mark("refactor: move the folder, segment unchanged"), repoDir: empty, stats: sameShapeStats });
	t("…but the same segment name in the same position is not a shape change (still flagged as a plain removed route with no redirect, nothing extra)", !/dynamic segment changed shape/.test(r.reason), r.reason);
	const apiGoneStats = stats({ "app/api/orders/route.ts": ["REMOVED", 0, 40] });
	r = await gate({ files: ["app/api/orders/route.ts"], body: mark("internal: retire the orders endpoint"), repoDir: empty, stats: apiGoneStats });
	t("(c) a removed API route handler is its own trigger, named for its callers (programs), not folded into \"removed route\"", r.decision === "refuse" && /API route app\/api\/orders\/route\.ts removed or moved, a one-way door for its callers/.test(r.reason) && !/removed route app/.test(r.reason), r.reason);
	r = await gate({ files: ["src/app/billing/page.tsx"], body: mark("refactor: add a new page"), repoDir: empty, stats: stats({ "src/app/billing/page.tsx": ["ADDED", 20, 0] }) });
	t("an added route is never read as removed — only \"new route\" fires, unaffected by the removed-route check", r.decision === "refuse" && /new route/.test(r.reason) && !/removed route/.test(r.reason), r.reason);

	// A bare "**/pages/**" used to sit in the default route_globs and matched any directory literally
	// named "pages" anywhere in a repo, not just the old Next.js Pages Router convention — it
	// false-flagged a new test file under dash0hq/dash0's `pages/agent0-page/components/...` feature
	// folder (unrelated to routing) as a new route, forcing a flag the diff never needed.
	const featureFolderFile = stats({ "src/agent0/pages/agent0-page/components/messages/widget.test.tsx": ["ADDED", 30, 0] });
	r = await gate({ files: ["src/agent0/pages/agent0-page/components/messages/widget.test.tsx"], body: mark("bugfix: add a regression test"), repoDir: empty, stats: featureFolderFile });
	t("a file under a feature folder merely named \"pages\" is not a route — only the App Router's own page.{tsx,ts,jsx,js} files are", r.decision === "pass", JSON.stringify(r));

	// Author-declared one-way doors (rules/flag-policy.md § Author-declared one-way doors): raises the bar only.
	const oneWay = (why) => `x\n<!-- atelier:one-way — ${why} -->`;
	r = await gate({ files: ["src/jobs/sendInvoiceEmails.ts"], body: oneWay("writes invoice emails to the billing provider; cannot be recalled"), repoDir: empty, stats: stats({ "src/jobs/sendInvoiceEmails.ts": ["MODIFIED", 10, 2] }) });
	t("an atelier:one-way marker with a reason is a hard trigger, refusing even a diff no mechanical signal would catch", r.decision === "refuse" && /the PR is marked atelier:one-way: writes invoice emails/.test(r.reason), r.reason);
	r = await gate({ files: ["src/jobs/sendInvoiceEmails.ts"], body: `${oneWay("writes invoice emails")}\n${mark("internal: just a job change")}`, repoDir: empty, stats: stats({ "src/jobs/sendInvoiceEmails.ts": ["MODIFIED", 10, 2] }) });
	t("…and it is checked before the no-flag marker's own class, so a two-way class on the same PR is ignored, not merely outvoted", r.decision === "refuse" && /atelier:one-way/.test(r.reason) && r.no_flag_class === null, JSON.stringify(r));
	r = await gate({ files: ["src/jobs/sendInvoiceEmails.ts"], body: "x\n<!-- atelier:one-way -->", repoDir: empty, stats: stats({ "src/jobs/sendInvoiceEmails.ts": ["MODIFIED", 10, 2] }) });
	t("an atelier:one-way marker with no reason still refuses — a hard trigger needs the same honest reason a no-flag marker does", r.decision === "refuse" && /the atelier:one-way marker gives no reason/.test(r.reason), r.reason);
	r = await gate({ files: ["src/jobs/sendInvoiceEmails.ts"], body: oneWay("writes invoice emails"), repoDir: empty, stats: stats({ "src/jobs/sendInvoiceEmails.ts": ["MODIFIED", 10, 2] }) });
	t("a non-UI diff is reached by the one-way marker too — it is a hard trigger before is-ui-diff.mjs even gets asked", !r.user_visible && r.decision === "refuse", JSON.stringify(r));
	r = await gate({ files: [HDR], body: `${FLAG_BODY}\n${oneWay("also writes to billing")}`, repoDir: empty, stats: small });
	t("a flag contract still wins over the marker, same as any other trigger — behind a flag, the door question does not block the merge", r.decision === "pass" && r.flag === "newHeader", JSON.stringify(r));

	// The one-way tiers (rules/flag-policy.md § The one-way tiers): flag-contained ships autonomously (merge,
	// deploy, Atelier steps the flag itself, auto-reverts on a failed verify); outward ships flag-off, but only
	// a human flips it; irreversible needs a human's recorded approval before the merge, whatever flag it has.
	const oneWayTier = (tier, why) => `x\n<!-- atelier:one-way:${tier} — ${why} -->`;
	r = await gate({ files: ["src/jobs/backfillUserStats.ts"], body: oneWayTier("flag-contained", "a backfill gated by the new stats flag"), repoDir: empty, stats: stats({ "src/jobs/backfillUserStats.ts": ["MODIFIED", 10, 2] }) });
	t("an author can name the flag-contained tier directly with :flag-contained", r.decision === "refuse" && r.door?.tier === "one-way-flag-contained", JSON.stringify(r.door));
	r = await gate({ files: ["src/jobs/sendInvoiceEmails.ts"], body: oneWayTier("outward", "sends an email that cannot be recalled"), repoDir: empty, stats: stats({ "src/jobs/sendInvoiceEmails.ts": ["MODIFIED", 10, 2] }) });
	t("…:outward names the outward tier, but an author-declared hit still refuses — the mechanical free pass is only for a path match, never a declared one", r.decision === "refuse" && r.door?.tier === "one-way-outward", JSON.stringify(r.door));
	r = await gate({ files: ["src/jobs/deleteAllSessions.ts"], body: oneWayTier("irreversible", "deletes every session row, nothing to revert"), repoDir: empty, stats: stats({ "src/jobs/deleteAllSessions.ts": ["MODIFIED", 10, 2] }) });
	t("…:irreversible names the strictest tier, asking for a human's word, never a flag alone", r.decision === "refuse" && r.door?.tier === "one-way-irreversible" && /human's recorded word/.test(r.how), JSON.stringify(r));
	r = await gate({ files: ["src/jobs/sendInvoiceEmails.ts"], body: "x\n<!-- atelier:one-way:not-a-real-tier — whatever -->", repoDir: empty, stats: stats({ "src/jobs/sendInvoiceEmails.ts": ["MODIFIED", 10, 2] }) });
	t("an unrecognized :tier suffix is invalid, names the bad suffix, and is treated as the strictest (irreversible) tier — never silently downgraded", r.decision === "refuse" && /names an unknown tier `not-a-real-tier`/.test(r.reason) && r.door?.tier === "one-way-irreversible", r.reason);
	r = await gate({ files: ["src/jobs/sendInvoiceEmails.ts"], body: oneWay("writes invoice emails"), repoDir: empty, stats: stats({ "src/jobs/sendInvoiceEmails.ts": ["MODIFIED", 10, 2] }) });
	t("a bare atelier:one-way marker with no :tier defaults to outward — the documented examples of this marker (jobs, backfills, third-party calls) are outward effects, not migrations", r.door?.tier === "one-way-outward", JSON.stringify(r.door));

	// Mechanical signals, by tier (rules/flag-policy.md § The one-way tiers): auth/billing/permissions is always
	// irreversible; the outward-glob paths, with no author marker, ship flag-off for free, same as a two-way door.
	r = await gate({ files: ["src/permissions/grantAdmin.ts"], body: "no contract", repoDir: empty, stats: stats({ "src/permissions/grantAdmin.ts": ["MODIFIED", 10, 2] }) });
	t("a permissions path is always irreversible, whatever class or flag the author gives it", r.decision === "refuse" && r.door?.tier === "one-way-irreversible" && /auth, billing, or permissions path/.test(r.reason), r.reason);
	// Flag-contained carve-out (rules/flag-policy.md § The one-way tiers): a changed auth/billing/permissions
	// *code path* fully behind a declared flag is flag-contained, the same concession classifyMigration makes
	// for an additive migration — but only a declared flag ever moves it off irreversible, never a guess.
	r = await gate({ files: ["src/permissions/grantAdmin.ts"], body: FLAG_BODY, repoDir: empty, stats: stats({ "src/permissions/grantAdmin.ts": ["MODIFIED", 10, 2] }) });
	t("an auth/billing code path behind a declared flag is flag-contained, not irreversible", r.decision === "pass" && r.flag === "newHeader" && r.door?.tier === "one-way-flag-contained" && /behind a declared flag — flag-contained/.test(r.flag_triggers?.[0]), JSON.stringify(r));
	r = await gate({ files: ["src/permissions/grantAdmin.ts"], body: "no contract", repoDir: empty, stats: stats({ "src/permissions/grantAdmin.ts": ["MODIFIED", 10, 2] }) });
	t("…but the same code path with no declared flag stays irreversible — the glob match never relaxes on its own", r.decision === "refuse" && r.door?.tier === "one-way-irreversible" && /irreversible with no declared flag/.test(r.reason), r.reason);
	r = await gate({ files: ["src/permissions/grants.sql"], body: FLAG_BODY, repoDir: empty, stats: stats({ "src/permissions/grants.sql": ["MODIFIED", 10, 2] }) });
	t("…and a migration/data file under the same auth/billing path stays irreversible even behind a declared flag — a flag cannot contain data that takes effect on deploy", r.decision === "refuse" && r.door?.tier === "one-way-irreversible" && /billing\/auth data, config, or a migration file/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["src/entitlements/roles.yml"], body: FLAG_BODY, repoDir: empty, stats: stats({ "src/entitlements/roles.yml": ["MODIFIED", 10, 2] }) });
	t("…a non-migration data/config extension under an auth/billing path is the same: role/entitlement data stays irreversible behind a flag too", r.decision === "refuse" && r.door?.tier === "one-way-irreversible" && /billing\/auth data, config, or a migration file/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: ["src/emails/sendWelcome.ts"], body: "no contract", repoDir: empty, stats: stats({ "src/emails/sendWelcome.ts": ["MODIFIED", 10, 2] }) });
	t("a mechanical outward-glob path (an email sender), with no marker and no flag, ships flag-off for free — nothing here is harder to revert than an ordinary merge", r.decision === "pass" && r.door?.tier === "one-way-outward" && /ships flag-off/.test(r.reason), JSON.stringify(r));
	r = await gate({ files: [HDR, "src/emails/sendWelcome.ts"], body: "no contract", repoDir: empty, stats: stats({ [HDR]: ["MODIFIED", 3, 2], "src/emails/sendWelcome.ts": ["MODIFIED", 10, 2] }) });
	t("the same mechanical outward trigger ships flag-off for free on a UI diff too, with no marker required at all", r.decision === "pass" && r.door?.tier === "one-way-outward", JSON.stringify(r));
	r = await gate({ files: ["src/emails/sendWelcome.ts"], body: oneWayTier("outward", "reusing the mechanical glob's own tier"), repoDir: empty, stats: stats({ "src/emails/sendWelcome.ts": ["MODIFIED", 10, 2] }) });
	t("…but an author-declared marker on the very same outward-glob path still blocks the free pass — writing the marker means the author believes this needs a closer look", r.decision === "refuse", r.reason);

	// Explain the door decision (rules/flag-policy.md § Explain the door decision): the gate names the tier and
	// the deciding rule in its own words, read off the contract half before CI or proof can obscure it.
	r = await gate({ files: [HDR], body: mark("copy: fix a typo in the header"), repoDir: empty, stats: small });
	t("door: a no-flag two-way pass is tier two-way, naming its own reason", r.door?.tier === "two-way" && r.door?.why === r.reason, JSON.stringify(r.door));
	r = await gate({ files: [HDR], body: FLAG_BODY, repoDir: empty });
	t("door: a flag-contract pass with no other trigger is tier flag-contained — the flag is the rollout that tier needs", r.door?.tier === "one-way-flag-contained", JSON.stringify(r.door));
	r = await gate({ files: ["docs/guide.md"], body: "", repoDir: empty });
	t("door: a diff with nothing to roll out (docs only, no trigger) is tier n/a — neither door applies", r.door?.tier === "n/a", JSON.stringify(r.door));
	r = await gate({ files: ["db/migrations/0009_add_column.sql"], body: "no contract", repoDir: empty, stats: stats({ "db/migrations/0009_add_column.sql": ["ADDED", 8, 0] }) });
	t("door: a refused one-way door (a migration whose content cannot be read, so it is treated as irreversible) is still tier irreversible even though the merge does not pass yet — the door is a property of the diff, not of CI", r.door?.tier === "one-way-irreversible" && r.decision === "refuse", JSON.stringify(r.door));

	// door regressions (review pass): `door` is read verbatim off `doorTier`, never re-derived in gate() from
	// loose booleans — these cases are exactly where a re-derivation disagreed with the real decision.
	const hostedNoTrigger = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	mkdirSync(join(hostedNoTrigger, ".agents", "aw"), { recursive: true });
	writeFileSync(join(hostedNoTrigger, ".agents", "aw", "release.yml"), "environments:\n  production:\n    url: x\n    deploy:\n      detect: tag\n");
	r = await gate({ files: ["scripts/worker.mjs"], body: BEFORE_AFTER, repoDir: hostedNoTrigger, stats: stats({ "scripts/worker.mjs": ["MODIFIED", 5, 2] }) });
	t("door regression A: an ordinary hosted non-UI pass with zero triggers is tier n/a, never one-way — a before/after contract here answers \"does Deliver have something to watch\", not a reversibility question", r.decision === "pass" && !r.user_visible && Array.isArray(r.flag_triggers) && r.flag_triggers.length === 0 && r.door?.tier === "n/a", JSON.stringify(r));
	rmSync(hostedNoTrigger, { recursive: true, force: true });
	const uiPlusMigrationStats = stats({ [HDR]: ["MODIFIED", 3, 2], "db/migrations/0007_drop_legacy_column.sql": ["ADDED", 12, 0] });
	r = await gate({ files: [HDR, "db/migrations/0007_drop_legacy_column.sql"], body: hvProof(mark("internal: unrelated no-flag class, ignored since the migration trigger wins")), repoDir: empty, stats: uiPlusMigrationStats, ci: hvCi(hvHead), comments: [hvStateOf(hvHead, "Mads", "reviewed the migration directly")] });
	t("door regression B: a migration alongside a UI change (a real one-way trigger, content unreadable so irreversible), cleared by human-verified, with an unrelated no-flag marker also present, is tier irreversible, not two-way — the marker never gets to claim the door", r.decision === "pass" && r.flag_triggers?.length === 1 && r.door?.tier === "one-way-irreversible", JSON.stringify(r));
	r = await gate({ files: [HDR], body: "no contract", repoDir: empty, stats: bigStats });
	t("door regression C: a size-only refusal (no migration, no route, nothing but the line count) is tier two-way, matching flag-policy.md's own framing that size is a blast-radius check, not a reversibility one", r.decision === "refuse" && /changed UI lines/.test(r.reason) && r.door?.tier === "two-way", JSON.stringify(r));
	r = await gate({ files: [HDR, "db/migrations/0007_drop_legacy_column.sql"], body: mark("copy"), repoDir: empty, stats: uiPlusMigrationStats });
	t("door regression D: a malformed no-flag marker (no reason given) refuses on the marker itself, but a real migration trigger sitting right alongside it still reports its own (irreversible) tier, never n/a — the marker's own problem does not hide what the diff actually is", r.decision === "refuse" && /gives no reason/.test(r.reason) && r.door?.tier === "one-way-irreversible", JSON.stringify(r));

	// splitTriggers() classifies by where flagTriggers() pushed a hit from (the non-enumerable sizeCount tag),
	// never by pattern-matching the rendered trigger text — this reproduces the exact collision a text-based
	// split would have: an atelier:one-way reason that happens to use the phrase a size trigger's own message
	// uses, on a diff that is ALSO oversized, so a correct split is the only thing stopping it from passing
	// bypassed like an ordinary large two-way door.
	r = await gate({ files: [HDR], body: `${BEFORE_AFTER}\n${oneWay("this changed UI lines, over the limit of what a human reviewed manually, cannot be recalled")}`, repoDir: empty, stats: bigStats });
	t("splitTriggers: an atelier:one-way reason using the words a size trigger's own message uses is still classified hard, never bypassed as if it were the size trigger", r.decision === "refuse" && /atelier:one-way/.test(r.reason) && !/large, but cleared by evidence/.test(r.reason), JSON.stringify(r));

	const oneWayPolicyDir = mkdtempSync(join(tmpdir(), "atelier-gate-"));
	mkdirSync(join(oneWayPolicyDir, ".agents", "aw"), { recursive: true });
	writeFileSync(join(oneWayPolicyDir, ".agents", "aw", "merge.yml"), "version: 1\nflag_policy:\n  always_flag:\n    - src/billing/**\n");
	const billingStats = stats({ "src/billing/charge.ts": ["MODIFIED", 5, 2] });
	r = await gate({ files: ["src/billing/charge.ts"], body: "no contract", repoDir: oneWayPolicyDir, stats: billingStats });
	t("always_flag now reaches a backend-only diff too, not only a UI one: billing is a one-way door whether or not it paints a pixel", r.decision === "refuse" && !r.user_visible && /billing\/charge\.ts is on the repo's always-flag list/.test(r.reason), r.reason);
	writeFileSync(join(oneWayPolicyDir, ".agents", "aw", "merge.yml"), "version: 1\nflag_policy:\n  one_way_globs:\n    - src/billing/**\n");
	r = await gate({ files: ["src/billing/charge.ts"], body: mark("internal: tidy the charge path"), repoDir: oneWayPolicyDir, stats: billingStats });
	t("a repo can widen one_way_globs in merge.yml to name its own one-way-door paths", r.decision === "refuse" && /billing\/charge\.ts is a one-way-door path/.test(r.reason), r.reason);
	rmSync(oneWayPolicyDir, { recursive: true, force: true });
	for (const d of [noProv, withProv, hostedDir]) rmSync(d, { recursive: true, force: true });
	rmSync(empty, { recursive: true, force: true });
	rmSync(withSurface, { recursive: true, force: true });
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(await selfTest());
	try {
		let files;
		let body;
		let ci = null;
		let threads = null;
		let comments = [];
		let stats = null;
		const contractOnly = !!a["contract-only"];
		const early = !!a.early && !contractOnly;
		if (a.pr) ({ files, body, comments, ci, threads, stats } = await fromGh(a.pr, { contractOnly, early }));
		else if (a.files && a["body-file"]) {
			files = String(a.files).split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
			body = readFileSync(a["body-file"], "utf8");
			if (typeof a["rollup-file"] === "string") ci = await ciFromRollup(JSON.parse(readFileSync(a["rollup-file"], "utf8")));
			else if (!contractOnly && !early) throw new Error("offline mode needs --rollup-file <json> (ci-ran.mjs's query), --early, or --contract-only");
			if (typeof a["threads-file"] === "string") threads = await threadsFromResponse(JSON.parse(readFileSync(a["threads-file"], "utf8")), { expectedHead: ci?.head ?? null });
			if (typeof a["comments-file"] === "string") comments = JSON.parse(readFileSync(a["comments-file"], "utf8"));
			if (typeof a["files-json"] === "string") stats = diffStats(JSON.parse(readFileSync(a["files-json"], "utf8")));
		} else throw new Error("pass --pr <n>, or --files <list> --body-file <path>");
		const repoDir = a["repo-dir"] || process.cwd();
		// No CI is read from the repo, so the repo must be the PR's: under --pr its origin must match; offline, only a named --repo-dir counts.
		const noCiRepoKnown = a.pr ? repoMatchesPr(repoDir, String(a.pr)) : typeof a["repo-dir"] === "string";
		const r = await gate({ files, body, surfaceJson: a["surface-json"], surfaceFile: a["surface-file"], repoDir, ci: early ? null : ci, threads: early ? null : threads, comments: contractOnly ? null : comments, early, noCiRepoKnown, requireState: !!a.pr, stats });
		console.log(JSON.stringify(r, null, 2));
		if (r.how) console.log(r.how);
		if (r.warning) console.log(`warning: ${r.warning}`);
		console.log(`MERGE_GATE: ${r.decision} — ${r.reason}`);
		await markGate({ result: r, contractOnly: contractOnly || early, early, pr: a.pr ? String(a.pr) : null });
		process.exit(r.decision === "pass" ? 0 : 1);
	} catch (e) {
		console.error(`merge-gate: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
