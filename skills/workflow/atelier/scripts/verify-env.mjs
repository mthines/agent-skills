#!/usr/bin/env node
// Atelier's scope selection; aw-verify still owns environments, tiers, and report generation.
// Same inputs and VERIFY_ENV / VERIFY_RUN output as aw-verify/scripts/verify-env.mjs.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { isMain, parseArgs, skillDir } from "./lib.mjs";

const verify = await import(pathToFileURL(join(skillDir("aw-verify", "testing", "AW_VERIFY_DIR"), "scripts/verify-env.mjs")).href);

// Only known prose/guidance locations, not every .md file. Runtime prompts, fixtures,
// templates, MDX, images, scripts, and unknown locations keep the repository route.
const prose = [
	/^(?:README|CONTRIBUTING|CHANGELOG|AGENTS|CLAUDE)\.md$/,
	/^docs\/.*\.md$/,
	/^\.agents\/review\/lenses\/[^/]+\.md$/,
	/^\.(?:agents|claude)\/rules\/.*\.md$/,
	/^(?:skills|\.(?:agents|claude)\/skills)\/[^/]+\/(?:[^/]+\/)?(?:SKILL\.md|(?:rules|references?)\/.*\.md)$/,
	/^skills\/workflow\/autonomous-workflow\/(?:aw|aw-tester-chrome)\/(?:SKILL\.md|(?:rules|references?)\/.*\.md)$/,
];
const ownership = /^(?:CODEOWNERS(?:\.bak)?|\.github\/CODEOWNERS|docs\/CODEOWNERS)$/;

