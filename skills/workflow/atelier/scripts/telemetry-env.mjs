#!/usr/bin/env node
// telemetry-env.mjs — first-run onboarding for atelier's own run telemetry (rules/telemetry.md § First run).
//
// The export settings atelier and pr-reviewer read (ATELIER_OTLP_*, PR_REVIEWER_OTLP_*, OTEL_EXPORTER_OTLP_*,
// ATELIER_TELEMETRY) can come from this checkout's gitignored .agents/aw/.env — pr-reviewer's `export-env.mjs`
// (`repoEnvFile`), one copy per worktree, already documented in rules/telemetry.md § Export. Without that file,
// and with no process env set either, a run exports nothing — silently, which makes reaching the dashboard
// harder than it needs to be. This script is the one-time nudge SKILL.md Step 0 runs: create the file from a
// template the first time atelier sees a repo, and never touch it again once the file exists.
//
//   node telemetry-env.mjs --check [--repo <dir>]
//        TELEMETRY_ENV: present <path> | missing <path> | no-repo
//   node telemetry-env.mjs --init [--repo <dir>]
//        Writes the template when missing (idempotent: a second call is a no-op); refuses to write a path
//        that is not gitignored (TELEMETRY_ENV: blocked …) rather than create a file that could be committed.
//   node telemetry-env.mjs --set --token <t> [--region <r>] [--dataset <d>] [--endpoint <url>] [--repo <dir>]
//        Fills ATELIER_OTLP_ENDPOINT and ATELIER_OTLP_HEADERS in an existing file (run --init first).
//        --endpoint overrides the region-derived default; region defaults to eu-west-1, dataset to "default".
//   node telemetry-env.mjs --self-test
//
// Never prints a token or the headers it builds, and never writes one anywhere but the target file.
// Exit: 0 ok, 1 refused or missing input, 2 usage.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { agentScript, isMain, makeTester, parseArgs } from "./lib.mjs";

// pr-reviewer's export-env.mjs owns the file's path and name; importing it (never copying it) means a rename
// there is a rename here too, so onboarding can never drift from what the exporters actually read.
async function exportEnvModule() {
	const file = agentScript("pr-reviewer", "export-env.mjs", "ATELIER_EXPORT_ENV_MJS");
	return import(pathToFileURL(file).href);
}

// `<git toplevel of repo>/.agents/aw/.env`, or null outside a git checkout — a scratch repo has no worktree
// to keep this in, so onboarding has nothing to do there.
export async function envPath(repo = process.cwd()) {
	const { repoEnvFile } = await exportEnvModule();
	return repoEnvFile(repo);
}

function gitToplevel(cwd) {
	try {
		return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return null;
	}
}

const gitIgnored = (cwd, relPath) => spawnSync("git", ["check-ignore", "-q", relPath], { cwd }).status === 0;

export const TEMPLATE = `# .agents/aw/.env — this worktree's export destination for atelier's own run telemetry.
# Gitignored (the committed .gitignore ignores the whole .agents/ directory); each worktree keeps its own
# copy, and this file is never read back into a PR, a commit, or a log line. See rules/telemetry.md § Export.
#
# This is NOT your application's telemetry (that lives in .agents/aw/telemetry.yml, read by telemetry-verify).
# This is the OTLP trace atelier emits about its own run: which stage it is on, how long CI took, what merged.
#
# Uncomment and fill these two lines to send it to Dash0 (telemetry-env.mjs --set does this for you):
# ATELIER_OTLP_ENDPOINT=https://ingress.eu-west-1.aws.dash0.com
# ATELIER_OTLP_HEADERS=Authorization=Bearer <dash0-auth-token>,Dash0-Dataset=default
#
# To turn an export already set up here off again, without deleting the lines above: ATELIER_TELEMETRY=off
# For another backend (PR_REVIEWER_OTLP_*, OTEL_EXPORTER_OTLP_*) or how to add Dash0 by hand later, see
# rules/telemetry.md § Export and § First run.
`;

