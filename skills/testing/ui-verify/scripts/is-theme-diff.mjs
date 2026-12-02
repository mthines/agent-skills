#!/usr/bin/env node
// is-theme-diff.mjs — deterministic "does this change touch color/theme tokens?" gate.
//
// WHY THIS EXISTS
// pr-screenshot's own rule treats "capture both color schemes, both in the PR
// body" as mandatory for any UI change that touches design tokens — a token
// regression routinely reads fine in one theme and breaks in the other, and a
// single screenshot never shows that. ui-verify had no equivalent signal: a
// change to a CSS custom property, a Tailwind dark: variant, or a theme
// provider shipped with one capture, in whichever scheme the runner happened
// to be in. This makes the decision mechanical, the same way
// is-motion-diff.mjs (the `animations` skill's sibling gate) decides whether
// a diff adds motion, so ui-verify's runner can load the theme-pair capture
// rule (rules/recording.md § Theme pair capture) only when it is relevant.
//
// IT IS A CLASSIFIER, NOT A GATE ITS CALLERS CANNOT SEE:
// it prints a JSON object and a final `THEME_DIFF: yes|no` line to stdout and
// exits 0 for both answers. Exit 2 is a real error (bad args, git failure).
//
// INPUTS (first present wins), same contract as is-motion-diff.mjs:
//   --base <ref> [--head <ref>]  compute via `git diff <base>...<head>`
//   --patches-json <file>        GitHub PR files: an array, or a jq stream of
//                                objects, each with `filename` and `patch`
//   --diff-file <file>           a unified diff
//   (stdin)                      a unified diff, when piped
//   --self-test                  run the built-in cases and exit
//
// EXIT: 0 (answer printed), 2 (error).

import { readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Each signal names one theming technique. Matched against added lines only:
// a removed dark-mode variant needs no theme-pair capture.
const SIGNALS = [
  // A CSS custom property whose name names a design token (color, background,
  // foreground, surface, accent, border) — the usual shape of a theme palette.
  ["css-color-token", /--[\w-]*(color|bg|background|foreground|fg|surface|accent|border)[\w-]*\s*:/i],
  ["color-scheme-css", /\bcolor-scheme\s*:/],
  ["prefers-color-scheme", /prefers-color-scheme/],
  ["tailwind-dark-variant", /(^|[\s"'`])dark:[\w-]/],
  ["tailwind-theme-fn", /\btheme\(\s*['"]/],
  ["tailwind-theme-directive", /@theme\b/],
  ["theme-provider", /\bThemeProvider\b|\buseTheme\b|from\s+['"]next-themes['"]/],
  ["data-theme-attr", /data-theme=/],
  ["color-scheme-js", /\bcolorScheme\s*:/],
];

// Path segments that mark theme/token code even without a matched line signal
// above (a renamed or reformatted token file can shift every value without
// the diff showing a recognizable one-line pattern).
const THEME_DIRS = ["theme", "themes", "tokens", "design-system", "palette", "palettes"];

// Files whose text mentions theming without shipping a visible change.
const EXCLUDED = [/\.md$/i, /\.snap$/, /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/, /(^|\/)CHANGELOG/i];

function inThemeDir(path) {
  const segments = path.toLowerCase().split("/");
  return segments.some((s) => THEME_DIRS.includes(s));
}

export function classify(files) {
  const hits = [];
  for (const { path, added } of files) {
    if (!path || EXCLUDED.some((re) => re.test(path))) continue;
    const signals = new Set();
    for (const line of added) for (const [name, re] of SIGNALS) if (re.test(line)) signals.add(name);
    if (signals.size === 0 && added.length > 0 && inThemeDir(path)) signals.add("theme-directory");
    if (signals.size) hits.push({ path, signals: [...signals].sort() });
  }
  return { theme: hits.length > 0, files: hits };
}

// Unified diff → [{ path, added: [lines] }]. Same parser as is-motion-diff.mjs.
export function parseUnifiedDiff(text) {
  const files = [];
  let cur = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      cur = { path: p === "/dev/null" ? null : p.replace(/^b\//, ""), added: [] };
      files.push(cur);
    } else if (cur && line.startsWith("+")) {
      cur.added.push(line.slice(1));
    }
  }
  return files;
}

// GitHub files JSON (array, `{files: [...]}`, or a jq stream of objects) → [{ path, added }].
export function parsePatches(text) {
  let rows;
  try {
    const parsed = JSON.parse(text);
    rows = Array.isArray(parsed) ? parsed : parsed.files ?? [parsed];
  } catch {
    rows = parseJsonStream(text);
  }
  return rows.map((r) => ({
    path: r.filename,
    added: (r.patch ?? "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1)),
  }));
}

function parseJsonStream(text) {
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") { if (depth++ === 0) start = i; }
    else if (c === "}" && --depth === 0) out.push(JSON.parse(text.slice(start, i + 1)));
  }
  return out;
}

function selfTest() {
  const cases = [
    ["css color token", "+++ b/tokens.css\n+  --color-accent: #0090ff;", true],
    ["non-token custom prop", "+++ b/layout.css\n+  --gap: 8px;", false],
    ["color-scheme css", "+++ b/app.css\n+  color-scheme: light dark;", true],
    ["prefers-color-scheme media query", "+++ b/app.css\n+@media (prefers-color-scheme: dark) { body { color: #fff } }", true],
    ["tailwind dark variant", "+++ b/Button.tsx\n+<button className=\"bg-white dark:bg-slate-900\">Save</button>", true],
    ["tailwind theme() fn", "+++ b/tailwind.config.ts\n+borderColor: theme('colors.slate.200'),", true],
    ["theme provider", "+++ b/App.tsx\n+import { ThemeProvider } from 'next-themes';", true],
    ["data-theme attr", "+++ b/root.tsx\n+<html data-theme={theme}>", true],
    ["js colorScheme", "+++ b/config.ts\n+export const meta = { colorScheme: 'dark light' };", true],
    ["removed dark variant only", "+++ b/Button.tsx\n-<button className=\"dark:bg-slate-900\">Save</button>", false],
    ["markdown mention", "+++ b/README.md\n+Supports dark: variants.", false],
    ["plain component, unrelated class", "+++ b/a.tsx\n+export const A = () => <div className=\"p-4 flex\" />;", false],
    ["theme directory, no line signal", "+++ b/src/theme/palette.ts\n+export const slate300 = '#cbd5e1';", true],
    ["non-theme file, same literal", "+++ b/src/utils/colors.ts\n+export const slate300 = '#cbd5e1';", false],
  ];
  let failed = 0;
  for (const [name, diff, want] of cases) {
    const got = classify(parseUnifiedDiff(diff)).theme;
    if (got !== want) { failed++; console.error(`FAIL ${name}: want ${want}, got ${got}`); }
  }
  const stream = '{"filename":"a.css","patch":"@@ -1 +1 @@\\n+  --color-brand: #112233;"}\n{"filename":"b.ts","patch":"+const a = 1;"}';
  if (!classify(parsePatches(stream)).theme) { failed++; console.error("FAIL jq stream patches"); }
  console.log(failed ? `SELF-TEST ${failed} FAILED` : `SELF-TEST ${cases.length + 1}/${cases.length + 1} PASS`);
  process.exit(failed ? 1 : 0);
}

function main(argv) {
  const arg = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes("--self-test")) return selfTest();
  let files;
  if (arg("--base")) {
    const range = `${arg("--base")}...${arg("--head") ?? "HEAD"}`;
    files = parseUnifiedDiff(execFileSync("git", ["diff", "--no-color", "--unified=0", range], { encoding: "utf8", maxBuffer: 1 << 28 }));
  } else if (arg("--patches-json")) {
    files = parsePatches(readFileSync(arg("--patches-json"), "utf8"));
  } else if (arg("--diff-file")) {
    files = parseUnifiedDiff(readFileSync(arg("--diff-file"), "utf8"));
  } else if (!process.stdin.isTTY) {
    files = parseUnifiedDiff(readFileSync(0, "utf8"));
  } else {
    throw new Error("no input: pass --base, --patches-json, --diff-file, or pipe a diff");
  }
  const result = classify(files);
  console.log(JSON.stringify(result));
  console.log(`THEME_DIFF: ${result.theme ? "yes" : "no"}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`is-theme-diff: ${err.message}`);
    process.exit(2);
  }
}
