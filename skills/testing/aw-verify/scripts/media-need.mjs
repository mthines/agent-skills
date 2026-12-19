#!/usr/bin/env node
// media-need.mjs — does this diff change something a person can look at, so the PR must carry screenshots?
//
//   node media-need.mjs --files a.tsx,b.ts [--surface-json '<json>']
//   node media-need.mjs --base origin/main [--head HEAD] [--surface-json '<json>']
//   node media-need.mjs --self-test
//
// Prints one line and exits 0 for both answers (exit 2 is a real error):
//   MEDIA: required — <n> rendered file(s): <paths>
//   MEDIA: not needed (no rendered change)
//
// A file is rendered when it sits in the repo's UI surface (is-ui-diff.mjs, the one classifier every skill uses),
// has a view, style, or story extension, and is not a test. The rule reads paths only, so the merge gate, which
// sees file lists and no patches, reaches the same answer as aw-verify's own gate (rules/media-evidence.md).

import { existsSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RENDERING = /\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|styl|html|htm|mdx)$/i;
const TEST_FILE = /\.(?:test|spec)\.[^/]+$|(?:^|\/)__tests__\//;

export const isRenderingFile = (path) => RENDERING.test(path) && !TEST_FILE.test(path);

const here = dirname(fileURLToPath(import.meta.url));
const uiVerify = [process.env.UI_VERIFY_DIR, join(here, "..", "..", "ui-verify"), join(homedir(), ".claude", "skills", "ui-verify")]
	.filter(Boolean).find((d) => existsSync(join(d, "SKILL.md")));
if (!uiVerify) throw new Error("media-need: cannot find the ui-verify skill (set UI_VERIFY_DIR)");
const { classify } = await import(pathToFileURL(join(uiVerify, "scripts", "is-ui-diff.mjs")).href);

// { required, files, reason }: `files` are the changed paths that ask for media.
export function mediaNeed({ files, surface = null }) {
	const clean = (files ?? []).map((f) => f.trim()).filter(Boolean);
	const rendered = clean.length ? classify(clean, surface).matched.map((m) => m.path).filter(isRenderingFile) : [];
	return rendered.length ? { required: true, files: rendered, reason: null } : { required: false, files: [], reason: "no rendered change" };
}

export const mediaLine = (need) => need.required
	? `MEDIA: required — ${need.files.length} rendered file${need.files.length === 1 ? "" : "s"}: ${need.files.join(", ")}`
	: `MEDIA: not needed (${need.reason})`;

function main(argv) {
	const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
	try {
		const files = opt("--files")?.split(/[,\n]/) ?? execFileSync("git", ["diff", "--name-only", `${opt("--base") ?? "origin/main"}...${opt("--head") ?? "HEAD"}`], { encoding: "utf8" }).split("\n");
		const surface = opt("--surface-json") ? JSON.parse(opt("--surface-json")) : null;
		console.log(mediaLine(mediaNeed({ files, surface })));
	} catch (e) {
		console.error(`media-need: ${e.message}`);
		process.exit(2);
	}
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) {
		const ui = { include: ["components/ui/**"], mode: "replace" };
		const ok = mediaNeed({ files: ["components/ui/a.css", "components/ui/use-a.ts", "components/ui/a.test.tsx"], surface: ui }).files.join() === "components/ui/a.css"
			&& !mediaNeed({ files: ["lib/a.tsx"], surface: ui }).required && !mediaNeed({ files: [] }).required;
		console.log(ok ? "media-need self-test: all passed" : "media-need self-test: FAILED");
		process.exit(ok ? 0 : 1);
	}
	main(process.argv.slice(2));
}
