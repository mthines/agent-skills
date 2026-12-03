#!/usr/bin/env node
// orb-preview.mjs — opt-in: preview a backend change live in the Amp orb, linked on the PR.
// rules/orb-preview.md documents the feature and the config shape.
//
//   node orb-preview.mjs --pr <url> --base <ref> [--head <ref>] [--config <path>]
//        reads .agents/aw/orb-preview.yml (or --config), decides whether to start/restart the
//        configured service, and with --pr upserts the PR body's atelier:orb-preview region.
//        Prints exactly one line: `ORB_PREVIEW: skip|started|restarted|failed — <reason>`.
//   node orb-preview.mjs --self-test
//
// Never blocks a stage: not configured, disabled, not in an Amp orb, or no backend file matched are
// `skip` (never a gap, never Degraded); a start/restart/upsert failure is `failed` (the caller turns
// that into one Degraded: line, and the run continues).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { isMain, makeTester, parseArgs, skillDir } from "./lib.mjs";

function deploymentVerifyModule(file) {
	return import(pathToFileURL(join(skillDir("deployment-verify", "testing", "DEPLOYMENT_VERIFY_DIR"), "scripts", file)).href);
}

async function loadConfig(path) {
	if (!existsSync(path)) return { present: false };
	const text = readFileSync(path, "utf8");
	try {
		const { parseYaml } = await deploymentVerifyModule("yaml-lite.mjs");
		return { present: true, config: parseYaml(text) || {} };
	} catch (err) {
		return { present: true, error: err.message };
	}
}

// Minimal glob → RegExp, the same subset is-ui-diff.mjs and verify-env.mjs use: `**` crosses
// directories, `*` and `?` stay inside one segment, no braces.
export function globToRe(glob) {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") {
			if (glob[i + 1] === "*") {
				re += "(?:.*/)?";
				i++;
				if (glob[i + 1] === "/") i++;
				else re += ".*";
			} else re += "[^/]*";
		} else if (c === "?") re += "[^/]";
		else if (".+^${}()|[]\\".includes(c)) re += "\\" + c;
		else re += c;
	}
	return new RegExp("^" + re + "$");
}
const covered = (file, globs) => globs.some((g) => globToRe(g).test(file));