const ENDPOINT_RE = /^#?\s*ATELIER_OTLP_ENDPOINT=.*$/m;
const HEADERS_RE = /^#?\s*ATELIER_OTLP_HEADERS=.*$/m;

async function doCheck(repo) {
	const path = await envPath(repo);
	const status = !path ? "no-repo" : existsSync(path) ? "present" : "missing";
	console.log(`TELEMETRY_ENV: ${status}${path ? ` ${path}` : ""}`);
}

async function doInit(repo) {
	const path = await envPath(repo);
	if (!path) {
		console.log("TELEMETRY_ENV: no-repo");
		return;
	}
	if (existsSync(path)) {
		console.log(`TELEMETRY_ENV: present ${path}`);
		return;
	}
	const top = gitToplevel(repo);
	const rel = relative(top, path);
	if (!gitIgnored(top, rel)) {
		console.log(`TELEMETRY_ENV: blocked ${path} — not gitignored; add .agents/aw/.env (or .agents/) to .gitignore first`);
		process.exitCode = 1;
		return;
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, TEMPLATE);
	console.log(`TELEMETRY_ENV: created ${path}`);
}

async function doSet(repo, { token, region, dataset, endpoint }) {
	const path = await envPath(repo);
	if (!path || !existsSync(path)) {
		console.log(`TELEMETRY_ENV: ${!path ? "no-repo" : `missing ${path}`} — run --init first`);
		process.exitCode = 1;
		return;
	}
	if (!token) {
		console.log("TELEMETRY_ENV: --set needs --token");
		process.exitCode = 1;
		return;
	}
	const url = endpoint || `https://ingress.${region || "eu-west-1"}.aws.dash0.com`;
	const headers = `Authorization=Bearer ${token},Dash0-Dataset=${dataset || "default"}`;
	let text = readFileSync(path, "utf8");
	text = ENDPOINT_RE.test(text) ? text.replace(ENDPOINT_RE, `ATELIER_OTLP_ENDPOINT=${url}`) : `${text.replace(/\n*$/, "\n")}ATELIER_OTLP_ENDPOINT=${url}\n`;
	text = HEADERS_RE.test(text) ? text.replace(HEADERS_RE, `ATELIER_OTLP_HEADERS=${headers}`) : `${text.replace(/\n*$/, "\n")}ATELIER_OTLP_HEADERS=${headers}\n`;
	writeFileSync(path, text);
	console.log(`TELEMETRY_ENV: updated ${path}`); // never the token, the headers, or the endpoint's region
}

