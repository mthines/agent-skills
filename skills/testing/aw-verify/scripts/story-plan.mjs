#!/usr/bin/env node
// story-plan.mjs — which Storybook stories to screenshot for a diff, with their links and captions.
//
//   node story-plan.mjs --base origin/main [--head HEAD] --storybook <url> [--intent <intent.md>] [--out plan.json]
//   node story-plan.mjs --self-test
//
// One still per story the diff adds or changes, `Default` first, at most CAP. A change to the file's meta (the
// lines before its first story) changes every story in it. Prints `STORIES: <n> planned …` and the plan as JSON
// (stdout, or --out). The browser worker captures each `iframe` URL; the report links each `link`.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CAP = 8;

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
// Storybook's own story name from an export: `NeedsAttention` → `Needs Attention`, `State0` → `State 0`.
const startCase = (s) => s.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z])([A-Z])|([A-Za-z])(\d)|(\d)([A-Za-z])|_+/g, (m, a, b, c, d, e, f) => (a ? `${a} ${b}` : c ? `${c} ${d}` : e ? `${e} ${f}` : " ")).trim();

// The stories of one file, with the first and last line of each: { name, export, start, end }.
export function storiesOf(source) {
	const lines = source.split("\n");
	const found = [];
	lines.forEach((l, i) => { const m = l.match(/^export const (\w+)\b/); if (m && m[1] !== "meta") found.push({ export: m[1], start: i + 1 }); });
	return found.map((s, i) => ({ ...s, name: startCase(s.export), end: (found[i + 1]?.start ?? lines.length + 1) - 1 }));
}

export function planStories({ files, storybook, criteria = [], head }) {
	if (!storybook) throw new Error("planStories needs the Storybook URL");
	const base = storybook.replace(/\/+$/, "");
	const stills = [];
	for (const f of files) {
		const stories = storiesOf(f.source);
		// The title belongs to the meta, which sits before the first story; a `title` inside a story's args is not it.
		const meta = f.source.split("\n").slice(0, (stories[0]?.start ?? Infinity) - 1).join("\n");
		const title = meta.match(/\btitle:\s*["'`]([^"'`]+)["'`]/)?.[1] ?? f.path.split("/").pop().replace(/\.stories\..*$/, "");
		const first = stories[0]?.start ?? Infinity;
		const lines = f.changedLines ?? [];
		const changed = stories.filter((s) => f.added || lines.some((n) => n < first || (n >= s.start && n <= s.end)));
		const ordered = [...changed.filter((s) => s.export === "Default"), ...changed.filter((s) => s.export !== "Default")];
		const ac = (criteria.find((c) => c.kind === "ui" && c.target === title) ?? criteria.find((c) => c.kind === "ui") ?? criteria[0])?.id ?? null;
		for (const s of ordered) {
			const id = `${slug(title)}--${slug(s.name)}`;
			stills.push({ id, title, name: s.name, export: s.export, path: f.path, ac, iframe: `${base}/iframe.html?id=${id}&viewMode=story`, link: `${base}/?path=/story/${id}`,
				caption: `${s.name}${ac ? ` · ${ac} · ${head.slice(0, 7)}` : ""}` });
		}
	}
	return { stills: stills.slice(0, CAP), capped: Math.max(0, stills.length - CAP), recording: criteria.some((c) => c.proof === "ui") };
}

const git = (...a) => execFileSync("git", a, { encoding: "utf8" });

async function main(argv) {
	const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
	try {
		const range = `${opt("--base") ?? "origin/main"}...${opt("--head") ?? "HEAD"}`;
		const head = git("rev-parse", opt("--head") ?? "HEAD").trim();
		const changed = git("diff", "--name-status", "--no-renames", range).split("\n").filter(Boolean).map((l) => l.split("\t")).filter(([status, p]) => status !== "D" && /\.stories\.[^/]+$/.test(p));
		const files = changed.map(([status, path]) => ({
			path, source: readFileSync(path, "utf8"), added: status === "A",
			changedLines: status === "A" ? [] : git("diff", "-U0", "--no-renames", range, "--", path).split("\n").filter((l) => l.startsWith("@@")).flatMap((l) => {
				const m = l.match(/\+(\d+)(?:,(\d+))?/); const start = Number(m[1]); const n = m[2] === undefined ? 1 : Number(m[2]);
				return Array.from({ length: Math.max(n, 1) }, (_, i) => start + i);
			}),
		}));
		let criteria = [];
		if (opt("--intent")) {
			const { parseIntent } = await import(new URL("../../../workflow/intent/scripts/intent.mjs", import.meta.url));
			criteria = parseIntent(readFileSync(opt("--intent"), "utf8")).criteria;
		}
		const plan = planStories({ files, storybook: opt("--storybook"), criteria, head });
		const json = JSON.stringify(plan, null, 2);
		if (opt("--out")) writeFileSync(opt("--out"), json + "\n"); else console.log(json);
		console.log(`STORIES: ${plan.stills.length} planned (cap ${CAP}${plan.capped ? `, +${plan.capped} not captured` : ""})${plan.recording ? " · recording: yes" : ""}`);
	} catch (e) {
		console.error(`story-plan: ${e.message}`);
		process.exit(2);
	}
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) {
		const src = 'export default { title: "A/B" };\nexport const Default = {};\nexport const Wide = {};\n';
		const p = planStories({ files: [{ path: "x.stories.tsx", source: src, changedLines: [3] }], storybook: "https://sb.test/", head: "abcdef1234" });
		const ok = p.stills.map((s) => s.id).join() === "a-b--wide" && p.stills[0].link === "https://sb.test/?path=/story/a-b--wide";
		console.log(ok ? "story-plan self-test: all passed" : "story-plan self-test: FAILED");
		process.exit(ok ? 0 : 1);
	}
	main(process.argv.slice(2));
}