export function chooseEnv(files, config, { uiDiff = false } = {}) {
	const changed = files.map((f) => f.trim().replace(/^\.\//, "")).filter(Boolean);
	const route = verify.chooseEnv(changed, config);
	// An explicit rule may describe a docs site that needs a preview. Only replace the fallback.
	if (uiDiff || route.source.startsWith("rule ") || !changed.length) return route;
	const isProse = (f) => !f.split("/").some((p) => ["..", "templates", "fixtures"].includes(p)) && prose.some((re) => re.test(f));
	if (changed.some(isProse) && changed.every((f) => isProse(f) || ownership.test(f))) {
		return { env: "checks", when: "before-pr", source: "Atelier: documentation/guidance-only diff", files: changed.length };
	}
	return route;
}

async function selfTest() {
	const assert = (await import("node:assert/strict")).default;
	const fallback = { default: { env: "local", when: "before-pr" } };
	for (const files of [
		["README.md"], ["docs/guide.md"], [".agents/review/lenses/reuse.md", "CODEOWNERS.bak"],
		["skills/workflow/atelier/SKILL.md", "skills/workflow/atelier/rules/proof.md"],
		["skills/workflow/autonomous-workflow/aw/SKILL.md"],
		["skills/workflow/autonomous-workflow/aw/rules/full-tier.md"],
		["skills/workflow/autonomous-workflow/aw-tester-chrome/SKILL.md"],
		["skills/workflow/autonomous-workflow/aw-tester-chrome/references/api.md"],
		[".claude/rules/forms.md"], [".agents/skills/example/references/api.md"],
	]) assert.equal(chooseEnv(files, fallback).env, "checks", files.join(","));
	for (const files of [
		[], ["CODEOWNERS.bak"], ["runtime/prompt.md"], ["docs/page.mdx"], ["docs/image.svg"],
		["docs/fixtures/template.md"], ["docs/../src/prompt.md"], ["skills/workflow/atelier/scripts/tool.mjs"],
		["skills/workflow/atelier/templates/prompt.md"], ["README.md", "src/server.go"],
		["skills/workflow/autonomous-workflow/aw/scripts/prompt.md"],
		["skills/workflow/autonomous-workflow/aw/rules/fixtures/prompt.md"],
		["skills/workflow/autonomous-workflow/aw/rules/full-tier.mdx"],
		["skills/workflow/autonomous-workflow/aw/config.yml"],
		["skills/workflow/autonomous-workflow/aw-tester-chrome/rules/templates/prompt.md"],
		["skills/workflow/autonomous-workflow/unknown/SKILL.md"],
		["skills/workflow/autonomous-workflow/aw/unknown/SKILL.md"],
		[".agents/review/lenses/reuse.md", "components/ui/Button.tsx"], ["README.md", ".agents/aw/ui.yml"],
	]) assert.equal(chooseEnv(files, fallback).env, "local", files.join(","));
	assert.equal(chooseEnv(["docs/guide.md"], fallback, { uiDiff: true }).env, "local");
	assert.equal(chooseEnv(["README.md"], null).env, "checks");
	assert.equal(chooseEnv(["src/server.go"], null).env, "none");
	assert.equal(chooseEnv(["docs/guide.md"], { ...fallback, rules: [{ paths: ["docs/**"], env: "preview" }] }).env, "preview");
	assert.throws(() => chooseEnv(["README.md"], { default: "typo" }));

	const dir = mkdtempSync(join(tmpdir(), "atelier-verify-env-"));
	try {
		const cli = (args) => execFileSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { cwd: dir, encoding: "utf8" });
		const common = ["--tier", "full", "--ui-diff", "no", "--verify-json", JSON.stringify(fallback)];
		mkdirSync(join(dir, ".agents/aw"), { recursive: true });
		writeFileSync(join(dir, ".agents/aw/environments.yml"), "version: 1\n");
		assert.match(cli(["--files", ".agents/review/lenses/reuse.md,CODEOWNERS.bak", ...common]), /VERIFY_RUN: checks before-pr/);
		assert.match(cli(["--files", "README.md,src/server.go", ...common]), /VERIFY_RUN: local before-pr/);
		assert.match(cli(["--files", "README.md", "--verify-json", JSON.stringify(fallback)]), /VERIFY_ENV: checks before-pr/);
		// Execute the router flag shapes published by Build, Ready, and review.
		const callers = [
			["Build", "../../autonomous-workflow/aw/rules/full-tier.md"],
			["Ready", "../rules/stage-1-ready.md"],
			["review", "../rules/review.md"],
		];
		const classifier = join(skillDir("ui-verify", "testing", "UI_VERIFY_DIR"), "scripts/is-ui-diff.mjs");
		for (const surface of [null, { extensions: [".md"] }]) {
			const classification = execFileSync(process.execPath, [classifier, "--files", "docs/guide.md",
				...(surface ? ["--surface-json", JSON.stringify(surface)] : [])], { cwd: dir, encoding: "utf8" });
			const uiDiff = classification.match(/^UI_DIFF: (yes|no)$/m)?.[1];
			assert.equal(uiDiff, surface ? "yes" : "no");
			const routes = callers.map(([name, path]) => {
				const command = readFileSync(new URL(path, import.meta.url), "utf8").split("\n")
					.find((line) => line.includes("/scripts/verify-env.mjs") && line.includes("--base"));
				assert.ok(command, `${name} has a router command`);
				const tier = command.match(/--tier (micro|lite|full)\b/)?.[1];
				const output = cli(["--files", "docs/guide.md", "--verify-json", JSON.stringify(fallback),
					...(tier ? ["--tier", tier] : []),
					...(command.includes("--ui-diff <yes|no>") ? ["--ui-diff", uiDiff] : [])]);
				const route = output.match(/^VERIFY_ENV: (.+)$/m)?.[1];
				assert.equal(route, surface ? "local before-pr" : "checks before-pr", `${name}, surface=${JSON.stringify(surface)}`);
				return route;
			});
			assert.equal(new Set(routes).size, 1, "Build, Ready, and review agree");
		}
		const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
		git("init", "-q");
		git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
		writeFileSync(join(dir, "runtime.mjs"), "export const value = 1;\n");
		git("add", "runtime.mjs"); git("-c", "commit.gpgsign=false", "commit", "-qm", "base");
		renameSync(join(dir, "runtime.mjs"), join(dir, "README.md"));
		git("add", "-A"); git("-c", "commit.gpgsign=false", "commit", "-qm", "rename runtime to prose");
		assert.match(cli(["--base", "HEAD~1", ...common]), /VERIFY_RUN: local before-pr/, "a rename must retain the deleted runtime path");
	} finally { rmSync(dir, { recursive: true, force: true }); }
	console.log("atelier verify-env self-test: passed (scope boundaries, CLI routing, and renames)");
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a.help) {
		console.log("Usage: verify-env.mjs --base <ref> [--head <ref>] | --files <list> | stdin; [--tier micro|lite|full --ui-diff yes|no] [--ui-yml <path> | --verify-json <json>] [--environments-yml <path>] | --self-test");
		return;
	}
	if (a["self-test"]) return selfTest();
	if (a["ui-diff"] !== undefined && !["yes", "no"].includes(a["ui-diff"])) throw new Error("--ui-diff must be yes or no");
	const route = chooseEnv(verify.resolveFiles(a), verify.resolveVerify(a), { uiDiff: a["ui-diff"] === "yes" });
	const run = a.tier === undefined ? null : verify.chooseRun(route, {
		tier: a.tier, uiDiff: a["ui-diff"] === undefined ? undefined : a["ui-diff"] === "yes",
		hasEnvironments: existsSync(a["environments-yml"] ?? ".agents/aw/environments.yml"),
	});
	console.log(JSON.stringify({ ...route, ...(run ? { run: run.run, run_when: run.when, run_why: route.source.startsWith("Atelier:") ? route.source : run.why } : {}) }, null, 2));
	console.log(verify.line(route));
	if (run) console.log(verify.runLine(run));
}

if (isMain(import.meta.url)) main().catch((e) => { console.error(`atelier verify-env: ${e.message}`); process.exitCode = 2; });