// `backend_paths.include` is required and non-empty; `exclude` is optional. Returns `{ matched }`
// (possibly empty) or `{ error }` when the shape itself is wrong — that is an invalid-config `skip`,
// never a "no files matched" skip.
export function matchedBackendFiles(files, backendPaths) {
	const include = backendPaths?.include;
	if (!Array.isArray(include) || !include.length) return { error: "backend_paths.include must be a non-empty list" };
	const exclude = Array.isArray(backendPaths?.exclude) ? backendPaths.exclude : [];
	const matched = files
		.map((f) => f.trim().replace(/^\.\//, ""))
		.filter(Boolean)
		.filter((f) => covered(f, include) && !covered(f, exclude));
	return { matched };
}

// `{ skip }` for a config that is well-formed but turned off; `{ error }` for one that is malformed;
// `{ ok: true }` otherwise. Checked once, before touching git or the orb, so a bad file never starts
// a service.
export function validateConfig(config) {
	if (config.enabled === false) return { skip: "disabled in config" };
	const svc = config.service;
	if (!svc || typeof svc.name !== "string" || !svc.name) return { error: "service.name is required" };
	if (typeof svc.command !== "string" || !svc.command) return { error: "service.command is required" };
	const { error } = matchedBackendFiles([], config.backend_paths);
	if (error) return { error };
	return { ok: true };
}

function changedFiles(base, head) {
	return execFileSync("git", ["diff", "--name-only", `${base}...${head}`], { encoding: "utf8" })
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
}

function inOrb() {
	if (process.env.AMP_ORB !== "1") return false;
	try {
		execFileSync("amp", ["--version"], { stdio: ["ignore", "ignore", "ignore"] });
		return true;
	} catch {
		return false;
	}
}

function portalUrlFor(name) {
	const manifestPath = join(".amp", "portals", `${name}.json`);
	if (!existsSync(manifestPath)) return null;
	try {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		return manifest?.links?.[0]?.url ?? null;
	} catch {
		return null;
	}
}

function serviceIsKnown(name) {
	try {
		const unit = `amp-svc-${name}.service`;
		return execFileSync("amp", ["orb", "service", "list"], { encoding: "utf8" })
			.split("\n")
			.some((line) => line.trim().split(/\s+/)[0] === unit);
	} catch {
		return false;
	}
}

// Starts the service on its first trigger, restarts it on every later one, so the PR's preview link
// never changes across pushes — only what answers behind it does.
function startOrRestart(cfg) {
	const name = cfg.service.name;
	const first = !serviceIsKnown(name);
	const args = first
		? [
				"orb", "service", "start", name,
				"--command", cfg.service.command,
				"--cwd", cfg.service.cwd || ".",
				"--portal",
				"--title", cfg.service.title || name,
				...(cfg.service.description ? ["--description", cfg.service.description] : []),
			]
		: ["orb", "service", "restart", name];
	execFileSync("amp", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const url = portalUrlFor(name);
	if (!url) throw new Error(`service ${first ? "started" : "restarted"} but no portal URL in .amp/portals/${name}.json`);
	return { first, url };
}

export const REGION_START = "<!-- atelier:orb-preview:v1 -->";
export const REGION_END = "<!-- /atelier:orb-preview:v1 -->";

// Replaces the region in place when present, keeping every other character of the body untouched —
// the same splice contract aw-verify's verify-comment.mjs holds for its own regions — else appends it.
export function spliceRegion(body, regionBody) {
	const region = `${REGION_START}\n${regionBody}\n${REGION_END}`;
	const re = new RegExp(`${REGION_START}[\\s\\S]*?${REGION_END}`);
	if (re.test(body)) return body.replace(re, region);
	const sep = body.endsWith("\n") ? "" : "\n";
	return `${body}${sep}\n${region}\n`;
}

function upsertPrBody(prUrl, regionBody) {
	const body = execFileSync("gh", ["pr", "view", prUrl, "--json", "body", "-q", ".body"], { encoding: "utf8" });
	const next = spliceRegion(body, regionBody);
	if (next === body) return;
	execFileSync("gh", ["pr", "edit", prUrl, "--body-file", "-"], { input: next, encoding: "utf8" });
}

async function run(a) {
	const path = typeof a.config === "string" ? a.config : ".agents/aw/orb-preview.yml";
	const loaded = await loadConfig(path);
	if (!loaded.present) return "skip — not configured (no .agents/aw/orb-preview.yml)";
	if (loaded.error) return `skip — invalid config: ${loaded.error}`;

	const v = validateConfig(loaded.config);
	if (v.skip) return `skip — ${v.skip}`;
	if (v.error) return `skip — invalid config: ${v.error}`;

	if (!inOrb()) return "skip — not running in an Amp orb";

	if (typeof a.base !== "string") throw new Error("--base is required");
	const head = typeof a.head === "string" ? a.head : "HEAD";
	const files = changedFiles(a.base, head);
	const { matched, error } = matchedBackendFiles(files, loaded.config.backend_paths);
	if (error) return `skip — invalid config: ${error}`;
	if (!matched.length) return `skip — no backend changes (${files.length} files changed, 0 matched)`;

	const { first, url } = startOrRestart(loaded.config);

	if (typeof a.pr === "string") {
		const sha = execFileSync("git", ["rev-parse", "--short", head], { encoding: "utf8" }).trim();
		const title = loaded.config.service.title || loaded.config.service.name;
		const names = matched[0];
		const more = matched.length > 1 ? ` and ${matched.length - 1} more` : "";
		const regionBody = `**Preview (Amp orb):** [${title}](${url} "amp-portal") — started from \`${sha}\`; backend changes matched \`${names}\`${more}.`;
		upsertPrBody(a.pr, regionBody);
	}

	return `${first ? "started" : "restarted"} ${url}`;
}

function selfTest() {
	const { t, done } = makeTester("orb-preview");

	t("backend_paths requires include", matchedBackendFiles(["a.go"], {}).error != null);
	t(
		"matches an included path, ignores one outside it",
		matchedBackendFiles(["services/api/x.go", "web/a.tsx"], { include: ["services/**"] }).matched.join() === "services/api/x.go",
	);
	t(
		"exclude removes a match include covers",
		matchedBackendFiles(["services/api/x.test.go"], { include: ["services/**"], exclude: ["**/*.test.go"] }).matched.length === 0,
	);
	t("no match is an empty list, not an error", (() => {
		const r = matchedBackendFiles(["web/a.tsx"], { include: ["services/**"] });
		return r.matched.length === 0 && !r.error;
	})());
	t("** matches zero segments", globToRe("services/**/x.go").test("services/x.go"));
	t("* stays in one segment", !globToRe("services/*.go").test("services/a/b.go"));

	t("disabled config is a skip, not an error", validateConfig({ enabled: false }).skip === "disabled in config");
	t("missing service.name is an error", validateConfig({ enabled: true, backend_paths: { include: ["a/**"] } }).error != null);
	t(
		"missing service.command is an error",
		validateConfig({ enabled: true, service: { name: "x" }, backend_paths: { include: ["a/**"] } }).error != null,
	);
	t(
		"a well-formed config is ok",
		validateConfig({ enabled: true, service: { name: "x", command: "y" }, backend_paths: { include: ["a/**"] } }).ok === true,
	);
	t(
		"backend_paths shape is checked even when the config is otherwise valid",
		validateConfig({ enabled: true, service: { name: "x", command: "y" }, backend_paths: {} }).error != null,
	);

	const body1 = "Some description.\n\nMore text.\n";
	const region1 = '**Preview:** [link](https://x.onamp.dev "amp-portal")';
	const spliced1 = spliceRegion(body1, region1);
	t(
		"first splice appends the region and keeps the body",
		spliced1.includes(REGION_START) && spliced1.includes(region1) && spliced1.includes("Some description."),
	);
	const region2 = '**Preview:** [link](https://y.onamp.dev "amp-portal") restarted';
	const spliced2 = spliceRegion(spliced1, region2);
	t(
		"a second splice replaces the region in place",
		spliced2.includes(region2) && !spliced2.includes(region1) && spliced2.includes("Some description."),
	);
	t("splice never duplicates the markers", (spliced2.match(new RegExp(REGION_START, "g")) || []).length === 1);
	t("splice on a body with no trailing newline still separates the region", spliceRegion("No newline at end", "x").includes("\nx\n"));

	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(selfTest());
	try {
		console.log(`ORB_PREVIEW: ${await run(a)}`);
	} catch (err) {
		console.log(`ORB_PREVIEW: failed — ${err.message}`);
	}
}

if (isMain(import.meta.url)) main();
