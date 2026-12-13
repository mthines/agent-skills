#!/usr/bin/env node
// Deterministic doc-drift check: dead path references, undefined package scripts, dead @imports, dead relative links.
//   node drift.mjs [--root <dir>] [<doc file>...]   no files = every CLAUDE.md, AGENTS.md, README.md, .claude/rules/*.md, docs/**/*.md
//   node drift.mjs --self-test
// Exit 0 = nothing stale, 1 = at least one STALE line, 2 = usage error.
import { existsSync, readFileSync, readdirSync, statSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".agent"]);

function walk(dir, out = []) {
	for (const name of readdirSync(dir)) {
		if (SKIP_DIRS.has(name)) continue;
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) walk(p, out);
		else out.push(p);
	}
	return out;
}

export function defaultDocs(root) {
	return walk(root)
		.map((p) => relative(root, p))
		.filter((r) => /(^|\/)(CLAUDE|AGENTS|README)\.md$/.test(r) || /^\.claude\/rules\/.+\.md$/.test(r) || /^docs\/.+\.md$/.test(r))
		.sort();
}

function stripFences(text) {
	return text.replace(/^```[\s\S]*?^```/gm, "");
}

export function checkDoc(root, rel) {
	const text = stripFences(readFileSync(join(root, rel), "utf8"));
	const problems = [];
	const seen = new Set();
	const add = (kind, what) => { const k = `${kind}:${what}`; if (!seen.has(k)) { seen.add(k); problems.push(`STALE ${kind}: ${what} (${rel})`); } };

	// 1. Backticked file paths that name a file with an extension and contain a slash or start at the root.
	for (const m of text.matchAll(/`((?:\.{0,2}\/)?[A-Za-z0-9_.][A-Za-z0-9_./-]*\.[A-Za-z0-9]+)(?::\d+){0,2}`/g)) {
		const ref = m[1];
		if (/^https?:/.test(ref) || !ref.includes("/")) continue;
		const docDir = dirname(join(root, rel));
		const found = ref.startsWith("./") || ref.startsWith("../")
			? existsSync(resolve(docDir, ref))
			: existsSync(resolve(root, ref)) || existsSync(resolve(docDir, ref));
		if (!found) add("path", ref);
	}

	// 2. Documented package scripts.
	const pkgPath = join(root, "package.json");
	if (existsSync(pkgPath)) {
		let scripts = {};
		try { scripts = JSON.parse(readFileSync(pkgPath, "utf8")).scripts || {}; } catch { /* a broken package.json is not a doc defect */ }
		for (const m of text.matchAll(/`(?:npm|pnpm|yarn|bun)(?: run)? ([a-zA-Z][a-zA-Z0-9:_-]*)(?: [^`]*)?`/g)) {
			const s = m[1];
			const builtin = ["install", "i", "add", "remove", "update", "test", "start", "exec", "dlx", "init", "publish", "pack", "link", "ci"];
			if (!builtin.includes(s) && !(s in scripts)) add("script", s);
		}
	}

	// 3. @imports.
	for (const m of text.matchAll(/(?:^|\s)@([A-Za-z0-9_.][A-Za-z0-9_./-]*\.[A-Za-z0-9]+)/gm)) {
		if (!existsSync(resolve(root, m[1])) && !existsSync(resolve(dirname(join(root, rel)), m[1]))) add("@import", `@${m[1]}`);
	}

	// 4. Relative markdown links.
	for (const m of text.matchAll(/\]\((?!https?:|mailto:|#)([^)\s#]+)(?:#[^)\s]*)?\)/g)) {
		if (!existsSync(resolve(dirname(join(root, rel)), decodeURI(m[1])))) add("link", m[1]);
	}
	return problems;
}

export function run(root, files) {
	const docs = files.length ? files : defaultDocs(root);
	return docs.flatMap((f) => (existsSync(join(root, f)) ? checkDoc(root, f) : [`STALE doc: ${f} does not exist`]));
}

function selfTest() {
	const dir = mkdtempSync(join(tmpdir(), "drift-"));
	try {
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/a.ts"), "");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "x" } }));
		writeFileSync(join(dir, "CLAUDE.md"), "See `src/a.ts` and `src/gone.ts:12`.\nRun `pnpm build` then `pnpm nope`.\n@src/a.ts and @src/lost.md\n[ok](src/a.ts) [bad](src/zzz.md)\n```\n`src/fenced-ignored.ts`\n```\n");
		const out = run(dir, []);
		const want = ["path: src/gone.ts", "script: nope", "@import: @src/lost.md", "link: src/zzz.md"];
		const ok = want.every((w) => out.some((o) => o.includes(w))) && out.length === want.length;
		console.log(`${ok ? "PASS" : "FAIL"}: flags exactly the dead path, script, @import, and link, and ignores fenced code`);
		if (!ok) console.log(out.join("\n"));
		process.exit(ok ? 0 : 1);
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

const args = process.argv.slice(2);
if (args.includes("--self-test")) selfTest();
else if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	const i = args.indexOf("--root");
	const root = resolve(i >= 0 ? args[i + 1] : ".");
	const files = args.filter((a, j) => !a.startsWith("--") && !(i >= 0 && j === i + 1));
	const problems = run(root, files);
	console.log(problems.length ? problems.join("\n") : "DRIFT: ok");
	process.exit(problems.length ? 1 : 0);
}