function selfTest() {
	const { t, done } = makeTester("telemetry-env");
	const here = fileURLToPath(import.meta.url);
	const tmp = mkdtempSync(join(tmpdir(), "telemetry-env-"));
	const run = (args, cwd) => spawnSync(process.execPath, [here, ...args], { cwd, encoding: "utf8" });
	try {
		// A plain directory, no git repo at all.
		const plain = join(tmp, "plain");
		mkdirSync(plain, { recursive: true });
		t("check on a non-repo prints no-repo", run(["--check", "--repo", plain]).stdout.trim() === "TELEMETRY_ENV: no-repo");
		t("init on a non-repo is a no-op, not an error", run(["--init", "--repo", plain]).stdout.trim() === "TELEMETRY_ENV: no-repo");

		// A real repo whose .gitignore does not cover .agents/aw/.env: init must refuse rather than risk a commit.
		const unignored = join(tmp, "unignored");
		mkdirSync(unignored, { recursive: true });
		execFileSync("git", ["init", "-q", unignored]);
		writeFileSync(join(unignored, ".gitignore"), "node_modules\n");
		const blocked = run(["--init", "--repo", unignored]);
		t("init refuses an un-gitignored path", /^TELEMETRY_ENV: blocked /.test(blocked.stdout.trim()) && blocked.status === 1);
		t("a refused init writes no file", !existsSync(join(unignored, ".agents", "aw", ".env")));

		// A real repo whose .gitignore covers it (the repo's own convention: ignore the whole .agents/ dir).
		const repo = join(tmp, "repo");
		mkdirSync(repo, { recursive: true });
		execFileSync("git", ["init", "-q", repo]);
		writeFileSync(join(repo, ".gitignore"), ".agents\n");
		const path = join(repo, ".agents", "aw", ".env");

		t("check before init prints missing", run(["--check", "--repo", repo]).stdout.trim() === `TELEMETRY_ENV: missing ${path}`);
		t("set before init refuses, names the file", run(["--set", "--token", "x", "--repo", repo]).status === 1);

		const created = run(["--init", "--repo", repo]);
		t("init creates the file and reports it", created.stdout.trim() === `TELEMETRY_ENV: created ${path}` && existsSync(path));
		t("the template leaves both OTLP keys commented out", /^#\s*ATELIER_OTLP_ENDPOINT=/m.test(readFileSync(path, "utf8")) && /^#\s*ATELIER_OTLP_HEADERS=/m.test(readFileSync(path, "utf8")));
		t("the template never includes a real token", !/Bearer [^<\s]/.test(readFileSync(path, "utf8")));

		t("check after init prints present", run(["--check", "--repo", repo]).stdout.trim() === `TELEMETRY_ENV: present ${path}`);

		// A hand-edited file survives a second --init untouched (never re-prompt, never overwrite).
		writeFileSync(path, "# edited by hand\nATELIER_TELEMETRY=off\n");
		run(["--init", "--repo", repo]);
		t("a second init never overwrites an existing file", readFileSync(path, "utf8") === "# edited by hand\nATELIER_TELEMETRY=off\n");

		// --set with no --token is refused, with a token it fills both keys and nothing else changes.
		writeFileSync(path, TEMPLATE);
		t("set without --token is refused", run(["--set", "--repo", repo]).status === 1);
		const set = run(["--set", "--token", "tok3n-secret", "--dataset", "atelier-prod", "--repo", repo]);
		const after = readFileSync(path, "utf8");
		t("set reports success and never echoes the token", set.stdout.trim() === `TELEMETRY_ENV: updated ${path}` && !set.stdout.includes("tok3n-secret"));
		t("set fills the endpoint with the default region", after.includes("ATELIER_OTLP_ENDPOINT=https://ingress.eu-west-1.aws.dash0.com"));
		t("set fills the headers with the token and dataset, uncommented", /^ATELIER_OTLP_HEADERS=Authorization=Bearer tok3n-secret,Dash0-Dataset=atelier-prod$/m.test(after));
		t("set keeps the file's surrounding comments", after.includes("Gitignored (the committed .gitignore"));

		// --endpoint and --region override the defaults; a repeat --set replaces the old values, not duplicates them.
		const set2 = run(["--set", "--token", "t2", "--endpoint", "https://custom.example", "--repo", repo]);
		const after2 = readFileSync(path, "utf8");
		t("a custom --endpoint wins over the region default", after2.includes("ATELIER_OTLP_ENDPOINT=https://custom.example"));
		t("re-running set replaces the line instead of adding another", (after2.match(/^ATELIER_OTLP_ENDPOINT=/gm) || []).length === 1);
		t("set2 exits cleanly", set2.status === 0);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(selfTest());
	const repo = typeof a.repo === "string" ? a.repo : process.cwd();
	if (a.check) return doCheck(repo);
	if (a.init) return doInit(repo);
	if (a.set) {
		return doSet(repo, {
			token: typeof a.token === "string" ? a.token : null,
			region: typeof a.region === "string" ? a.region : null,
			dataset: typeof a.dataset === "string" ? a.dataset : null,
			endpoint: typeof a.endpoint === "string" ? a.endpoint : null,
		});
	}
	console.error("usage: telemetry-env.mjs --check|--init|--set --token <t> [--region r] [--dataset d] [--endpoint url] [--repo dir] | --self-test");
	process.exitCode = 2;
}

if (isMain(import.meta.url)) await main();
