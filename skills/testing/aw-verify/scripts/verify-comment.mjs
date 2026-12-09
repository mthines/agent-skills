#!/usr/bin/env node
// verify-comment.mjs — upsert one region of the PR's single verify report.
//
// One report per PR, whoever's account writes it. On the viewer's own PR it is a region of the PR
// description, `<!-- verify:report -->` … `<!-- /verify:report -->`; on anyone else's PR it is one
// comment whose first line is `<!-- verify:report -->`.
// Each witness owns one region:
//   <!-- verify:section=<name> --> … <!-- /verify:section=<name> -->
// Sections: intent (aw-verify: the acceptance criteria every later phase reads), aggregate (aw-verify),
// ui (ui-verify), telemetry (telemetry-verify).
// `intent` is the spec, not a run: --replace-all keeps it, it never folds as an older run or enters
// the history, its content must sit in a visible closed <details> with no HTML comment, and once the
// PR is merged an existing one is frozen (a criterion chosen after the numbers is chosen to pass them).
// The script owns a last region, <!-- verify:history -->: a collapsed "Previous runs" list it
// appends to whenever a region is replaced. It also stamps `{{UPDATED}}`, folds a region on an
// older commit than the PR head, adds the blank lines GitHub needs inside <details>, and posts a
// one-line notice comment when a re-run changes a verdict (an edit alone notifies nobody).
//
// Usage:
//   node verify-comment.mjs --pr <n|url> --section <name> --file <region.md> [--repo <owner/name>] [--replace-all]
//     [--to auto|body|comment]
//   node verify-comment.mjs --section <name> --file <region.md> --existing <body.md|-> --dry-run [--replace-all] [--head <sha>]
//     [--to body [--seed <comment.md>]] [--notice-out <file> --comment-url <url>]
//   node verify-comment.mjs --pr <n|url> --section intent --marks '{"AC-1":{"status":"✅"},"AC-2":{"prod":true}}'
//     changes only the leading status / 🚀 of existing criteria lines (a JSON string or a file); never their text
//   node verify-comment.mjs --pr <n|url> --check [--ui] [--proven]   (--proven, the merge's gate: also refuse a ❌ criterion or a ❌/⛔ verdict)
//     [--browser]   also refuse a PR whose report is not a browser run on the preview at its head (a path rule's env: preview)
//   the end-of-run gate: exit 1 lists what the PR report lacks (intent ticked, aggregate in the template shape, ui spec block)
//   node verify-comment.mjs --pr <n|url> --from-plan <plan.md> [--statuses <json|file>]
//     publishes an `/aw` brief's criteria as the intent region (rows ⬜, or ticked from run-checks.mjs --statuses);
//     --print renders it and exits with no GitHub call; exit 3 = the brief has no AC (nothing to publish)
//   node verify-comment.mjs --check --local <run-dir> [--ui]   the same gate before a PR exists, over <run-dir>/intent.md
//     and report.md (with --ui, ../specs.md too); exit 1 lists every unmarked or untagged AC and report problem
//   node verify-comment.mjs --local <run-dir> --marks '{"AC-1":{"status":"✅"}}'   marks intent.md's AC lines in place
//   node verify-comment.mjs --checks <runs.json|json> --from-plan <plan.md> (--pr <n|url> | --local <run-dir> | --print) [--head <sha>] [--headline <what the change does>]
//     checks-only proof (rules/checks-mode.md): the brief's criteria ticked from recorded command runs, plus an aggregate
//     in report.md.template's shape; --pr upserts both regions, --local writes intent.md + report.md for --check --local
//     add --run [--base <ref>] [--test-files a,b] [--out <runs.json>]: <runs.json> maps each AC to its command, and the
//     script runs it at the head and, with --base, in a worktree at the merge base with the branch's test files over it
//     --ui-diff yes|no says whether THIS diff touches a UI file (from is-ui-diff.mjs, never guessed here); on a diff
//     with no UI file (the default, --ui-diff no or omitted) the report truthfully says so. --ui-diff yes is a
//     deliberate, named skip of browser verification — required means verify or fail, so it is refused without
//     --reason "<why: missing creds, missing browser, auth expired, …>", and the rendered report caps at ⚠️ and
//     names the skip reason instead of claiming "No UI file in the diff" on a diff that has one
//   node verify-comment.mjs --fold-check --pr <n|url> [--repo <owner/name>]
//     node verify-comment.mjs --fold-check --body-file <body.md|->
//     asserts at least one image/video in the body is reachable without a click — not inside a
//     collapsed <details> unless it is under the media strip's "+N more" fold (rules/pr-comment.md
//     § Media strip); checks the whole body, not only this script's own region, so it also catches
//     a surrounding PR template folding away media another tool wrote (the #18687 incident this
//     guards against). A body with no media reference at all passes (nothing to hide); exit 1 names
//     the first hidden reference found
//   node verify-comment.mjs --self-test
//
// --replace-all drops every other region (aw-verify's aggregate rewrite).
// --to auto (default) writes the PR body when the PR's author is the viewer or the body already holds
// the report, else the comment; body and comment force one. With --dry-run --to body, --existing is
// the PR body and stdout is the whole new body; --seed is a verify comment to carry into it.
// --dry-run prints the merged body instead of writing it (the MCP access path writes it itself).
// --notice-out writes the verdict-change notice (linking --comment-url) to <file> when there is
// one, and removes a stale <file> when there is none; the MCP access path posts it itself.
// Exit codes: 0 written or printed; 1 refused (local path, a verify marker, media a reviewer cannot see, or bad input); 2 GitHub call failed.

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { reconcileManualChecks } from "./manual-checks.mjs";

export const MARKER = "<!-- verify:report -->";
export const SECTIONS = ["intent", "aggregate", "ui", "telemetry"];
// The order a report shows its regions in: the verdict first, then the criteria it was judged against.
const RENDER_ORDER = ["aggregate", "intent", "ui", "telemetry"];
// The script's own last block: the aggregate's metadata line, lifted out on write so commit and time
// close the report, and joined back onto the aggregate on read so every reader of them is unchanged.
const FOOTER = "verify:footer";
const open = (s) => `<!-- verify:section=${s} -->`;
const close = (s) => `<!-- /verify:section=${s} -->`;
const HISTORY = "verify:history";
const HISTORY_CAP = 10;
const STALE = "<!-- verify:stale -->";
export const NOTICE = "<!-- verify:notice -->";
export const END = "<!-- /verify:report -->";
export const MOVED = "<!-- verify:moved -->";
// GitHub refuses an issue or PR body longer than 65536 characters.
export const BODY_LIMIT = 65536;
const OVER_LIMIT = Symbol("over the body limit");
const VERDICTS = ["✅", "⚠️", "❌", "⛔", "⏭️"];
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"];
// A login, normalized: lowercase, one trailing `[bot]` stripped.
export const normLogin = (l) => String(l || "").toLowerCase().replace(/\[bot\]$/, "");
const HEX = /`([0-9a-f]{7,40})`/;
// A region's commit: the hex on its `<sub>` metadata line, else a `head \`<hex>\`` line, else the
// first backticked hex (a legacy headline), so a backticked number in the summary is never read as one.
const shaOf = (region) => (region.split("\n").find((l) => l.includes("<sub>") && HEX.test(l))?.match(HEX)
  ?? region.match(/\bhead `([0-9a-f]{7,40})`/) ?? region.match(HEX))?.[1]?.slice(0, 7) ?? null;
// A region's metadata line: its last whole-line `<sub>…</sub>` that names a commit or a write time
// (commit, environment, findings, time), so another `<sub>` note in the region is never taken for it.
const META_LINE = /^<sub>(?:`[0-9a-f]{7,40}`|.*· updated ).*<\/sub>$/;
const metaLineOf = (region) => (region || "").split("\n").findLast((l) => META_LINE.test(l.trim()) && !l.includes(STALE)) ?? null;
// The region without its metadata line, and that line (null when it has none).
function liftMeta(region) {
  const meta = metaLineOf(region);
  if (meta === null) return [region, null];
  const lines = region.split("\n");
  const i = lines.lastIndexOf(meta);
  // Take the line and one blank line beside it; every other blank line (a code block's) stays.
  lines.splice(i > 0 && lines[i - 1].trim() === "" ? i - 1 : i, i > 0 && lines[i - 1].trim() === "" ? 2 : 1);
  return [lines.join("\n").trim(), meta.trim()];
}
const headlineOf = (region) => (region.split("\n").find((l) => l.trim() && !l.includes(STALE)) || "");
// The verdict glyph of a region's headline, or null when it carries none.
export const verdictOf = (region) => VERDICTS.find((v) => headlineOf(region).includes(v)) ?? null;

// A short, stable fingerprint of one criterion's text (media provenance's `crit:` field, below).
// Not a security hash: a human can forge a match, but this only ever flags a run for a fresh
// capture, never substitutes for one, so a forged match costs nothing a stale screenshot already risks.
export const critHash = (text) => createHash("sha256").update(String(text).trim()).digest("hex").slice(0, 8);

// GitHub renders Markdown inside <details> only with a blank line after </summary> and before
// </details>; an agent that forgets them shows the reviewer raw Markdown. Add them here.
export function normalize(content) {
  return content
    .replace(/<\/summary>[ \t]*\n?(?!\n)/g, "</summary>\n\n")
    .replace(/([^\n])\n?<\/details>/g, "$1\n\n</details>");
}

// A path a reviewer cannot open: a file:// URL, the run's scratch dirs, a file under a home dir,
// or a temp dir. An HTTP route such as `GET /home/feed` or `PUT /home/settings.json` is not one:
// a path right after a method token is a route. ROUTE sits after ${B}, because ${B} consumes the space.
const B = "(?:^|[\\s(`'\"=\\[])";
const ROUTE = "(?<!\\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\\s+)";
const LOCAL_PATH = new RegExp([
  "file:\\/\\/",
  `${B}(?:\\.{1,2}\\/)?\\.(?:agent|aw-tester|ui-verify)\\/`,
  `${B}${ROUTE}\\/(?:Users|home)\\/[^\\s)\`'"]+\\.[A-Za-z0-9]{1,5}(?=$|[\\s)\`'",.:;])`,
  `${B}${ROUTE}\\/(?:tmp|private\\/(?:tmp|var)|var\\/folders|root)\\/`,
  `${B}~\\/`,
  "[A-Z]:\\\\",
].join("|"), "m");

// The text of a region outside every <details> block and apart from its headline, the <sub> line and
// blank lines. An aggregate with none of it opens to nothing but closed rows.
export function visibleBody(region) {
  let depth = 0;
  const open = [];
  for (const line of region.split("\n")) {
    const t = line.trim();
    const opens = (t.match(/<details\b/gi) || []).length, closes = (t.match(/<\/details>/gi) || []).length;
    if (depth === 0 && opens === 0 && t && !/^#{1,6}\s/.test(t) && !/^<sub>/.test(t) && !t.includes(STALE)) open.push(t);
    depth = Math.max(0, depth + opens - closes);
  }
  return open.join("\n").length >= 40;
}

// A markdown image, <img>/<video> src or bare recording line that is not an https URL: after the upload
// step it can only be a relative path that did not upload, which GitHub renders as a broken image.
export function relativeMediaLine(text) {
  for (const m of text.matchAll(MEDIA_REF)) { const path = m[2] ?? m[6] ?? m[8]; if (path && !/^https?:/.test(path)) return path; }
  return null;
}

export function localPathLine(text) {
  return text.split("\n").find((l) => LOCAL_PATH.test(l)) ?? null;
}

const MEDIA = /<img\b|user-attachments\/assets\/|\.mp4\b/i;

// Media a reviewer cannot see without a click: inside a <details> that is not the strip's
// "+N more" fold (a check row, Details), or placed after the first <details> within the same
// witness region, so the strip is empty. A <picture> block is exempt: the impact map lives in
// Details by design (impact-map template). Reads tags across lines, so a <summary> on its own
// line still opens a row. Returns the offending text, or null. rules/pr-comment.md § Media strip.
//
// `text` may hold aw-verify's own `<!-- verify:section=X -->` … `<!-- /verify:section=X -->`
// markers (a whole PR body might; one call's own region content, splice's hiddenMediaLine(content)
// call below, never does). When it does, only a non-"intent" section's media is judged by "a fold
// was already seen": an author's own collapsed notes before the report, a spec block another tool
// wrote, and the intent table (which, by design, always opens collapsed — splice() requires it)
// sit outside or ahead of aw-verify's aggregate/ui/telemetry regions, and must never flip that flag
// for a region reached later — the false positive on #31209, where visible media in `aggregate`
// read as hidden because the intent table's own collapsed criteria list came first. The true
// <details> NESTING DEPTH is still tracked across the whole text, never reset at a region boundary,
// so a PR template that wraps the whole report in one outer <details> (the #18687 shape) still
// reads as nested once a checked region's media is reached, and is still caught. With no markers at
// all, `text` is itself one self-contained region and is judged throughout, as before.
export function hiddenMediaLine(text) {
  const body = text.replace(/<picture>[\s\S]*?<\/picture>/gi, "");
  const scoped = /<!-- verify:section=[a-zA-Z]+ -->/.test(body);
  const token = /<details\b[^>]*>|<\/details>|<summary>([\s\S]*?)<\/summary>|<img\b[^>]*>|\S*user-attachments\/assets\/\S*|\S*\.mp4\b|<!-- verify:section=([a-zA-Z]+) -->|<!-- \/verify:section=[a-zA-Z]+ -->/gi;
  const stack = [];
  let seenDetails = false;
  let section = scoped ? null : ""; // scoped: not yet inside a named section; unscoped: the whole text counts
  const checked = () => !scoped || (section !== null && section !== "intent");
  for (const m of body.matchAll(token)) {
    const t = m[0];
    if (/^<!-- verify:section=/.test(t)) { section = m[2]; seenDetails = false; continue; }
    if (/^<!-- \/verify:section=/.test(t)) { section = null; seenDetails = false; continue; }
    if (/^<details/i.test(t)) { stack.push({ fold: false }); seenDetails = true; }
    else if (/^<\/details>/i.test(t)) stack.pop();
    else if (/^<summary>/i.test(t)) {
      if (checked() && MEDIA.test(m[1])) return m[1].trim().slice(0, 100);
      if (stack.length) stack[stack.length - 1].fold = /^\s*\+\d+ more/.test(m[1]);
    } else if (checked() && (stack.length ? !stack.some((d) => d.fold) : seenDetails)) return t.trim().slice(0, 100);
  }
  return null;
}

// Standalone above-the-fold assertion over a whole PR body (`--fold-check`, rules/pr-comment.md §
// Media strip), not only the one region this script writes. Added after a real incident (PR #18687,
// cited in the pr-screenshot skill this check is ported from): seven correctly uploaded screenshots
// were all wrapped by the PR body *template's own* `<details><summary>Details</summary>`, applied
// outside any region a tool controls, so the PR read as having no screenshots even though a naive
// "body contains a user-attachments URL" check passes on it. Reuses hiddenMediaLine, which already
// walks the real <details> stack and recognizes the "+N more" exception, so the same rule that
// guards aw-verify's own region here guards the body a human, pr-screenshot, or any other tool wrote.
// A body with no media reference at all is reported, never failed: this asserts visibility, not
// that a screenshot must exist (a PR with no visible UI effect has nothing to show, by design).
export function foldCheck(body) {
  const mediaCount = (body.match(/<img\b|user-attachments\/assets\/|\.mp4\b/gi) || []).length;
  if (mediaCount === 0) return { ok: true, mediaCount, hidden: null };
  const hidden = hiddenMediaLine(body);
  return { ok: !hidden, mediaCount, hidden };
}

// The criteria of an `intent` region, in one of two strict grammars a reader parses with no model.
// Table rows (what a new report writes): `| ✅&nbsp;AC‑1 | text | ui · w1 · [link] |`, a guardrail as
// `| 🛡️&nbsp;G‑1 | text | guardrail |`. The first cell is an optional status, an optional 🚀 and the ID (written with a
// non-breaking hyphen U+2011 so it never wraps; parsed back to `-`); the Proven by cell starts with the kind, `ui`,
// `api`, `worker` or `telemetry`, optionally `kind:target` (`api:PUT /api/x`, the target a production watch
// reads), then `·`-separated witnesses and links; a literal `|` in a cell is written `\|`.
// Lines (still read, so an older PR keeps working): `- ⬜ AC-1 [ui:/settings] text`, `- ✅ 🚀 AC-2 [api:PUT /x] text`,
// `- G-1 [guardrail] text`. In both, the status (⬜ not run, ✅ passed, ❌ failed, ⏭️ not verified on target) and
// the 🚀 (confirmed in production) are the only parts a later run changes; the rest stays word for word.
export const STATUSES = ["⬜", "✅", "❌", "⏭️"];
const PROD = "🚀";
const CRITERION = /^- (?:(⬜|✅|❌|⏭️) )?(?:(🚀) )?((?:AC|G)-\d+) \[([a-z]+)(?::([^\]]*))?\] (.+)$/;
const SP = "(?:&nbsp;| )";
const ROW = new RegExp(`^\\|\\s*(?:(⬜|✅|❌|⏭️)${SP})?(?:(🚀)${SP})?(?:🛡️${SP})?((?:AC|G)[-\u2011]\\d+)\\s*\\|\\s*((?:\\\\\\||\\\\(?!\\|)|[^|\\\\])+?)\\s*\\|\\s*((?:\\\\\\||\\\\(?!\\|)|[^|\\\\])*?)\\s*\\|$`);
const ROW_MARKS = new RegExp(`^(\\|\\s*)(?:(?:⬜|✅|❌|⏭️)${SP})?(?:🚀${SP})?(🛡️${SP})?`);
const unescapeCell = (c) => c.replace(/\\\|/g, "|");
// A run directory's `intent.md` (no PR yet) is read more leniently, since `aw-verify` copies the `/aw` brief's AC
// lines verbatim: any list bullet, an optional checkbox (`[ ]`/`[x]`, never a status), any of the four marks with or
// without U+FE0F, an optional `(covers: …)` before the tag, and an optional ` — `/` - `/`: ` after it.
// PR bodies keep the strict CRITERION grammar, so a report that passes the PR gate today still passes.
const LOCAL_MARK = "(?:(⬜|✅|❌|⏭)\\uFE0F? )?(?:(🚀) )?";
const LOCAL_HEAD = `^([ \\t]*[-*+] (?:\\[[ xX]\\] )?)${LOCAL_MARK}`;
const LOCAL_CRITERION = new RegExp(`${LOCAL_HEAD}((?:AC|G)-\\d+)(?: \\(covers:[^)]*\\))? \\[([a-z]+)(?::([^\\]]*))?\\](?:\\s*[—–:-](?=\\s))?\\s+(.+)$`);
// Every local list item (bulleted or numbered) whose first word is an AC ID, whatever marks, checkbox, bold, or
// spacing come before it: the count no criterion may fall out of. Deliberately looser than LOCAL_CRITERION, so a
// line the parser rejects is reported, never skipped.
const LOCAL_AC = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]?\]|[^A-Za-z0-9\n])*?(AC[-\u2011]\d+)\b/gm;
const fullMark = (m) => (m === "⏭" ? "⏭️" : m || null);

function criterionOf(line, { local = false } = {}) {
  const l = line.trim();
  const lc = local && LOCAL_CRITERION.exec(l);
  if (lc) return { id: lc[4], kind: lc[5], target: lc[6] || "", text: lc[7], status: fullMark(lc[2]), prod: Boolean(lc[3]) };
  const c = CRITERION.exec(l);
  if (c) return { id: c[3], kind: c[4], target: c[5] || "", text: c[6], status: c[1] || null, prod: Boolean(c[2]) };
  const r = ROW.exec(l);
  if (!r) return null;
  const id = r[3].replace("\u2011", "-");
  const first = unescapeCell(r[5]).split(" · ")[0].trim();
  const k = /^([a-z]+)(?::(.*))?$/.exec(first);
  const kind = id.startsWith("G-") ? "guardrail" : k ? k[1] : null;
  if (!kind) return null;
  return { id, kind, target: id.startsWith("G-") || !k ? "" : (k[2] || "").trim(), text: unescapeCell(r[4]), status: r[1] || null, prod: Boolean(r[2]) };
}

export function parseIntent(region, { local = false } = {}) {
  return (region || "").split("\n").map((l) => criterionOf(l, { local })).filter(Boolean);
}

// The region with every status and 🚀 removed: what "the criteria text" means once the PR is merged.
const stripMarks = (region) => (region || "").split("\n").map((l) => l
  .replace(/^(- )(?:(?:⬜|✅|❌|⏭️) )?(?:🚀 )?((?:AC|G)-\d+ \[)/, "$1$2")
  .replace(ROW_MARKS, "$1$2")).join("\n");

// `📋 Acceptance criteria — 18 criteria · 15 ✅ · 3 ⏭️ · 3 guardrails`: the counts a reviewer sees while the
// table is collapsed. Rewritten from the parsed rows whenever the region is a table, so a mark never leaves it stale.
function summaryLine(criteria) {
  const acs = criteria.filter((c) => c.kind !== "guardrail");
  const gs = criteria.length - acs.length;
  const parts = [`${acs.length} ${acs.length === 1 ? "criterion" : "criteria"}`];
  for (const st of ["✅", "❌", "⏭️", "⬜"]) { const n = acs.filter((c) => c.status === st).length; if (n) parts.push(`${n} ${st}`); }
  if (gs) parts.push(`${gs} ${gs === 1 ? "guardrail" : "guardrails"}`);
  return `📋 Acceptance criteria — ${parts.join(" · ")}`;
}
const refreshSummary = (region) => {
  if (!/^\s*\|/m.test(region)) return region;
  return region.replace(/(<details><summary>)📋 Acceptance criteria[^<]*(<\/summary>)/, `$1${summaryLine(parseIntent(region))}$2`);
};

// The region with `marks` ({ "AC-1": { status: "✅", prod: true } }) applied to its criteria; an unknown ID
// or status throws. Nothing but the leading marks (and a table's summary counts) changes.
export function applyMarks(region, marks, { local = false } = {}) {
  const ids = new Set(parseIntent(region, { local }).map((c) => c.id));
  for (const [id, m] of Object.entries(marks)) {
    if (!ids.has(id)) throw new Error(`refused: the intent region has no criterion ${id}`);
    if (m.status !== undefined && !STATUSES.includes(m.status)) throw new Error(`refused: unknown status "${m.status}" for ${id} (expected ${STATUSES.join(" ")})`);
  }
  const out = region.split("\n").map((l) => {
    const c = criterionOf(l, { local });
    if (!c || !marks[c.id]) return l;
    const m = marks[c.id];
    const status = m.status !== undefined ? m.status : c.status;
    const prod = m.prod !== undefined ? m.prod : c.prod;
    if (/^\s*\|/.test(l)) {
      const lead = [status, prod ? PROD : null].filter(Boolean).map((x) => `${x}&nbsp;`).join("");
      return l.trim().replace(ROW_MARKS, (_, pipe, shield) => `${pipe}${lead}${shield || ""}`);
    }
    return l.replace(local ? new RegExp(LOCAL_HEAD) : /^(\s*- )(?:(?:⬜|✅|❌|⏭️) )?(?:🚀 )?/, `$1${[status, prod ? PROD : null].filter(Boolean).join(" ")}${status || prod ? " " : ""}`);
  }).join("\n");
  return refreshSummary(out);
}

// The criteria on a PR: from its description's report, else from a verify comment's body; [] when none.
export function intentFrom(text) {
  return parseIntent(parseRegions(bodyBlock(text) || text || "").get("intent"));
}

// run-checks.mjs statuses → the marks a criterion shows. `pending` (and a judge check not yet run) is ⬜.
export const CHECK_MARKS = { pass: "✅", fail: "❌", pending: "⬜", unsatisfiable: "⏭️" };

// An `/aw` brief's criteria. ACs: the `- [ ] AC-n (covers: Rm) [kind:target] — text` lines of its
// `## Acceptance Criteria` section (the tag is optional); a `telemetry:` AC is kind `telemetry` with the span as
// its target (a `(covers: …)` group on either side of `telemetry:` is skipped), any other untagged AC is kind `check`. Guardrails: the `- ` lines of `## Guardrails`, numbered
// G-1… by position. Text is copied verbatim, except that a `(covers: …)` group is dropped wherever it sits.
const PLAN_AC = /^- (?:\[[ xX]\] )?(AC-\d+)(?: \(covers: ([^)]*)\))?(?: \[(ui|api|worker)(?::([^\]]+))?\])?(?: —| -|:)? (.+)$/;
const sectionOf = (md, heading) => {
  const lines = md.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^##\\s+${heading}\\b`, "i").test(l));
  if (at < 0) return [];
  const end = lines.findIndex((l, i) => i > at && /^##\s/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : end);
};
// A brief's `## Requirements`: its numbered lines up to the first `###` sub-heading, each cut at its
// ` — [user-stated | inferred]` tag. `n` is the number an AC's `(covers: R<n>)` names.
const planRequirements = (planMd) => {
  const lines = sectionOf(planMd, "Requirements");
  const end = lines.findIndex((l) => /^###\s/.test(l));
  return (end < 0 ? lines : lines.slice(0, end)).map((l) => /^(\d+)\.\s+(.+)$/.exec(l.trim())).filter(Boolean)
    .map(([, n, text]) => ({ n: Number(n), text: text.split(/\s+[—–-]\s+\[/)[0].replace(/[.\s]+$/, "").trim() }));
};
export function planCriteria(planMd) {
  const acs = sectionOf(planMd, "Acceptance Criteria").map((l) => PLAN_AC.exec(l.trim())).filter(Boolean).map(([, id, covers, tag, target = "", raw]) => {
    // A `(covers: …)` group may sit before or after `telemetry:` in the text; it is never the target, nor criterion text.
    const text = raw.replace(/\s*\(covers:[^)]*\)/g, "").trim();
    // A backticked target is one phrase, spaces and all (`CALL lorekit_x`); a bare one ends at the first space.
    const tele = /^telemetry:\s*(`[^`]+`|\S+)/.exec(text);
    // The first requirement the AC covers, wherever its `(covers: …)` group sits.
    const req = /\bR-?(\d+)/.exec(covers ?? raw.match(/\(covers:([^)]*)\)/)?.[1] ?? "");
    return { id, kind: tag || (tele ? "telemetry" : "check"), target: tag ? target : tele ? tele[1] : "", text, req: req ? Number(req[1]) : null };
  });
  const guardrails = sectionOf(planMd, "Guardrails").map((l) => /^- (.+)$/.exec(l.trim())).filter(Boolean).map((m) => m[1]);
  return { acs, guardrails, requirements: planRequirements(planMd) };
}

// The criteria in the groups a report shows: those covering no listed requirement first (name null),
// then one group per requirement that has criteria, in the brief's order.
export function planGroups({ acs, requirements = [] }) {
  const known = new Set(requirements.map((r) => r.n));
  const loose = acs.filter((c) => c.req === null || !known.has(c.req));
  const groups = loose.length ? [{ name: null, acs: loose }] : [];
  for (const r of requirements) { const mine = acs.filter((c) => c.req === r.n); if (mine.length) groups.push({ name: r.text, acs: mine }); }
  return groups;
}

// The one line under the criteria table that says how to read its last column.
export const PROVEN_BY_LEGEND = "<sub>**Proven by** reads: where the criterion lives (`ui:` a page, `api:` an endpoint, `worker:` a background script, `telemetry:` a recorded signal, `check` no surface of its own), then how it was observed; for a test, its result on the base, then on the branch. [How criteria are written](https://github.com/mthines/agent-skills/blob/main/skills/testing/aw-verify/rules/intent.md#step-3--write-acceptance-criteria-sources-2-and-3-only)</sub>";

// The `intent` region for an `/aw` brief: the same collapsed table `aw-verify` publishes, every row ⬜ unless
// `statuses` ({ "AC-1": "pass" }, from `run-checks.mjs --statuses`) says otherwise. Throws code 3 with no AC.
export function intentFromPlan(planMd, { statuses = null, proofs = null } = {}) {
  const plan = planCriteria(planMd);
  const { acs, guardrails } = plan;
  if (!acs.length) throw Object.assign(new Error("no AC in the brief"), { code: 3 });
  const cell = (t) => String(t).replace(/\|/g, "\\|");
  // `proofs` ({ "AC-1": "test: fails → passes" }) is what a run observed, shown after the kind.
  const acRow = (c) => `| ${CHECK_MARKS[statuses?.[c.id]] ?? "⬜"}&nbsp;${c.id.replace("-", "\u2011")} | ${cell(c.text)} | ${c.kind}${c.target ? `:${cell(c.target)}` : ""}${proofs?.[c.id] ? ` · ${cell(proofs[c.id])}` : ""} |`;
  // A group row carries no ID, so the row parser, --marks and the freeze all skip it.
  const rows = [
    ...planGroups(plan).flatMap((g) => [...(g.name ? [`| | **${cell(g.name)}** | |`] : []), ...g.acs.map(acRow)]),
    ...(guardrails.length ? ["| | **Guardrails** | |"] : []),
    ...guardrails.map((g, i) => `| 🛡️&nbsp;G\u2011${i + 1} | ${cell(g)} | guardrail |`),
  ];
  const region = `<details><summary>📋 Acceptance criteria</summary>\n\n| | Criterion | Proven by |\n| :-- | :-- | :-- |\n${rows.join("\n")}\n\n${PROVEN_BY_LEGEND}\n\n</details>`;
  return refreshSummary(region);
}

// Checks-only proof (rules/checks-mode.md): a non-UI diff's criteria proven by recorded command runs, rendered as
// the same intent region and an aggregate in report.md.template's shape, so `--check` judges it like any other run.
// `runs` is { "AC-1": { after: "pass"|"fail"|"unsatisfiable", before?: "fail"|"pass"|"n/a", command?, evidence? } };
// a bare string is `after` alone (run-checks.mjs --statuses). An AC with no run stays ⬜ and blocks the verdict.
// `uiDiff: true` means the diff this run is proving DOES touch a UI file (computed by the caller with
// `is-ui-diff.mjs`, never guessed here). Checks mode is correct, truthful proof only for a diff with no
// UI file; on a UI diff it is a deliberate skip of browser verification, which `rules/checks-mode.md`
// requires an explicit, human-reviewable reason for — never a silent stand-in for a failed login,
// missing credentials, or missing browser. `skipReason` carries that reason into the rendered report, and
// is required whenever `uiDiff` is true: a caller with no reason to give has no business rendering this
// template, and the run-level rule (`rules/auth.md`, `rules/checks-mode.md`) is that it instead ends
// `⛔ blocked (auth: …)` / `⛔ blocked (browser: …)` with the ordinary `report.md.template`, not this one.
export function checksReport(planMd, runs, { head = null, updated = "{{UPDATED}}", uiDiff = false, skipReason = null, headline = null } = {}) {
  if (uiDiff && !skipReason) throw new Error("refused: uiDiff is true (the diff touches a UI file) with no skipReason; checks mode is never a silent fallback for a failed login, missing credentials, or missing browser — either give the reason browser verification did not run, or end the run ⛔ blocked instead (rules/checks-mode.md)");
  const plan = planCriteria(planMd);
  const { acs, guardrails } = plan;
  if (!acs.length) throw Object.assign(new Error("no AC in the brief"), { code: 3 });
  // `pending` (run-checks.mjs --statuses for a check not yet run) is no run: the criterion stays ⬜.
  // An `EC-n` id is a sealed edge-case check (rules/edge-cases.md): never a criterion row, but its fail or skip still sets the verdict.
  const isEdge = (id) => /^EC-\d+$/.test(id);
  const parsed = Object.entries(runs || {}).map(([id, r]) => [id, typeof r === "string" ? { after: r, __bare: true } : r || {}]);
  const edgePending = parsed.filter(([id, r]) => isEdge(id) && r.after === "pending").map(([id]) => id);
  const all = Object.fromEntries(parsed.filter(([, r]) => r.after !== "pending"));
  const norm = Object.fromEntries(Object.entries(all).filter(([id]) => !isEdge(id)));
  for (const [id, r] of Object.entries(all)) {
    if (!isEdge(id) && !acs.some((c) => c.id === id)) throw new Error(`refused: the brief has no criterion ${id}`);
    if (!["pass", "fail", "unsatisfiable"].includes(r.after)) throw new Error(`refused: ${id} needs "after": pass | fail | unsatisfiable | pending, got ${JSON.stringify(r.after)}`);
    const local = localPathLine(String(r.evidence ?? "")) || localPathLine(String(r.command ?? ""));
    if (local) throw new Error(`refused: ${id}'s evidence or command names a local path (${local}); quote the result, not where it ran`);
  }
  const statuses = Object.fromEntries(acs.filter((c) => norm[c.id]).map((c) => [c.id, norm[c.id].after]));
  const ids = (pred) => acs.filter((c) => pred(norm[c.id])).map((c) => c.id);
  const failed = ids((r) => r?.after === "fail");
  const missing = ids((r) => !r);
  const skipped = ids((r) => r?.after === "unsatisfiable");
  // A test that already passed on the base does not show the change made it pass.
  const blind = ids((r) => r?.after === "pass" && r.before === "pass");
  // Who recorded each run: `run` (--run executed it), `run-checks` (a run-checks.mjs status), else `hand`.
  const byOf = (r) => r.by || (r.__bare ? "run-checks" : "hand");
  const byHand = ids((r) => r && byOf(r) === "hand");
  const edgeIds = (after) => Object.entries(all).filter(([id, r]) => isEdge(id) && r.after === after).map(([id]) => id);
  const edgeFailed = edgeIds("fail");
  const edgeSkipped = edgeIds("unsatisfiable");
  const proven = acs.length - failed.length - missing.length - skipped.length;
  const [verdict, countHeadline] = failed.length ? ["❌ Not verified", `${failed.length} of ${acs.length} criteria failed their recorded run`]
    : edgeFailed.length ? ["❌ Not verified", `${edgeFailed.length} edge-case ${edgeFailed.length === 1 ? "check failed its" : "checks failed their"} recorded run`]
    : missing.length ? ["⛔ Blocked", `${missing.length} of ${acs.length} criteria have no recorded run`]
    // A UI diff proven only by checks (browser verification skipped, never silently) never reads as a
    // clean ✅: the promise a `ui:` AC makes is what the user sees, and no command run saw that.
    : uiDiff || skipped.length || blind.length || edgeSkipped.length || edgePending.length ? ["⚠️ Verified with open items", `${proven} of ${acs.length} criteria proven by recorded test runs`]
    : ["✅ Verified", `${acs.length} of ${acs.length} criteria proven by recorded test runs`];
  const green = verdict === "✅ Verified";
  const one = (n, single, many) => (n === 1 ? single : many);
  const nb = (id) => id.replace("-", "‑");
  const cell = (t) => String(t ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const tick = (s) => `\`${String(s).replace(/`/g, "'").replace(/\n/g, " ")}\``;
  // What the run shows, in one sentence: how many pass, and how many of those a failing base run backs.
  const passed = ids((r) => r?.after === "pass");
  const caught = ids((r) => r?.after === "pass" && r.before === "fail");
  const n = acs.length;
  const summary = caught.length === n
    ? (n === 1 ? "The criterion passes on the branch, and its test fails on the base, so it catches the change." : `${n === 2 ? "Both" : `All ${n}`} criteria pass on the branch, and each test fails on the base, so each one catches the change.`)
    : `${passed.length} of ${n} ${one(n, "criterion", "criteria")} ${one(passed.length, "passes", "pass")} on the branch; ${acs.some((c) => norm[c.id]?.before !== undefined) ? `${caught.length} of them ${one(caught.length, "is", "are")} caught by a test that fails on the base` : "none was run on the base"}.`;
  // One bullet per open item, in rules/pr-comment.md § Attention line's shape and order.
  const fixRun = (id) => (all[id]?.command ? `fix: make ${tick(all[id].command)} pass` : "fix: make its check pass");
  const record = "fix: record it with `/aw-verify run checks`";
  const bullets = [
    ...failed.map((id) => `**${id} fails on the branch** (failed check) → ${fixRun(id)}`),
    ...edgeFailed.map((id) => `**Edge-case check ${id} fails on the branch** (failed check) → ${fixRun(id)}`),
    ...missing.map((id) => `**${id} has no recorded run** (blocked) → ${record}`),
    ...edgePending.map((id) => `**Edge-case check ${id} has no recorded run** (blocked) → ${record}`),
    uiDiff && `**Browser verification did not run on this UI diff: ${skipReason}** (not graded) → needs you: check the UI change in a browser`,
    ...skipped.map((id) => `**${id} could not be run on this machine** (not graded) → needs you: confirm it where it can run`),
    ...edgeSkipped.map((id) => `**Edge-case check ${id} could not be run on this machine** (not graded) → needs you: confirm it where it can run`),
    ...blind.map((id) => `**${id} also passes on the base, so its test does not show the change** (inconclusive) → fix: tighten the test until it fails on the base`),
    ...byHand.filter((id) => !skipped.includes(id)).map((id) => `**${id} was recorded by hand, not run by the script** (not graded) → needs you: re-run it with \`--run\`, or accept the typed result`),
  ].filter(Boolean);
  // The alert is the report's only coloured block, so it appears only when a person is needed.
  const failedChecks = failed.length || edgeFailed.length;
  const missingEvidence = missing.length || edgePending.length || blind.length;
  const alert = bullets.length ? [
    `> [!${failedChecks ? "CAUTION" : missingEvidence ? "WARNING" : "NOTE"}]`,
    `> **${failedChecks ? "Checks need a fix" : missingEvidence ? "Verification still needed" : "Needs your verification"}**`,
    ">",
    ...bullets.slice(0, 5).map((b) => `> - [ ] ${b}`),
    ...(bullets.length > 5 ? [`> - +${bullets.length - 5} more in Details`] : []),
    ">",
    "> Checkboxes record manual follow-up only; the verdict and merge checks still require evidence.",
  ] : null;
  // One row per promise (a requirement and the criteria covering it): the worst status wins, and trouble sorts first.
  const RANK = ["❌", "⬜", "⏭️", "⚠️", "✅"];
  const groups = planGroups(plan);
  const promiseRows = groups.map((g, i) => {
    const of = (list) => g.acs.filter((c) => list.includes(c.id)).map((c) => nb(c.id));
    const f = of(failed), m = of(missing), s = of(skipped), b = of(blind);
    const st = f.length ? "❌" : m.length ? "⬜" : s.length ? "⏭️" : b.length ? "⚠️" : "✅";
    const notes = [
      f.length && `${f.join(", ")} ${one(f.length, "fails", "fail")} on the branch`,
      m.length && `${m.join(", ")} ${one(m.length, "has", "have")} no run`,
      s.length && `${s.join(", ")} not run here`,
      b.length && `${b.join(", ")} ${one(b.length, "passes", "pass")} on the base too`,
    ].filter(Boolean);
    const name = g.name ?? (groups.length === 1 ? "All criteria" : "Other criteria");
    return { st, i, row: `| ${st} | **${cell(name)}** | ${g.acs.length - f.length - m.length - s.length} of ${g.acs.length} · ${notes.length ? notes.join("; ") : g.acs.map((c) => nb(c.id)).join(", ")} |` };
  }).sort((x, y) => RANK.indexOf(x.st) - RANK.indexOf(y.st) || x.i - y.i).map((g) => g.row);
  if (guardrails.length) promiseRows.push(`| 🛡️ | Guardrails | ${guardrails.length} declared · ${guardrails.map((_, i) => `G‑${i + 1}`).join(", ")} |`);
  // What each criterion's Proven by cell says after its kind.
  const proofs = Object.fromEntries(acs.filter((c) => norm[c.id]).map((c) => {
    const r = norm[c.id];
    return [c.id, r.after === "fail" ? "❌ fails on the branch" : r.after === "unsatisfiable" ? "⏭️ not run here" : r.before === "fail" ? "test: fails → passes" : r.before === "pass" ? "⚠️ passes on the base too" : "test: passes"];
  }));
  // Details: the words the commands share are written once, and a glyph marks only a cell that deviates.
  const toks = acs.filter((c) => norm[c.id]?.command).map((c) => String(norm[c.id].command).trim().split(/\s+/));
  let shared = 0;
  if (toks.length >= 2) while (toks.every((tk) => tk.length > shared + 1 && tk[shared] === toks[0][shared])) shared++;
  // Never cut inside a quoted argument: back off until every tail has balanced quotes.
  const balanced = (s) => (s.match(/"/g) || []).length % 2 === 0 && (s.match(/'/g) || []).length % 2 === 0;
  while (shared && !toks.every((tk) => balanced(tk.slice(shared).join(" ")))) shared--;
  const prefix = shared ? toks[0].slice(0, shared).join(" ") : null;
  const tail = (cmd) => (prefix ? String(cmd).trim().split(/\s+/).slice(shared).join(" ") : cmd);
  const recorded = acs.filter((c) => norm[c.id]);
  const byCol = recorded.some((c) => byOf(norm[c.id]) !== "run");
  const BASE_CELL = { fail: "fails", pass: "⚠️ passes", "n/a": "n/a" };
  const BRANCH_CELL = { pass: "passes", fail: "❌ fails", unsatisfiable: "⏭️ not run" };
  const rows = acs.map((c) => {
    const r = norm[c.id];
    const cols = !r ? ["—", "—", "⬜ no run", "—", "—"]
      : [r.command ? tick(cell(tail(r.command))) : "—", BASE_CELL[r.before] ?? "—", BRANCH_CELL[r.after], cell(r.evidence) || "—", byOf(r)];
    return `| ${nb(c.id)} | ${(byCol ? cols : cols.slice(0, 4)).join(" | ")} |`;
  });
  const how = !recorded.length ? ""
    : byCol ? " `run` in Recorded by means `verify-comment.mjs --run` executed the command and read its exit code, `run-checks` is a `run-checks.mjs` status, and `hand` means the agent typed the result."
    : " `verify-comment.mjs --run` executed every command and read its exit code; none was typed by hand.";
  const report = [
    `## ${verdict} — ${green && headline ? headline : countHeadline}`,
    "",
    `${summary}${bullets.length ? "" : " **Nothing needs your attention.**"}`,
    "",
    ...(alert ? [...alert, ""] : []),
    "| | Promise | Proven |",
    "| :-: | :-- | :-- |",
    ...promiseRows,
    "",
    "<details><summary>Details</summary>",
    "",
    // Computed from `uiDiff`, never a constant: a diff with UI files took this path only on an explicit,
    // named skip, and the report says so instead of the untrue "No UI file in the diff" line.
    `**How I tested it.** ${uiDiff ? `This diff touches a UI file; browser verification did not run — ${skipReason}.` : "No UI file in the diff, so no browser or environment ran."} Each criterion is one command, run on the branch and again on the base with the branch's tests laid over it; a fail on the base shows the test catches the change.${how}`,
    "",
    ...(prefix ? ["```sh", `${prefix} <case>`, "```", ""] : []),
    `| AC | ${prefix ? "`<case>`" : "Command"} | Base (should fail) | Branch (should pass) | Evidence |${byCol ? " Recorded by |" : ""}`,
    `| :-- | :-- | :-- | :-- | :-- |${byCol ? " :-- |" : ""}`,
    ...rows,
    "",
    ...(bullets.length > 5 ? ["**Every open item**", ...bullets.map((b) => `- ${b}`), ""] : []),
    "Re-run: `/aw-verify run checks`",
    "",
    "</details>",
    "",
    `<sub>${head ? `\`${head.slice(0, 7)}\` · ` : ""}checks-only · ${failed.length + edgeFailed.length} ${failed.length + edgeFailed.length === 1 ? "finding" : "findings"} · updated ${updated}</sub>`,
  ].join("\n");
  return { intent: intentFromPlan(planMd, { statuses, proofs }), report, verdict };
}

// --run: execute each criterion's command instead of trusting a typed result. After runs at the checkout (the head);
// before runs in a detached worktree at merge-base(HEAD, base) with the branch's changed test files laid over it, so
// the new test meets the old code. Exit 0 → pass, anything else → fail; evidence is the output's last line that names
// no local path. Every run is `by: "run"`. `exec(cmd, cwd)` and `git(args, cwd)` are injectable for the self-test.
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rs)$|(^|\/)test_[^/]+\.py$/;
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
function shRun(cmd, cwd, timeoutMs = 600_000) {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return { code: r.status ?? 124, out: `${r.stdout || ""}\n${r.stderr || ""}` };
}
function gitRun(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${(r.stderr || "").trim()}`);
  return r.stdout.trim();
}
// The runner's summary line when it printed one (`Tests  1 failed | 45 passed`, `3 passed in 0.2s`), else the
// last line with a word in it; never a local path, a timing line, or a rule of box-drawing characters.
const COUNTS = /\b\d+\s+(?:passed|failed|failing|passing|errors?)\b/i;
const VERDICT = /^(?:ok|FAIL|PASS)\b/;
export function evidenceOf(out, code) {
  const lines = String(out).replace(ANSI, "").split("\n").map((l) => l.trim().replace(/\s+/g, " ")).filter((l) => /[A-Za-z0-9]/.test(l) && !localPathLine(l));
  const last = (re) => [...lines].reverse().find((l) => re.test(l));
  return (last(COUNTS) || last(VERDICT) || lines.filter((l) => !/^Duration\b/.test(l)).at(-1) || `exit ${code}`).slice(0, 120);
}
// Every node_modules under the checkout (not inside another one), so a JS base worktree can run its tests.
function linkDeps(from, to, exec) {
  const found = exec("find . -maxdepth 4 -name node_modules -prune", from).out.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("./"));
  for (const rel of found) {
    const parent = join(to, rel, "..");
    if (existsSync(parent) && !existsSync(join(to, rel))) symlinkSync(resolve(from, rel), join(to, rel));
  }
}
export function recordRuns(commands, { cwd = process.cwd(), base = null, testFiles = null, exec = shRun, git = gitRun } = {}) {
  const runs = {};
  for (const [id, cmd] of Object.entries(commands)) {
    const a = exec(cmd, cwd);
    runs[id] = { command: cmd, after: a.code === 0 ? "pass" : "fail", evidence: evidenceOf(a.out, a.code), by: "run" };
  }
  if (!base) return runs;
  const head = git(["rev-parse", "HEAD"], cwd);
  const mb = git(["merge-base", "HEAD", base], cwd);
  const files = testFiles ?? git(["diff", "--name-only", "--diff-filter=d", `${mb}..HEAD`], cwd).split("\n").filter((f) => f && TEST_FILE.test(f));
  const dir = mkdtempSync(join(tmpdir(), "aw-checks-base-"));
  try {
    git(["worktree", "add", "--detach", dir, mb], cwd);
    if (files.length) git(["checkout", head, "--", ...files], dir);
    linkDeps(cwd, dir, exec);
    for (const [id, cmd] of Object.entries(commands)) {
      const b = exec(cmd, dir);
      runs[id].before = b.code === 0 ? "pass" : "fail";
      runs[id].evidence = `base: ${evidenceOf(b.out, b.code)} → head: ${runs[id].evidence}`.slice(0, 200);
    }
  } finally {
    try { git(["worktree", "remove", "--force", dir], cwd); } catch { rmSync(dir, { recursive: true, force: true }); }
  }
  return runs;
}

// Regions in the existing body, in order. A body with the marker but no regions is a
// report written before regions existed: keep it as the aggregate region.
export function parseRegions(body) {
  const regions = new Map();
  if (!body || !body.startsWith(MARKER)) return regions;
  for (const s of SECTIONS) {
    const start = body.indexOf(open(s));
    const end = body.indexOf(close(s));
    if (start !== -1 && end > start) regions.set(s, body.slice(start + open(s).length, end).split("\n").filter((l) => !l.includes(STALE)).join("\n").trim());
  }
  if (regions.size === 0) {
    const legacy = body.slice(MARKER.length).split(`<!-- ${HISTORY} -->`)[0].trim();
    if (legacy) regions.set("aggregate", legacy);
  }
  const fs = body.indexOf(`<!-- ${FOOTER} -->`), fe = body.indexOf(`<!-- /${FOOTER} -->`);
  const footer = fs !== -1 && fe > fs ? body.slice(fs + FOOTER.length + 9, fe).trim() : "";
  if (footer && regions.has("aggregate") && metaLineOf(regions.get("aggregate")) === null) regions.set("aggregate", `${regions.get("aggregate")}\n\n${footer}`);
  return regions;
}

// The "Previous runs" entries in an existing body, newest first.
export function parseHistory(body) {
  const start = (body || "").indexOf(`<!-- ${HISTORY} -->`);
  const end = (body || "").indexOf(`<!-- /${HISTORY} -->`);
  if (start === -1 || end < start) return [];
  return body.slice(start, end).split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
}

// One history line for a region being replaced: its head SHA (the first backticked hex), the
// section, and its headline (the first non-empty line, Markdown heading and emphasis stripped).
export function historyEntry(section, region, date) {
  const sha = shaOf(region);
  const headline = headlineOf(region).replace(/^#+\s*/, "").replace(/\*\*/g, "").replace(/<[^>]+>/g, "")
    .replace(/`[0-9a-f]{7,40}`/g, "").replace(/(\s*·\s*)+/g, " · ").replace(/^ · | · $/g, "").trim();
  return [sha ? `\`${sha}\`` : null, section, headline, `replaced ${date}`].filter(Boolean).join(" · ");
}

export function splice(existing, section, content, { replaceAll = false, now = new Date(), head = null, where = "comment", merged = false, marks = null, cwd = process.cwd() } = {}) {
  if (!SECTIONS.includes(section)) throw new Error(`unknown section "${section}" (expected ${SECTIONS.join(", ")})`);
  if (marks) {
    const current = section === "intent" ? parseRegions(existing).get("intent") : null;
    if (!current) throw new Error("refused: --marks needs the intent section and an existing intent region");
    content = applyMarks(current, marks);
  }
  if (/verify:(report|section=|history|stale|notice|moved|footer)/.test(content)) throw new Error("refused: the region holds a verify marker of its own");
  const bad = localPathLine(content);
  if (bad) throw new Error(`refused: the region holds a local path a reviewer cannot open: ${bad.trim()}`);
  const hidden = section === "aggregate" ? hiddenMediaLine(content) : null;
  if (hidden) throw new Error(`refused: a screenshot or recording sits where a reviewer must click to see it: ${hidden}. Put recordings and screenshots in the media strip under the verdict (one recording, two thumbnails, the rest in one "+N more" fold) and have Details only name them`);
  // Media provenance (rules/pr-comment.md § Media provenance): a screenshot or recording with no
  // ` · AC-n · <sha>` in its own caption or alt text carries no record of when it was captured or
  // what it proves, so a later re-stamp of this same region (a new head, a rebase, a fix loop that
  // never re-probed this item) could never be told apart from a fresh capture. Refused the same way
  // a local path or a hidden screenshot is, so no caller can post one by skipping a step.
  const unproven = mediaItems(content).find((m) => !m.sha);
  if (unproven) throw new Error(`refused: ${unproven.path} has no " · AC-n · <sha>" provenance in its caption or alt text, recording which commit it was captured on and which criterion it proves (rules/pr-comment.md § Media provenance)`);
  if (section === "intent") {
    if (/<!--/.test(content)) throw new Error("refused: the intent region holds an HTML comment, which a reader cannot see");
    if (!/^\s*<details>\s*<summary>/.test(content)) throw new Error("refused: the intent region must open with a visible, collapsed <details><summary>");
    if (parseIntent(content).length === 0) throw new Error("refused: the intent region holds no criterion row (`| ⬜&nbsp;AC‑n | text | kind:target · … |`) or line (`- AC-n [surface:target] text`)");
  }
  const date = now.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  let fresh = normalize(content.replaceAll("{{UPDATED}}", date)).trim();
  // The aggregate is stored the way it is read back: its metadata line last.
  if (section === "aggregate") { const [rest, meta] = liftMeta(fresh); if (meta) fresh = `${rest}\n\n${meta}`; }
  const old = parseRegions(existing);
  if (section !== "intent") fresh = reconcileManualChecks(old.get(section) || "", fresh, { head, cwd });
  // A republished intent region (aw-verify's Step 6 writes the template's ⬜ lines every run) keeps the 🚀
  // deployment-verify put on a criterion: production confirmation outlives a re-publish of the text.
  if (section === "intent" && !marks && old.has("intent")) {
    const kept = Object.fromEntries(parseIntent(old.get("intent")).filter((c) => c.prod && parseIntent(fresh).some((n) => n.id === c.id && !n.prod)).map((c) => [c.id, { prod: true }]));
    if (Object.keys(kept).length) fresh = applyMarks(fresh, kept);
  }
  if (section === "intent" && merged && old.has("intent") && stripMarks(old.get("intent")) !== stripMarks(fresh)) throw new Error("refused: the PR is merged, so its criteria text is frozen (statuses and 🚀 may still change)");
  const regions = new Map(replaceAll ? [...old].filter(([s]) => s === "intent") : old);
  regions.set(section, fresh);
  const replaced = [...old].filter(([s, r]) => s !== "intent" && regions.get(s) !== r).map(([s, r]) => historyEntry(s, r, date));
  const history = [...replaced, ...parseHistory(existing)].slice(0, HISTORY_CAP);
  // A region on another commit than the PR head is older: fold it to one closed row, so a stale
  // ✅ never reads as the current verdict. Without a known head, the region just written is newest
  // (a late run on an older commit can then mislabel, which is why upsert passes the real head).
  const newest = head ? head.slice(0, 7) : section === "intent" ? null : shaOf(fresh);
  let footer = null;
  const parts = RENDER_ORDER.filter((s) => regions.has(s)).map((s) => {
    const full = regions.get(s);
    const stale = s !== "intent" && newest && shaOf(full) && shaOf(full) !== newest && (head || s !== section);
    let r = full;
    if (s === "aggregate") { const [rest, meta] = liftMeta(full); if (meta) { r = rest; footer = meta; } }
    // The aggregate is the report a reviewer reads: it never folds, because a PR holding only closed
    // sections shows no verdict. On an older commit it keeps its text and gains one visible line.
    if (stale && s === "aggregate") return `${open(s)}\n> ⚠️ Tested on \`${shaOf(full)}\`; the PR head is now \`${newest}\`. Check the open findings against the newer commits. ${STALE}\n\n${r}\n${close(s)}`;
    if (!stale) return `${open(s)}\n${r}\n${close(s)}`;
    // The wrapper lines carry STALE, so parseRegions drops them on the next read.
    const headline = headlineOf(r).replace(/^#+\s*/, "").replace(/<[^>]+>/g, "").replace(/`([^`]*)`/g, "<code>$1</code>");
    return `${open(s)}\n${STALE}<details><summary>Older run on <code>${shaOf(r)}</code>: ${headline}</summary>\n\n${r}\n\n</details>${STALE}\n${close(s)}`;
  });
  if (history.length) parts.push(`<!-- ${HISTORY} -->\n<details><summary>Previous runs (${history.length})</summary>\n\nEarlier full reports are in this ${where === "body" ? "description" : "comment"}'s edit history.\n\n${history.map((h) => `- ${h}`).join("\n")}\n\n</details>\n<!-- /${HISTORY} -->`);
  if (footer) parts.push(`<!-- ${FOOTER} -->\n${footer}\n<!-- /${FOOTER} -->`);
  return `${MARKER}\n\n${parts.join("\n\n")}\n`;
}

// Where the report sits in a PR body: both markers on lines of their own and outside a ``` or ~~~
// fence, so a description that quotes them holds no report. [start, end of the end marker], or null.
function locate(b) {
  let fence = null, start = -1, at = 0;
  for (const line of b.split("\n")) {
    const text = line.replace(/\r$/, "");
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(text);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !text.slice(f[0].length).trim()) fence = null; }
    else if (f) fence = f[1];
    else if (start < 0 && /^<!-- verify:report -->[ \t]*$/.test(text)) start = at;
    else if (start >= 0 && /^<!-- \/verify:report -->[ \t]*$/.test(text)) return [start, at + END.length];
    at += line.length + 1;
  }
  return null;
}

// The verify report inside a PR body, from its marker up to the end marker, or "" when it has none.
export function bodyBlock(prBody) {
  const b = prBody || "";
  const at = locate(b);
  return at ? b.slice(at[0], at[1] - END.length).trimEnd() + "\n" : "";
}

// The PR body with its report replaced by `block`, or appended after the author's text when it has
// none; every character outside the region is kept. An empty `block` removes the region.
export function withBlock(prBody, block) {
  const b = prBody || "";
  const wrapped = block ? `${block.trimEnd()}\n${END}` : "";
  const at = locate(b);
  if (at) return b.slice(0, at[0]) + wrapped + b.slice(at[1]);
  return `${b.trimEnd()}${b.trim() ? "\n\n" : ""}${wrapped}\n`;
}

// The one-line comment a run posts when it changes the verdict a reader saw last: the section's
// own previous verdict, else the comment's first region (a first `ui` run under a ✅ aggregate). Or null.
export function flipNotice(existing, section, written, url, head = null) {
  const now = parseRegions(written).get(section);
  if (head && shaOf(now ?? "") !== head.slice(0, 7)) return null;
  const prior = parseRegions(existing);
  const before = prior.get(section) ?? [...prior].find(([s]) => s !== "intent")?.[1];
  const was = before && verdictOf(before);
  const is = now && verdictOf(now);
  if (!was || !is || was === is) return null;
  return `${NOTICE}\nVerify re-ran on \`${shaOf(now) ?? "?"}\`: ${was} → ${is}. [See the report](${url})`;
}

// Every local image or recording a region names is uploaded to GitHub and replaced by its
// user-attachments URL, so a report never ships a path a reviewer cannot open. The endpoint is the one
// `gh pr edit --attach` calls (attach-media's rung 2). A file that is missing, over 10 MB or of an
// unknown type is left in place, and the local-path refusal then names it.
const MEDIA_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm" };
const MEDIA_REF = /(!\[[^\]]*\]\()([^)\s]+\.(?:png|jpe?g|gif|webp|svg|mp4|mov|webm))(\))|(^|\n)(\s*)((?:\.{0,2}\/|~\/|\/)?[^\s()<>`|]+\.(?:mp4|mov|webm))(?=\s*(?:\n|$))|(<(?:img|video)\b[^>]*\bsrc=")([^"]+\.(?:png|jpe?g|gif|webp|svg|mp4|mov|webm))(")/g;

// Media provenance (rules/pr-comment.md § Media provenance): every screenshot and recording in an
// `aggregate` or `ui` region carries, in the same human-visible text a reviewer already reads (an
// `<img>`'s `alt`, a markdown image's alt text, or a recording's caption line), a trailing
// ` · <AC-n[,AC-n…]> · <sha>` (and, optionally, ` · crit:<hash8>` from critHash, above) naming which
// commit it was captured on and which criterion it proves — visible with no click, so a reviewer
// sees it is current, and parsed by `mediaFreshnessProblems` below. A non-UI repo never has media
// in these regions, so the requirement never fires there.
export const MEDIA_PROVENANCE = / · ((?:AC|G)-\d+(?:,(?:AC|G)-\d+)*) · ([0-9a-f]{7,40})(?: · crit:([0-9a-f]{8}))?/;

// Every already-embedded media reference, unlike MEDIA_REF above: that one exists to find a *local
// path* worth uploading, so it requires a known file extension. Once uploaded, a GitHub asset URL
// commonly has none (`https://github.com/user-attachments/assets/<uuid>`), so provenance scanning
// (over a rendered region, local path or uploaded URL alike) needs its own, extension-agnostic match:
// an `<img>`/`<video>` tag's `src`, a markdown image's URL, or a bare recording line (one carrying
// `user-attachments/assets/` or a `.mp4`/`.mov`/`.webm` suffix, the same two signals `hiddenMediaLine`'s
// `MEDIA` constant uses to recognize a recording with no extension requirement).
const IMG_TAG = /<img\b[^>]*>/gi;
const VIDEO_TAG = /<video\b[^>]*>/gi;
const MD_IMAGE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
const BARE_RECORDING = /(^|\n)[ \t]*(https?:\/\/\S*(?:user-attachments\/assets\/\S*|\.(?:mp4|mov|webm)))[ \t]*(?=\n|$)/gi;

// Every media reference in `region`, with its provenance when the caption or alt text carries one
// (`sha`/`ac`/`crit` all null otherwise — the caller decides what an absent one means: `splice`
// refuses to write it, a reader of an older region treats it as unproven).
export function mediaItems(region) {
  const text = region || "";
  const items = [];
  const withProvenance = (path, index, caption) => {
    const p = caption.match(MEDIA_PROVENANCE);
    items.push({ path, index, caption, ac: p ? p[1].split(",") : null, sha: p ? p[2] : null, crit: p?.[3] ?? null });
  };
  const captionAbove = (index) => {
    const lines = text.slice(0, index).split("\n");
    let i = lines.length - 1;
    while (i >= 0 && lines[i].trim() === "") i--;
    return i >= 0 ? lines[i] : "";
  };
  for (const m of text.matchAll(MD_IMAGE)) withProvenance(m[2], m.index, m[1]);
  for (const m of text.matchAll(IMG_TAG)) {
    const src = m[0].match(/\bsrc="([^"]*)"/)?.[1];
    if (src) withProvenance(src, m.index, m[0].match(/\balt="([^"]*)"/)?.[1] ?? "");
  }
  for (const m of text.matchAll(VIDEO_TAG)) {
    const src = m[0].match(/\bsrc="([^"]*)"/)?.[1];
    if (src) withProvenance(src, m.index, captionAbove(m.index));
  }
  for (const m of text.matchAll(BARE_RECORDING)) withProvenance(m[2].trim(), m.index, captionAbove(m.index));
  return items.sort((a, b) => a.index - b.index);
}

// `<!-- media:unchanged-since=<sha> — <reason> -->` (rules/pr-comment.md § Media provenance,
// mirroring `atelier:no-flag`'s shape): the only recorded way a stale item passes the freshness
// gate without a fresh capture. Read from the whole PR body, anywhere, like `deployment-verify`'s
// markers; a justification is never enough on its own — `mediaFreshnessProblems` still requires it
// to name the exact sha the stale item was captured at.
const JUSTIFICATION = /<!-- media:unchanged-since=([0-9a-f]{7,40}) — ([^\n>]+?) -->/g;
export function mediaJustifications(prBody) {
  return [...(prBody || "").matchAll(JUSTIFICATION)].map((m) => ({ sha: m[1], reason: m[2].trim() })).filter((j) => j.reason);
}

// A host-agnostic last resort when the GitHub upload endpoint fails (it returns 404 for some hosting
// setups — see upload-ladder.md's rung 2 note): a shell command, named only by an env var the caller
// (never this script) sets from `~/.agents/aw/config.yml` → `media.upload_command` per `config.md` §
// Personal keys, mirroring how a telemetry endpoint is named. `{file}` and `{content_type}` are
// substituted; the command must print exactly one http(s) URL on its first stdout line, which this
// script treats the same as a GitHub asset URL. No destination is built in here: this repo is generic
// and used by many hosts, so the command is whatever the user's own infrastructure needs (an S3
// bucket, an internal artifact store, a working GHE upload) — never GitHub- or Amp-specific.
export async function uploadViaFallbackCommand(file, type, log) {
  const tpl = process.env.AW_MEDIA_UPLOAD_COMMAND;
  if (!tpl) return null;
  const cmd = tpl.replaceAll("{file}", file).replaceAll("{content_type}", type);
  const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) { log(`verify-comment: AW_MEDIA_UPLOAD_COMMAND exited ${r.status ?? r.signal}: ${(r.stderr || "").trim().slice(0, 200)}`); return null; }
  const url = (r.stdout || "").split("\n").map((l) => l.trim()).find((l) => /^https?:\/\//.test(l));
  if (!url) { log(`verify-comment: AW_MEDIA_UPLOAD_COMMAND printed no http(s) URL for ${file}`); return null; }
  return url;
}

export async function uploadMedia(content, { slug, baseDirs, log = (m) => console.error(m) }) {
  const found = new Set();
  for (const m of content.matchAll(MEDIA_REF)) { const path = m[2] ?? m[6] ?? m[8]; if (path && !/^https?:/.test(path)) found.add(path); }
  if (!found.size) return content;
  const { readFileSync: read, existsSync, statSync } = await import("node:fs");
  const { resolve: res, basename } = await import("node:path");
  const token = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || spawnSync("gh", ["auth", "token"], { encoding: "utf8" }).stdout || "").trim();
  const auth = token ? { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" } : null;
  if (!token) log("verify-comment: no GitHub token, so GitHub upload is skipped (AW_MEDIA_UPLOAD_COMMAND, when set, is still tried)");
  const repoId = auth ? (await (await fetch(`https://api.github.com/repos/${slug}`, { headers: auth })).json()).id : null;
  let out = content;
  for (const path of found) {
    const file = [path.replace(/^~\//, `${process.env.HOME}/`), ...baseDirs.map((d) => res(d, path))].find((f) => f.startsWith("/") ? existsSync(f) : false) || (existsSync(path) ? res(path) : null);
    const type = MEDIA_TYPES[path.split(".").pop().toLowerCase()];
    if (!file || !type) { log(`verify-comment: not uploaded (missing or unknown type): ${path}`); continue; }
    if (statSync(file).size > 10 * 1024 * 1024) { log(`verify-comment: not uploaded (over 10 MB): ${path}`); continue; }
    let url = null;
    if (auth) {
      const r = await fetch(`https://uploads.github.com/user-attachments/assets?name=${encodeURIComponent(basename(file))}&content_type=${encodeURIComponent(type)}&repository_id=${repoId}`, { method: "POST", headers: { ...auth, "Content-Type": "application/octet-stream" }, body: read(file) });
      url = r.ok ? (await r.json()).url : null;
      if (!url) {
        const extra = r.status === 404 ? " — upload endpoint unavailable on this host; never retried against another host" : "";
        log(`verify-comment: GitHub upload failed (${r.status}${extra}): ${path}`);
      }
    }
    if (!url) url = await uploadViaFallbackCommand(file, type, log);
    if (!url) { log(`verify-comment: not uploaded (every upload route failed or is unconfigured): ${path}`); continue; }
    out = out.replace(new RegExp(`(?<![\\w./-])${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g"), () => url);
    log(`verify-comment: uploaded ${basename(file)}`);
  }
  return out;
}

// A re-run replaces a region's text wholesale (splice above), so a superseded screenshot or
// recording is never still linked anywhere this script writes; these two helpers are the other
// half — an asset GitHub itself still hosts at its old URL once nothing references it.
const ASSET_URL = /https:\/\/github\.com\/user-attachments\/assets\/[A-Za-z0-9-]+/g;
export function orphanedAssets(before, after) {
  const now = new Set((after || "").match(ASSET_URL) || []);
  return [...new Set((before || "").match(ASSET_URL) || [])].filter((u) => !now.has(u));
}

// GitHub's REST API has no endpoint that deletes a `user-attachments` asset, so a dropped upload
// is only ever orphaned here — unreferenced in every region, visible to nobody who did not keep the
// URL — never actually removed; the log line says exactly that instead of implying it is gone.
// `media.delete_command` (config.md § Personal keys, mirroring `media.upload_command`) is the only
// way a run deletes one for real: a host-agnostic command the caller exports as
// `AW_MEDIA_DELETE_COMMAND`, for repos whose own upload host supports deletion.
export function unpublishOrphaned(urls, log = (m) => console.error(m)) {
  if (!urls.length) return;
  const cmd = process.env.AW_MEDIA_DELETE_COMMAND;
  if (!cmd) { log(`verify-comment: ${urls.length} superseded upload${urls.length === 1 ? "" : "s"} dropped from every region, still reachable on GitHub by direct link (it has no delete API; set media.delete_command for a host that supports one): ${urls.slice(0, 3).join(", ")}${urls.length > 3 ? ", …" : ""}`); return; }
  for (const url of urls) {
    const r = spawnSync("sh", ["-c", cmd.replaceAll("{url}", url)], { encoding: "utf8", timeout: 120_000 });
    if (r.status !== 0) log(`verify-comment: AW_MEDIA_DELETE_COMMAND exited ${r.status ?? r.signal} for ${url}: ${(r.stderr || "").trim().slice(0, 200)}`);
  }
}

function gh(args, input) {
  const r = spawnSync("gh", args, { encoding: "utf8", input });
  if (r.status !== 0) throw Object.assign(new Error((r.stderr || r.stdout || "gh failed").trim()), { code: 2 });
  return r.stdout.trim();
}

// `--media-fresh`'s real `diffFiles`: the changed paths between two commits, from a checkout at
// `repoDir`. `mediaFreshnessProblems` takes this as a plain function so its own tests inject a fake
// one and need no real git history.
function gitDiffFiles(repoDir) {
  return (sha, head) => {
    const r = spawnSync("git", ["diff", "--name-only", `${sha}...${head}`], { cwd: repoDir, encoding: "utf8" });
    if (r.status !== 0) throw new Error((r.stderr || r.stdout || "git diff failed").trim().split("\n")[0]);
    return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  };
}

// `is-ui-diff.mjs`'s path, the way atelier's merge-gate.mjs finds it: a sibling `testing/ui-verify`
// skill directory, an env var override, or an installed `~/.claude/skills` copy. aw-verify reuses
// this one classifier instead of guessing its own list of UI file extensions and directories.
function isUiDiffScript() {
  const here = dirname(fileURLToPath(import.meta.url)); // .../skills/testing/aw-verify/scripts
  const candidates = [process.env.UI_VERIFY_DIR, join(here, "..", "..", "ui-verify"), join(homedir(), ".claude", "skills", "ui-verify")].filter(Boolean);
  const hit = candidates.find((d) => existsSync(join(d, "SKILL.md")));
  if (!hit) throw new Error(`cannot find the ui-verify skill (set UI_VERIFY_DIR, tried ${candidates.join(", ")})`);
  return join(hit, "scripts", "is-ui-diff.mjs");
}

// On the viewer's own PR (or a PR whose body already holds the report), write the report into the
// PR body. Otherwise edit the PR's newest verify comment, whoever wrote it, else post a new one: one
// PR, one report, even when the same person runs verify from Agent0 (a bot account) and from a local
// session (their own). The replaced run stays in the history region. A comment the token may not
// edit (HTTP 403 / 404) gets a new comment instead. `run` is injectable for --self-test.
export function upsert({ pr, repo, section, content, replaceAll, to = "auto", marks = null }, run = gh) {
  if (!["auto", "body", "comment"].includes(to)) throw new Error(`unknown --to "${to}" (expected auto, body, comment)`);
  const prNumber = String(pr).match(/(\d+)\/?$/)?.[1];
  if (!prNumber) throw new Error(`cannot read a PR number from "${pr}"`);
  const slug = repo || String(pr).match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1]
    || run(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
  let me = "";
  try { me = normLogin(run(["api", "graphql", "-f", "query={ viewer { login } }", "--jq", ".data.viewer.login"])); } catch { me = ""; }
  const found = run(["api", `repos/${slug}/issues/${prNumber}/comments`, "--paginate", "--jq",
    `.[] | select(.body | startswith("${MARKER}")) | [.id, .created_at, .author_association, .user.type, .user.login, (.body | @base64)] | @tsv`])
    .split("\n").filter(Boolean).map((l) => l.split("\t"))
    // Only a comment someone with access to the repo wrote, an app, or the viewer (a fork author
    // re-running on their own PR): a drive-by commenter's fake ✅ must never become the verify comment.
    .filter(([, , assoc, type, login]) => TRUSTED.includes(assoc) || type === "Bot" || (me && normLogin(login) === me))
    .sort(([ia, ta], [ib, tb]) => (tb > ta ? 1 : tb < ta ? -1 : Number(ib) - Number(ia)));
  let head = null, author = "", prUrl = "", prBody = null, trustedAuthor = false, merged = false;
  try {
    const [h, a, u, b64, assoc, type, mergedAt] = run(["api", `repos/${slug}/pulls/${prNumber}`, "--jq", `[.head.sha, .user.login, .html_url, (.body // "" | @base64), .author_association, .user.type, .merged_at] | @tsv`]).split("\t");
    head = h || null; author = a || ""; prUrl = u || ""; merged = Boolean(mergedAt);
    prBody = b64 === undefined ? null : Buffer.from(b64, "base64").toString("utf8");
    trustedAuthor = TRUSTED.includes(assoc) || type === "Bot";
  } catch { head = null; }
  const own = Boolean(me) && normLogin(author) === me;
  // The PR author writes the description, so a report already in it counts only under the same
  // trust rule the comment path applies: a fork author's planted ✅ is never adopted.
  const bodyReport = prBody !== null && (own || trustedAuthor) ? bodyBlock(prBody) : "";
  const toBody = to === "body" || (to === "auto" && prBody !== null && (own || bodyReport !== ""));
  let overLimit = false;
  if (toBody) {
    const url = writeBody({ slug, prNumber, prUrl, prBody, bodyReport, found, section, content, replaceAll, head, merged, marks }, run);
    if (url && url !== OVER_LIMIT) return url;
    overLimit = url === OVER_LIMIT;
  }
  // Past the limit the comment starts from the body's report; the body drops its copy only once the
  // comment holds it, so a failed comment write never leaves the PR with no report.
  const dropBodyCopy = (url) => {
    if (overLimit && bodyReport) {
      try { run(["api", "-X", "PATCH", `repos/${slug}/pulls/${prNumber}`, "--input", "-", "--jq", ".html_url"], JSON.stringify({ body: withBlock(prBody, "").trimEnd() + "\n" })); }
      catch (e) { console.error(`verify-comment: the old report was not removed from the PR body: ${e.message}`); }
    }
    return url;
  };
  let existing = bodyReport;
  if (found.length) {
    const [id, , , , , b64] = found[0];
    existing = bodyReport || Buffer.from(b64, "base64").toString("utf8");
    const body = splice(existing, section, content, { replaceAll, head, merged, marks });
    try {
      const url = run(["api", "-X", "PATCH", `repos/${slug}/issues/comments/${id}`, "--input", "-", "--jq", ".html_url"], JSON.stringify({ body }));
      unpublishOrphaned(orphanedAssets(existing, body));
      const notice = flipNotice(existing, section, body, url, head);
      if (notice) {
        try { run(["api", "-X", "POST", `repos/${slug}/issues/${prNumber}/comments`, "--input", "-", "--jq", ".html_url"], JSON.stringify({ body: notice })); }
        catch (e) { console.error(`verify-comment: verdict-change notice not posted: ${e.message}`); }
      }
      return dropBodyCopy(url);
    } catch (e) {
      if (!/HTTP 40[34]/.test(e.message)) throw e;
    }
  }
  // A comment we may not edit hands its regions and history to the new one.
  const body = splice(existing, section, content, { replaceAll, head, merged, marks });
  const posted = dropBodyCopy(run(["api", "-X", "POST", `repos/${slug}/issues/${prNumber}/comments`, "--input", "-", "--jq", ".html_url"], JSON.stringify({ body })));
  unpublishOrphaned(orphanedAssets(existing, body));
  return posted;
}

// Write the report into the PR body; OVER_LIMIT or null when the comment must take it instead (the
// body would pass GitHub's limit, or the token may not edit it). An own PR's verify comment is migrated: its regions
// seed the body once, and the comment becomes a pointer so the PR shows one report.
function writeBody({ slug, prNumber, prUrl, prBody, bodyReport, found, section, content, replaceAll, head, merged, marks }, run) {
  if (prBody === null) throw Object.assign(new Error("cannot read the PR body for --to body"), { code: 2 });
  const seed = !bodyReport && found.length ? found[0] : null;
  const existing = bodyReport || (seed ? Buffer.from(seed[5], "base64").toString("utf8") : "");
  const block = splice(existing, section, content, { replaceAll, head, where: "body", merged, marks });
  const next = withBlock(prBody, block);
  if (next.length > BODY_LIMIT) {
    console.error(`verify-comment: the PR body would pass GitHub's ${BODY_LIMIT}-character limit; writing the comment instead`);
    return OVER_LIMIT;
  }
  let url;
  try {
    url = run(["api", "-X", "PATCH", `repos/${slug}/pulls/${prNumber}`, "--input", "-", "--jq", ".html_url"], JSON.stringify({ body: next })) || prUrl;
  } catch (e) {
    if (!/HTTP 40[34]/.test(e.message)) throw e;
    console.error("verify-comment: the PR body edit is refused; writing the comment instead");
    return null;
  }
  unpublishOrphaned(orphanedAssets(existing, block));
  if (seed) {
    const pointer = `${MOVED}\nThe verify report moved to the [PR description](${url}).`;
    try { run(["api", "-X", "PATCH", `repos/${slug}/issues/comments/${seed[0]}`, "--input", "-", "--jq", ".html_url"], JSON.stringify({ body: pointer })); }
    catch (e) { console.error(`verify-comment: the old verify comment was not turned into a pointer: ${e.message}`); }
  }
  const notice = flipNotice(existing, section, block, url, head);
  if (notice) {
    try { run(["api", "-X", "POST", `repos/${slug}/issues/${prNumber}/comments`, "--input", "-", "--jq", ".html_url"], JSON.stringify({ body: notice })); }
    catch (e) { console.error(`verify-comment: verdict-change notice not posted: ${e.message}`); }
  }
  return url;
}

// The completeness gate a run ends with: what is missing from the PR's report, as one line each (empty = complete).
// `prBody` is the PR description, `comments` the verify comment bodies (newest first); `ui` is true for a UI diff.
const VERDICT_HEADLINE = /^##\s+(?:✅ Verified|⚠️ Verified with open items|❌ Not verified|⛔ Blocked) — \S/;
export function checkReport(prBody, comments = [], { ui = false } = {}) {
  const source = bodyBlock(prBody) || comments.find((c) => c.startsWith(MARKER)) || "";
  const regions = parseRegions(source);
  const intent = regions.get("intent");
  const problems = checkCompleteness(intent ? parseIntent(intent) : null, regions.get("aggregate") || null, {
    noIntent: "no intent region: publish the criteria (intent.md § Step 6)",
    noReport: "no aggregate region: post the report (report.md)",
    setMarks: "set them with --marks",
  });
  if (ui && !/<!-- (?:ui-verify:v2|ui-verify:v1|preview-spec:v1) -->/.test(prBody || "")) problems.push("no ui-verify spec block in the PR description (ui-verify author, or lift specs.md)");
  return problems;
}

// The merge's question, stricter than a complete report: every AC holds. A complete report can still say
// `❌ Not verified` or `⛔ Blocked`, which `--check` accepts (the run finished) and a merge must not.
// With `head` (the PR's live head), a report run on another commit is not proof of this one.
export function provenProblems(prBody, comments = [], { head = null } = {}) {
  const regions = parseRegions(bodyBlock(prBody) || comments.find((c) => c.startsWith(MARKER)) || "");
  const failed = parseIntent(regions.get("intent") || "").filter((c) => c.id.startsWith("AC-") && c.status === "❌").map((c) => c.id);
  const first = (regions.get("aggregate") || "").split("\n").find((l) => l.trim()) || "";
  const problems = [];
  if (failed.length) problems.push(`criteria failed their proof: ${failed.join(", ")}`);
  if (/^##\s+(?:❌|⛔)/.test(first)) problems.push(`the verdict is "${first.replace(/^##\s+/, "").slice(0, 60)}"; a merge needs ✅ Verified or ⚠️ Verified with open items`);
  if (head && head.length >= 7 && regions.get("aggregate")) {
    const sha = shaOf(regions.get("aggregate"));
    if (!sha) problems.push("the report names no commit, so it cannot be tied to the PR head: re-run the proof");
    else if (sha !== head.slice(0, 7)) problems.push(`the report was run on ${sha}; the PR head is ${head.slice(0, 7)}: re-run the proof on the head`);
  }
  return problems;
}

// `--browser`: the PR holds a browser run on the preview for its head, not only recorded test runs. A path
// rule (verify-env.mjs) that says `env: preview` needs this; a checks-only or local report does not satisfy it.
export function browserProblems(prBody, comments = [], { head = null } = {}) {
  const agg = parseRegions(bodyBlock(prBody) || comments.find((c) => c.startsWith(MARKER)) || "").get("aggregate");
  if (!agg) return ["no browser report: run aw-verify run preview <pr-url>"];
  const sub = (metaLineOf(agg) ?? agg.split("\n").find((l) => l.includes("<sub>")) ?? "").replace(/<\/?sub>/g, "");
  const env = sub.split(" · ").map((f) => f.trim()).find((f) => !HEX.test(f)) || "";
  if (env !== "preview") return [`no browser report on the preview: the report ran ${env || "with no environment named"}; run aw-verify run preview <pr-url>`];
  const sha = shaOf(agg);
  if (head && head.length >= 7 && sha !== head.slice(0, 7)) return [`the browser report ran on ${sha ?? "no named commit"}; the PR head is ${head.slice(0, 7)}: run aw-verify run preview <pr-url>`];
  return [];
}

// `--media-fresh`: every screenshot and recording in `aggregate`/`ui` is still proof of the PR's
// live head, not just re-stamped onto it (the gap this closes: `provenProblems`/`browserProblems`
// above only check the region's own single sha, which `upsert` always advances to the live head on
// every write, whether or not anything was recaptured — see references/design.md § Media provenance).
// An item whose own sha already equals the head is fresh by definition and never checked further.
// For an older item: a changed criterion's text (`crit` mismatch) always fails, with no override —
// rewording what a screenshot must show is a decision about the spec, not about the diff, so only a
// fresh capture answers it. Otherwise, `diffFiles(itemSha, head)` plus `classify(files)` (real git
// and `is-ui-diff.mjs` in the CLI, both injectable in tests) decide: no UI file touched → the old
// media still proves it; a UI file touched → fails unless a
// `<!-- media:unchanged-since=<itemSha> — <reason> -->` justification names that exact sha (never a
// looser or newer one — the gate does not trust an unrelated or blanket justification). With no
// `diffFiles`/`classify` at all (no checkout to diff against, or the classifier failed to load) a
// stale item fails too: "cannot tell" is not proof, and `--repo-dir` or a justification are both one
// flag away.
export function mediaFreshnessProblems(prBody, comments = [], { head = null, diffFiles = null, classify = null } = {}) {
  if (!head) return [];
  const regions = parseRegions(bodyBlock(prBody) || comments.find((c) => c.startsWith(MARKER)) || "");
  const intentRows = parseIntent(regions.get("intent") || "");
  const justifications = mediaJustifications(prBody);
  const head7 = head.slice(0, 7);
  const problems = [];
  for (const section of ["aggregate", "ui"]) {
    const region = regions.get(section);
    if (!region) continue;
    for (const item of mediaItems(region)) {
      if (!item.sha || item.sha.slice(0, 7) === head7) continue;
      const changedCrit = item.crit && item.ac?.find((id) => {
        const row = intentRows.find((c) => c.id === id);
        return row && critHash(row.text) !== item.crit;
      });
      if (changedCrit) { problems.push(`${section}: ${item.path} was captured at \`${item.sha}\` but ${changedCrit}'s criterion text has changed since — recapture it`); continue; }
      // diffFiles and classify travel together: an unclassified diff is no safer to trust than
      // none at all (a naive "any file changed" guess would pass a non-UI refactor and fail a
      // one-line comment edit alike), so either missing fails the same way.
      if (!diffFiles || !classify) { problems.push(`${section}: ${item.path} was captured at \`${item.sha}\`, older than the head \`${head7}\`, with no checkout to confirm the UI is unchanged since then — pass --repo-dir, or record <!-- media:unchanged-since=${item.sha} — <why> -->`); continue; }
      let files;
      try { files = diffFiles(item.sha, head); } catch (e) { problems.push(`${section}: could not diff \`${item.sha}\`..\`${head7}\` to check ${item.path} is still fresh: ${e.message}`); continue; }
      if (!classify(files).isUI) continue;
      const covers = justifications.some((j) => j.sha.slice(0, 7) === item.sha.slice(0, 7));
      if (!covers) problems.push(`${section}: ${item.path} was captured at \`${item.sha}\`, older than the head \`${head7}\`, and the diff since then touches a UI file — recapture it, or record <!-- media:unchanged-since=${item.sha} — <why> --> once you have confirmed nothing visual changed`);
    }
  }
  return problems;
}

// The rules both gates share. `rows` are the parsed criteria (null: none published), `report` the rendered
// report (null: none). Every AC has a final status and a proof kind; a `ui:` AC is never ⏭️ under a ✅ verdict
// (a criterion with no UI path is tagged api:, worker:, or check, never ui:); the report opens with a
// verdict headline and keeps a closed Details block. `unmarked: "open"` counts an AC with no mark as not run.
function checkCompleteness(rows, report, { noIntent, noReport, setMarks, unmarked = "ignore" }) {
  const problems = [];
  const acs = (rows || []).filter((c) => c.id.startsWith("AC-"));
  if (!rows) problems.push(noIntent);
  else {
    const open = acs.filter((c) => c.status === "⬜" || (unmarked === "open" && !c.status)).map((c) => c.id);
    if (open.length) problems.push(`criteria still ⬜ after the run: ${open.join(", ")} (${setMarks})`);
    const noProof = acs.filter((c) => !c.kind).map((c) => c.id);
    if (noProof.length) problems.push(`criteria without a proof cell: ${noProof.join(", ")}`);
  }
  if (report === null) { problems.push(noReport); return problems; }
  const first = report.split("\n").find((l) => l.trim()) || "";
  if (!VERDICT_HEADLINE.test(first)) problems.push(`the report must open with "## <✅ Verified | ⚠️ Verified with open items | ❌ Not verified | ⛔ Blocked> — <headline>" (report.md.template), not "${first.slice(0, 60)}"`);
  if (!visibleBody(report)) problems.push("the report shows only its headline and collapsed blocks; put the summary, what needs a human and the findings in the open above Details");
  if (!/<details>\s*<summary>Details<\/summary>/.test(report)) problems.push('the report has no closed <details><summary>Details</summary> block (report.md.template)');
  const uiSkipped = acs.filter((c) => c.kind === "ui" && c.status === "⏭️").map((c) => c.id);
  if (/^##\s+✅/.test(first) && uiSkipped.length) problems.push(`ui: criteria not verified on their target under a ✅ verdict: ${uiSkipped.join(", ")} — a ui: criterion proved only by tests caps the run at ⚠️ (report.md § Tests-only criteria)`);
  return problems;
}

// The gate for a run with no PR yet, over its run directory (`.agent/<branch>/verify/`): `intent.md` (its AC lines in
// the LOCAL_CRITERION grammar, marked with --marks --local), `report.md`, and with `ui` the brief's `specs.md` one
// level up. Every line LOCAL_AC finds is counted: one with no [kind:target] tag is a problem, never skipped.
export function checkLocal({ intent = null, report = null, specs = false } = {}, { ui = false } = {}) {
  const rows = intent === null ? null : parseIntent(intent, { local: true });
  const problems = checkCompleteness(rows, report, {
    noIntent: "no intent.md in the run directory: write it first (intent.md)",
    noReport: "no report.md in the run directory: render it (report.md)",
    setMarks: "set them with --marks --local",
    unmarked: "open",
  });
  if (rows) {
    // Line by line, so an unparsed line is reported even when another line already uses its ID.
    const untagged = [...new Set(intent.split("\n").filter((l) => !criterionOf(l, { local: true })).flatMap((l) => [...l.matchAll(LOCAL_AC)].map((m) => m[1].replace("\u2011", "-"))))];
    if (untagged.length) problems.push(`criteria without a [kind:target] tag, or not in the \`- <mark> AC-n [kind:target] text\` form, in intent.md: ${untagged.join(", ")} (intent.md § Step 3)`);
    if (!rows.some((c) => c.id.startsWith("AC-")) && !untagged.length) problems.push("intent.md lists no criterion (`- AC-n [kind:target] text`)");
  }
  if (ui && !specs) problems.push("no specs.md beside the run directory for a UI diff: write .agent/<branch>/specs.md in aw-verify's Intent step (intent.md § Step 4), or keep the one /aw wrote");
  return problems;
}

function selfTest() {
  let n = 0;
  const assert = (ok, msg) => { n++; if (!ok) { console.error(`self-test FAIL: ${msg}`); process.exit(1); } };
  const url = "https://github.com/user-attachments/assets/aaaa";
  {
    const intentOk = "<details><summary>📋 Acceptance criteria — 1 criterion</summary>\n\n| | Criterion | Proof |\n| :-- | :-- | :-- |\n| ✅&nbsp;AC‑1 | does x | ui:/x · browser |\n\n</details>";
    const aggOk = "## ✅ Verified — does x\n\nThe checkout flow works end to end on the preview.\n\n<details><summary>Details</summary>\n\nmore\n\n</details>";
    const full = withBlock("text", splice(splice("", "intent", intentOk), "aggregate", aggOk));
    const spec = "<!-- ui-verify:v2 -->\n<details><summary>s</summary>\n</details>\n<!-- /ui-verify:v2 -->\n";
    assert(checkReport(full + spec, [], { ui: true }).length === 0, "a complete report passes the gate");
    assert(checkReport(full, [], { ui: true }).some((p) => p.includes("ui-verify spec")), "a UI diff with no spec block fails the gate");
    assert(checkReport(withBlock("t", splice("", "aggregate", aggOk))).some((p) => p.includes("no intent region")), "no intent region fails the gate");
    assert(checkReport(withBlock("t", splice(splice("", "intent", intentOk.replace("✅&nbsp;AC", "⬜&nbsp;AC")), "aggregate", aggOk))).some((p) => p.includes("still ⬜")), "a criterion left ⬜ fails the gate");
    assert(checkReport(withBlock("t", splice(splice("", "intent", intentOk), "aggregate", aggOk.replace("✅ Verified — does x", "Verdict: verified")))).some((p) => p.includes("must open with")), "a free-text verdict fails the gate");
    assert(checkReport(withBlock("t", splice(splice("", "intent", intentOk), "aggregate", "## ✅ Verified — x\n\nno details"))).some((p) => p.includes("Details")), "a report with no Details block fails the gate");
  }
  assert(hiddenMediaLine(`## ✅ x\n\nWhat I checked\n\n${url}.mp4\n\n<details><summary>✅ row</summary>\n\nnamed only\n\n</details>`) === null, "media in the strip before the rows is allowed");
  assert(hiddenMediaLine(`strip\n\n<details><summary>+1 more recording</summary>\n\n${url}.mp4\n\n</details>`) === null, "media in the +N more fold is allowed");
  assert(hiddenMediaLine(`<details><summary>✅ row</summary>\n\n${url}.mp4\n\n</details>`) !== null, "a recording inside a check row is refused");
  assert(hiddenMediaLine(`<details><summary>✅ row</summary>\n\n<img src="x" width="420">\n\n</details>`) !== null, "a screenshot inside a check row is refused");
  assert(hiddenMediaLine(`<details><summary>✅ row</summary>\n\nok\n\n</details>\n\n${url}.mp4`) !== null, "media after the first row means the strip is empty");
  assert(hiddenMediaLine(`<details><summary>Details</summary>\n\n<picture>\n  <source srcset="${url}">\n  <img alt="map" src="${url}">\n</picture>\n\n</details>`) === null, "an impact-map <picture> block in Details is allowed");
  assert(hiddenMediaLine(`<details>\n<summary>✅ row</summary>\n\n${url}.mp4\n\n</details>`) !== null, "a row with <summary> on its own line still refuses media");
  assert(hiddenMediaLine(`<details><summary>✅ row ${url}.mp4</summary>\n\nok\n\n</details>`) !== null, "media on the summary line is refused");
  let hiddenRefused = false; try { splice("", "aggregate", `<details><summary>✅ row</summary>\n\n${url}.mp4\n\n</details>`); } catch { hiddenRefused = true; }
  assert(hiddenRefused, "splice refuses hidden media in the aggregate region");
  // --fold-check: the whole-body assertion ported from pr-screenshot's PR #18687 incident guard.
  assert(foldCheck(`Some intro.\n\n![shot](${url}.png)\n\nMore text.`).ok, "a visible image above any fold passes");
  assert(foldCheck("No media in this body at all, just prose.").ok, "a body with no media at all passes (nothing to hide)");
  assert(!foldCheck(`<details><summary>Details</summary>\n\n![shot](${url}.png)\n\n</details>`).ok, "every image folded inside a plain Details block fails — the #18687 incident shape");
  assert(foldCheck(`![shot](${url}.png)\n\n<details><summary>+2 more screenshots</summary>\n\n![s2](${url}.png)\n\n</details>`).ok, "a visible first screenshot plus the rest under a +N more fold passes");
  // --fold-check, scoped to aw-verify's own non-"intent" regions (#31209): an author's collapsed
  // notes and a spec block another tool wrote, both sitting before the verify:report marker, and
  // the intent region's own table (by design always collapsed — splice() requires it), must never
  // flip "a fold was already seen" for media the aggregate region shows in the open; the same
  // aggregate media, moved inside a plain <details> in its own region, must still fail.
  const authorNotesBeforeReport = `Some feature notes.\n\n<details><summary>Details</summary>\n\nimplementation notes, no media here\n\n</details>\n\n<!-- ui-verify:v2 -->\n<details>\n<summary>🧪 UI verification spec</summary>\n\nSpec text, no media here either\n\n</details>\n<!-- /ui-verify:v2 -->\n\n`;
  const intentRegionFixture = `<!-- verify:section=intent -->\n<details><summary>📋 Acceptance criteria — 1 criterion</summary>\n\n- AC-1 [ui:/x] does a thing\n\n</details>\n<!-- /verify:section=intent -->`;
  const aggregateRegionFixture = (media) => `<!-- verify:section=aggregate -->\n## ✅ Verified — x\n\n${media}\n\n<details><summary>Details</summary>\n\nmore\n\n</details>\n<!-- /verify:section=aggregate -->`;
  const reportBodyFixture = (aggMedia) => `${authorNotesBeforeReport}${MARKER}\n\n${intentRegionFixture}\n\n${aggregateRegionFixture(aggMedia)}\n${END}`;
  assert(foldCheck(reportBodyFixture(`${url}.mp4`)).ok, "an author's collapsed notes, a spec block, and the always-collapsed intent table before the report never hide the aggregate's own visible media — the #31209 false positive");
  assert(!foldCheck(reportBodyFixture(`<details><summary>Details</summary>\n\n${url}.mp4\n\n</details>`)).ok, "media folded inside a plain <details> in the report's own aggregate region still fails");
  const one = splice("", "ui", "UI v1");
  assert(one.startsWith(MARKER), "a new body starts with the marker");
  assert(parseRegions(one).get("ui") === "UI v1", "a new region round-trips");
  const two = splice(one, "telemetry", "TEL v1");
  assert(parseRegions(two).get("ui") === "UI v1" && parseRegions(two).get("telemetry") === "TEL v1", "a second region keeps the first");
  const three = splice(two, "ui", "UI v2");
  assert(parseRegions(three).get("ui") === "UI v2" && parseRegions(three).get("telemetry") === "TEL v1", "a re-run replaces only its own region");
  assert((three.match(/<!-- verify:section=ui -->/g) || []).length === 1, "a region appears once");
  const agg = splice(three, "aggregate", "AGG", { replaceAll: true });
  assert([...parseRegions(agg).keys()].join() === "aggregate", "the aggregate rewrite drops the other regions");
  const after = splice(agg, "ui", "UI v3");
  assert(parseRegions(after).get("aggregate") === "AGG" && after.indexOf("verify:section=aggregate") < after.indexOf("verify:section=ui"), "a standalone run after an aggregate keeps it first");
  const legacy = splice(`${MARKER}\n## Verify (local) — ✅ verified\n\nold table`, "ui", "UI");
  assert(parseRegions(legacy).get("aggregate")?.includes("old table"), "a legacy report survives as the aggregate region");
  for (const p of ["see .agent/feat-x/verify/report.md", "![S-1](/Users/me/shot.png)", "`/tmp/run/video.webm`",
    "./.agent/feat/verify/report.md", "file:///Users/me/a.png", "log at /home/ci/app.log",
    "saved to ~/Desktop/shot.png", "see /root/run/video.webm"]) {
    let threw = false; try { splice("", "ui", p); } catch { threw = true; }
    assert(threw, `a local path is refused: ${p}`);
  }
  let nested = false; try { splice("", "ui", `${open("telemetry")}\nx`); } catch { nested = true; }
  assert(nested, "a region that carries a marker is refused");
  let threw = false; try { splice("", "bogus", "x"); } catch { threw = true; }
  assert(threw, "an unknown section is refused");
  for (const ok of ["![S-1](https://github.com/user-attachments/assets/abc)", "GET /home/feed 200",
    "PUT /private/settings → 403", "POST /api/views 201 (84 ms)", "/Users/{id}/settings → 200",
    "GET /home/hero.png → 200", "PUT /home/settings.json → 200", "DELETE /tmp/cache 204"]) {
    assert(!localPathLine(ok), `a URL or HTTP route is allowed: ${ok}`);
  }
  // History: a replaced region leaves one line (sha · section · headline), newest first, capped.
  const t = new Date("2026-03-01T10:00:00Z");
  const r1 = splice("", "aggregate", "## ✅ Verified — saves work\n\n<sub>`abc1234` · preview</sub>", { now: t });
  assert(parseHistory(r1).length === 0 && !r1.includes("Previous runs"), "a first run has no history");
  const r2 = splice(r1, "aggregate", "## ❌ Not verified — save fails\n\n<sub>`def5678` · preview</sub>", { replaceAll: true, now: t });
  assert(parseHistory(r2)[0] === "`abc1234` · aggregate · ✅ Verified — saves work · replaced 2026-03-01 10:00 UTC", `a replaced run is recorded: ${parseHistory(r2)[0]}`);
  assert(parseRegions(r2).get("aggregate").includes("def5678") && !parseRegions(r2).get("aggregate").includes("abc1234"), "the history never leaks into a region");
  const r3 = splice(splice(r2, "ui", "**ui-verify** · head `1111111`", { now: t }), "aggregate", "## ✅ again `2222222`", { replaceAll: true, now: t });
  const h3 = parseHistory(r3);
  assert(h3.length === 3 && h3[0].includes("aggregate") && h3.some((h) => h.includes("ui ·")) && h3[2].includes("abc1234"), "a replace-all records every dropped region, newest first");
  const legacyHead = splice(`${MARKER}\n\n${open("aggregate")}\n### aw-verify · preview · \`076fafc348\` · ✅ verified\n${close("aggregate")}`, "aggregate", "x", { now: t });
  assert(parseHistory(legacyHead)[0] === "`076fafc` · aggregate · aw-verify · preview · ✅ verified · replaced 2026-03-01 10:00 UTC", `a SHA in the old headline is not repeated: ${parseHistory(legacyHead)[0]}`);
  assert(splice(r3, "aggregate", "## ✅ again `2222222`", { replaceAll: true }) .includes("Previous runs (3)"), "an unchanged region adds no history line");
  let body = r1;
  for (let i = 0; i < 14; i++) body = splice(body, "aggregate", `## run ${i} \`${String(i).padStart(7, "0")}\``, { now: t });
  assert(parseHistory(body).length === 10, "history is capped at 10");
  let hist = false; try { splice("", "ui", "<!-- verify:history -->"); } catch { hist = true; }
  assert(hist, "a region that carries the history marker is refused");
  assert(r2.startsWith(`${MARKER}\n\n<!-- verify:section=aggregate -->`), "the comment opens straight into the first region: no generic header");
  // Blank lines inside <details>, the {{UPDATED}} stamp, stale marks, and the verdict-change notice.
  const tight = parseRegions(splice("", "ui", "<details><summary>✅ x</summary>\nbody\n</details>\n<details><summary>y</summary>\n\nok\n\n</details>")).get("ui");
  assert(tight === "<details><summary>✅ x</summary>\n\nbody\n\n</details>\n<details><summary>y</summary>\n\nok\n\n</details>", `blank lines are added inside <details>, and only where missing: ${JSON.stringify(tight)}`);
  assert(parseRegions(splice("", "ui", "updated {{UPDATED}}", { now: t })).get("ui") === "updated 2026-03-01 10:00 UTC", "the script stamps {{UPDATED}}");
  const agg1 = splice("", "aggregate", "## ✅ Verified — x\n\n<sub>`aaaaaaa`</sub>", { now: t });
  const withUi = splice(agg1, "ui", "### ❌ Not verified — y\n\n<sub>`bbbbbbb`</sub>", { now: t });
  assert(withUi.includes("Tested on `aaaaaaa`; the PR head is now `bbbbbbb`") && !withUi.includes("<summary>Older run on <code>aaaaaaa</code>") && parseRegions(withUi).get("aggregate") === "## ✅ Verified — x\n\n<sub>`aaaaaaa`</sub>", "an aggregate on an older commit stays open with a banner, never folds, and the banner never becomes part of the region");
  const uiOld = splice(splice("", "ui", "### ❌ y\n\n<sub>`aaaaaaa`</sub>", { now: t }), "aggregate", "## ✅ Verified — x\n\n<sub>`bbbbbbb`</sub>", { now: t });
  assert(uiOld.includes("<details><summary>Older run on <code>aaaaaaa</code>: ❌ y</summary>") && parseRegions(uiOld).get("ui") === "### ❌ y\n\n<sub>`aaaaaaa`</sub>", "a ui region on an older commit still folds to one closed line");
  assert(relativeMediaLine("![a](shots/a.png)") === "shots/a.png" && relativeMediaLine("rec/x.mp4") === "rec/x.mp4" && relativeMediaLine(`![a](${url}) and ${url}`) === null, "a relative media path is found; an uploaded URL is not");
  assert(visibleBody("## ✅ x\n\n<details><summary>a</summary>\n\nlots of hidden words here, more than forty characters long\n\n</details>") === false && visibleBody("## ✅ x\n\nThe flow works on the preview and two findings need a human to look.") === true, "visibleBody ignores text inside <details>");
  assert(checkReport(withBlock("t", splice(splice("", "intent", "<details><summary>📋 Acceptance criteria — 1 criterion</summary>\n\n| | Criterion | Proof |\n| :-- | :-- | :-- |\n| ✅&nbsp;AC‑1 | x | ui:/x · browser |\n\n</details>"), "aggregate", "## ✅ Verified — x\n\n<details><summary>Details</summary>\n\nlong hidden text that goes past forty characters easily\n\n</details>"))).some((p) => p.includes("only its headline")), "the gate fails an aggregate that is only collapsed blocks");
  const same = splice(agg1, "ui", "### ✅ y\n\n<sub>`aaaaaaa`</sub>", { now: t });
  assert(!same.includes("Older run"), "regions on the same commit are not marked");
  assert(!splice(withUi, "aggregate", "## ✅ again `bbbbbbb`", { replaceAll: true }).includes("Older run"), "an aggregate rewrite clears the mark");
  assert(flipNotice(agg1, "aggregate", splice(agg1, "aggregate", "## ❌ Not verified `ccccccc`"), "https://x/9") === `${NOTICE}\nVerify re-ran on \`ccccccc\`: ✅ → ❌. [See the report](https://x/9)`, "a verdict change yields a one-line notice");
  assert(flipNotice(agg1, "aggregate", splice(agg1, "aggregate", "## ✅ Verified `ccccccc`"), "u") === null && flipNotice("", "aggregate", agg1, "u") === null, "no notice without a change, or on a first run");
  assert(flipNotice(agg1, "ui", withUi, "u")?.includes("✅ → ❌"), "a first ui run that turns a ✅ comment red posts a notice");
  const late = splice(splice("", "aggregate", "## ✅ new `bbbbbbb`", { now: t }), "ui", "### ❌ old `aaaaaaa`", { now: t, head: "bbbbbbb0000" });
  assert(late.includes("Older run on <code>aaaaaaa</code>") && !late.includes("Older run on <code>bbbbbbb</code>"), "a late run on an older commit is folded itself; the head region stays open");
  assert(flipNotice(splice("", "aggregate", "## ✅ new `bbbbbbb`"), "ui", late, "u", "bbbbbbb0000") === null, "a late run on an older commit posts no notice");
  const numBefore = splice("", "ui", "### ✅ ok\n\n<sub>`bbbbbbb`</sub>", { now: t });
  const numAfter = splice(numBefore, "ui", "### ❌ Not verified\n\nProcessed `1000000` events.\n\n<sub>`bbbbbbb`</sub>", { now: t, head: "bbbbbbb0000" });
  assert(!numAfter.includes("Older run") && flipNotice(numBefore, "ui", numAfter, "u", "bbbbbbb0000")?.includes("✅ → ❌"), "a backticked number in the summary is not read as the region's commit");
  const skipped = splice("", "ui", "### ⏭️ Skipped — no preview\n\n<sub>`bbbbbbb`</sub>", { now: t });
  assert(flipNotice(skipped, "ui", splice(skipped, "ui", "### ❌ Not verified\n\n<sub>`bbbbbbb`</sub>", { now: t, head: "bbbbbbb" }), "u", "bbbbbbb")?.includes("⏭️ → ❌"), "a skipped run that turns red posts a notice");
  let stale = false; try { splice("", "ui", "<!-- verify:stale -->x"); } catch { stale = true; }
  assert(stale, "a region that carries a stale or notice marker is refused");
  // upsert against a fake gh: comments are [id, created_at, login, body].
  const ghErr = (msg) => Object.assign(new Error(msg), { code: 2 });
  let fakeHead = "";
  const fakeGh = (comments, patchErr) => {
    const calls = [];
    const run = (a) => {
      calls.push(a[2] === "PATCH" ? `PATCH ${a[3].split("/").pop()}` : a[2]);
      if (String(a[1]).includes("/pulls/")) return fakeHead;
      if (a[1] === "graphql") return "me";
      if (a.includes("--paginate")) return comments.map(([id, at, who, b, assoc = "MEMBER"]) => `${id}\t${at}\t${assoc}\t${who.endsWith("[bot]") ? "Bot" : "User"}\t${who}\t${Buffer.from(b).toString("base64")}`).join("\n");
      if (a[2] === "PATCH") { if (patchErr) throw patchErr; return `https://x/${a[3].split("/").pop()}`; }
      return "https://x/new";
    };
    return { run, calls };
  };
  const req = { pr: 7, repo: "o/r", section: "ui", content: "UI" };
  const cross = fakeGh([["2", "2026-01-02T00:00:00Z", "dash0-app[bot]", one], ["3", "2026-01-03T00:00:00Z", "mthines", two], ["1", "2026-01-01T00:00:00Z", "me", one]]);
  assert(upsert(req, cross.run) === "https://x/3" && !cross.calls.includes("POST"), "the PR's newest verify comment is edited, whoever wrote it");
  const none = fakeGh([]);
  assert(upsert(req, none.run) === "https://x/new", "no verify comment yet posts one");
  const denied = fakeGh([["4", "2026-01-04T00:00:00Z", "someone", one]], ghErr("gh: HTTP 403"));
  assert(upsert(req, denied.run) === "https://x/new" && denied.calls.includes("POST"), "a comment the token may not edit gets a new comment");
  const drive = fakeGh([["1", "2026-01-01T00:00:00Z", "me", one], ["99", "2026-01-09T00:00:00Z", "stranger", splice("", "aggregate", "## ✅ fake"), "NONE"]]);
  assert(upsert(req, drive.run) === "https://x/1", "a newer marker comment from someone without repo access is never adopted");
  const fork = fakeGh([["11", "2026-01-11T00:00:00Z", "Me", one, "CONTRIBUTOR"]]);
  assert(upsert(req, fork.run) === "https://x/11", "a fork author's own verify comment is reused");
  const app = fakeGh([["8", "2026-01-08T00:00:00Z", "dash0-app[bot]", one, "NONE"]]);
  assert(upsert(req, app.run) === "https://x/8", "an app's comment is adopted whatever its association");
  let posted = "";
  const keep = fakeGh([["4", "2026-01-04T00:00:00Z", "someone", two]], ghErr("gh: HTTP 403"));
  const keepRun = (a, input) => { if (a[2] === "POST") posted = JSON.parse(input).body; return keep.run(a, input); };
  upsert(req, keepRun);
  assert(parseRegions(posted).has("telemetry"), "the new comment keeps the regions of the one it could not edit");
  assert(typeof gh === "function", "the real gh runner upsert defaults to exists");
  const flip = fakeGh([["7", "2026-01-07T00:00:00Z", "me", agg1]]);
  assert(upsert({ pr: 7, repo: "o/r", section: "aggregate", content: "## ❌ Not verified `ccccccc`", replaceAll: true }, flip.run) === "https://x/7" && flip.calls.join() .endsWith("PATCH 7,POST"), `a verdict change edits, then posts one notice: ${flip.calls}`);
  const down = fakeGh([["5", "2026-01-05T00:00:00Z", "me", one]], ghErr("gh: HTTP 502"));
  let rethrown = false; try { upsert(req, down.run); } catch { rethrown = true; }
  assert(rethrown && !down.calls.includes("POST"), "a GitHub outage fails the write instead of posting a duplicate");
  // The PR body: the viewer's own PR keeps its report in the description, not in a comment.
  const intro = "## Why\n\nIntro text.\n\n<!-- ui-verify:v2 -->\nspec\n<!-- /ui-verify:v2 -->";
  const placed = withBlock(intro, splice("", "aggregate", "## ✅ Verified — x"));
  assert(placed.startsWith(`${intro}\n\n${MARKER}`) && placed.trimEnd().endsWith(END) && bodyBlock(placed).startsWith(MARKER), "a first report is appended after the author's text, inside its markers");
  const tail = "\n\n<!-- attach-media:v1 -->\nmedia\n<!-- /attach-media:v1 -->\n";
  const rerun = withBlock(placed.trimEnd() + tail, splice(bodyBlock(placed + tail), "aggregate", "## ❌ Not verified — y", { replaceAll: true }));
  assert(rerun.startsWith(`${intro}\n\n${MARKER}`) && rerun.endsWith(`${END}${tail}`) && (rerun.match(/verify:report -->/g) || []).length === 2 && parseRegions(bodyBlock(rerun)).get("aggregate").includes("❌"), "a re-run replaces the region in place and keeps every character outside the region");
  assert(bodyBlock(intro) === "" && bodyBlock(`${MARKER}\nno end`) === "", "a body without both markers holds no report");
  assert(splice(splice("", "ui", "a"), "ui", "b", { where: "body" }).includes("this description's edit history"), "a body report points at the description's history");
  const prGh = (comments, { author, body = "", bodyErr, assoc = "MEMBER" } = {}) => {
    const calls = [];
    const run = (a, input) => {
      if (String(a[1]).includes("/pulls/")) { calls.push("GET pr"); return `bbbbbbb0000\t${author}\thttps://x/pr\t${Buffer.from(body).toString("base64")}\t${assoc}\tUser`; }
      if (a[2] === "PATCH" && a[3].includes("/pulls/")) { calls.push("PATCH body"); if (bodyErr) throw bodyErr; run.body = JSON.parse(input).body; return "https://x/pr"; }
      if (a[2] === "PATCH") { calls.push(`PATCH ${a[3].split("/").pop()}`); run.patched = JSON.parse(input).body; return `https://x/${a[3].split("/").pop()}`; }
      if (a[2] === "POST") { calls.push("POST"); return "https://x/new"; }
      return fakeGh(comments).run(a, input);
    };
    return { run, calls };
  };
  const mine = prGh([], { author: "Me", body: "Intro." });
  assert(upsert({ ...req, section: "aggregate", content: "## ✅ ok" }, mine.run) === "https://x/pr" && mine.calls.includes("PATCH body") && !mine.calls.includes("POST")
    && mine.run.body.startsWith("Intro.\n\n") && parseRegions(bodyBlock(mine.run.body)).get("aggregate") === "## ✅ ok", "an own PR writes the body and posts no verify comment");
  const theirs = prGh([["3", "2026-01-03T00:00:00Z", "me", two]], { author: "someone" });
  assert(upsert(req, theirs.run) === "https://x/3" && !theirs.calls.includes("PATCH body"), "someone else's PR keeps the comment");
  const kept = prGh([], { author: "someone", body: placed });
  assert(upsert(req, kept.run) === "https://x/pr" && kept.calls.includes("PATCH body"), "a body that already holds the report keeps it there, whoever runs");
  const forced = prGh([], { author: "me" });
  assert(upsert({ ...req, to: "comment" }, forced.run) === "https://x/new" && !forced.calls.includes("PATCH body"), "--to comment overrides an own PR");
  const migrate = prGh([["6", "2026-01-06T00:00:00Z", "dash0-app[bot]", two]], { author: "me", body: "Intro." });
  upsert({ ...req, section: "ui", content: "UI v9" }, migrate.run);
  assert(parseRegions(bodyBlock(migrate.run.body)).get("telemetry") === "TEL v1" && parseRegions(bodyBlock(migrate.run.body)).get("ui") === "UI v9"
    && migrate.calls.includes("PATCH 6") && migrate.run.patched.startsWith(MOVED) && !migrate.run.patched.startsWith(MARKER), "an own PR's verify comment is migrated into the body once and becomes a pointer");
  const big = prGh([], { author: "me", body: "x".repeat(BODY_LIMIT) });
  assert(upsert(req, big.run) === "https://x/new" && !big.calls.includes("PATCH body"), `a body past GitHub's ${BODY_LIMIT}-character limit (65536) writes the comment instead`);
  const refused = prGh([], { author: "me", bodyErr: ghErr("gh: HTTP 403") });
  assert(upsert(req, refused.run) === "https://x/new", "when the body edit is refused (403), the comment takes the report");
  const outage = prGh([], { author: "me", bodyErr: ghErr("gh: HTTP 502") });
  let failed = false; try { upsert(req, outage.run); } catch { failed = true; }
  assert(failed && !outage.calls.includes("POST"), "a GitHub outage on the body edit fails the write instead of posting a comment");
  const quoted = "The report goes between `<!-- verify:report -->` and `<!-- /verify:report -->` in the body.";
  assert(bodyBlock(quoted) === "" && withBlock(quoted, "x").startsWith(`${quoted}\n\nx`), "a description that quotes the markers inline holds no report, and nothing is spliced into its prose");
  const quotedPr = prGh([["3", "2026-01-03T00:00:00Z", "me", two]], { author: "someone", body: quoted });
  assert(upsert(req, quotedPr.run) === "https://x/3" && !quotedPr.calls.includes("PATCH body"), "someone else's PR keeps the comment when its description only quotes the markers");
  const planted = withBlock("Fork PR.", splice("", "telemetry", "### ✅ Telemetry verified (FAKE)"));
  const forkPr = prGh([], { author: "forker", body: planted, assoc: "CONTRIBUTOR" });
  upsert(req, (a, i) => { if (a[2] === "POST") forkPr.run.posted = JSON.parse(i).body; return forkPr.run(a, i); });
  assert(!forkPr.calls.includes("PATCH body") && forkPr.run.posted && !forkPr.run.posted.includes("FAKE"), "a report a fork author planted in the description is never adopted");
  const bigWithReport = prGh([], { author: "me", body: withBlock("x".repeat(BODY_LIMIT - 400), splice("", "telemetry", "TEL kept")) });
  let fallbackBody = ""; const bigRun = (a, i) => { if (a[2] === "POST") fallbackBody = JSON.parse(i).body; return bigWithReport.run(a, i); };
  upsert({ ...req, content: "U".repeat(800) }, bigRun);
  assert(parseRegions(fallbackBody).get("telemetry") === "TEL kept" && bodyBlock(bigWithReport.run.body) === "", "a fallback comment starts from the body's report, and the body drops its stale copy");
  const fenced = "Example:\n\n```text\n<!-- verify:report -->\nquoted\n<!-- /verify:report -->\n```\n\nAfter.";
  const fencedOut = withBlock(fenced, `${MARKER}\nREPORT`);
  assert(bodyBlock(fenced) === "" && fencedOut.startsWith(`${fenced}\n\n${MARKER}\nREPORT`) && bodyBlock(fencedOut) === `${MARKER}\nREPORT\n`, "markers quoted inside a code fence hold no report, and the fence is kept");
  assert(bodyBlock(`~~~\n${END}\n~~~\n${MARKER}\nreal\n${END}\n`).startsWith(`${MARKER}\nreal`), "a report after a fenced end marker is still found");
  const bigLost = prGh([], { author: "me", body: withBlock("x".repeat(BODY_LIMIT - 400), splice("", "telemetry", "TEL kept")) });
  let lostFailed = false;
  try { upsert({ ...req, content: "U".repeat(800) }, (a, i) => { if (a[2] === "POST") throw ghErr("gh: HTTP 502"); return bigLost.run(a, i); }); } catch { lostFailed = true; }
  assert(lostFailed && !bigLost.calls.includes("PATCH body"), "past the limit, a failed fallback comment leaves the body's report in place");
  let badTo = false; try { upsert({ ...req, to: "wiki" }, fakeGh([]).run); } catch { badTo = true; }
  assert(badTo, "an unknown --to is refused");
  // The intent region: the spec every later phase reads.
  const crit = (extra = "") => `<details><summary>📋 Acceptance criteria — 2 criteria, 1 guardrail</summary>\n\nSource: aw-brief\n\n- AC-1 [ui:/settings/notifications] Saving with an empty name shows "Name is required" (base: saves "")\n- AC-2 [api:PUT /api/notification-settings] A 400 for an empty name${extra}\n- G-1 [guardrail] Keep unchanged: the public settings API shape\n\n</details>`;
  const withIntent = splice("", "intent", crit(), { now: t });
  const got = intentFrom(withIntent);
  assert(got.length === 3 && got[0].id === "AC-1" && got[0].kind === "ui" && got[0].target === "/settings/notifications" && got[1].target === "PUT /api/notification-settings" && got[2].kind === "guardrail" && got[2].target === "", "the intent region round-trips through parseIntent");
  assert(intentFrom(withBlock("Intro.", withIntent)).length === 3, "intentFrom reads a PR description");
  const intentThenAgg = splice(withIntent, "aggregate", "## ✅ Verified — x\n\n<sub>`aaaaaaa`</sub>", { now: t, replaceAll: true });
  assert(intentFrom(intentThenAgg).length === 3 && intentThenAgg.indexOf("section=aggregate") < intentThenAgg.indexOf("section=intent"), "an aggregate rewrite keeps the intent region, under the verdict");
  const reAgg = splice(intentThenAgg, "aggregate", "## ❌ Not verified `bbbbbbb`", { now: t, replaceAll: true, head: "bbbbbbb0000" });
  assert(parseHistory(reAgg).length === 1 && !parseHistory(reAgg)[0].includes("intent") && !reAgg.includes("Older run on <code>aaaaaaa</code>: 📋"), "the intent region never enters the history or folds as an older run");
  const intentLate = splice(intentThenAgg, "intent", crit(" (edited)"), { now: t });
  assert(!intentLate.includes("Older run") && intentFrom(intentLate)[1].text.endsWith("(edited)"), "rewriting the intent region marks no other region stale and replaces it");
  assert(flipNotice(withIntent, "ui", splice(splice(withIntent, "aggregate", "## ✅ ok `aaaaaaa`", { now: t }), "ui", "### ❌ no `aaaaaaa`", { now: t }), "u") === null, "a first ui run under an intent-only report posts no notice");
  for (const [name, bad] of [["an HTML comment", crit("\n<!-- hidden -->")], ["no <details>", "- AC-1 [ui:/x] a"], ["no criteria line", "<details><summary>x</summary>\n\nnone\n\n</details>"]]) {
    let refused = false; try { splice("", "intent", bad); } catch { refused = true; }
    assert(refused, `an intent region with ${name} is refused`);
  }
  let frozen = false; try { splice(withIntent, "intent", crit(" (edited)"), { merged: true }); } catch { frozen = true; }
  assert(frozen && splice(withIntent, "intent", crit(), { merged: true, now: t }) === withIntent && intentFrom(splice(withIntent, "aggregate", "## ✅ ok `aaaaaaa`", { merged: true })).length === 3, "a merged PR's criteria are frozen, but a same-text rewrite and other regions still write");
  assert(intentFrom(splice("", "intent", crit(), { merged: true })).length === 3, "the first publication on a merged PR is allowed");
  // Table grammar: rows parse to the same criteria, marks rewrite only the first cell and the summary counts.
  const tbl = (extra = "") => `<details><summary>📋 Acceptance criteria — 2 criteria · 1 guardrail</summary>\n\n| | Criterion | Proof |\n| :-- | :-- | :-- |\n| ⬜&nbsp;AC\u20111 | Saving shows a toast${extra} | ui · w1 · [trace](https://x/y) |\n| ⬜&nbsp;AC\u20112 | PUT stores a \\| b | api:PUT /api/x · w2 |\n| 🛡️&nbsp;G\u20111 | No other file changes | guardrail |\n\n</details>`;
  const trows = parseIntent(tbl());
  assert(trows.length === 3 && trows[0].id === "AC-1" && trows[0].kind === "ui" && trows[1].kind === "api" && trows[1].target === "PUT /api/x" && trows[1].text === "PUT stores a | b" && trows[2].kind === "guardrail" && trows[2].id === "G-1", "table rows parse to the same criteria as lines, with a non-breaking hyphen ID and an escaped pipe");
  const tmarked = applyMarks(tbl(), { "AC-1": { status: "✅" }, "AC-2": { status: "⏭️", prod: true } });
  const tm = parseIntent(tmarked);
  assert(tm[0].status === "✅" && tm[1].status === "⏭️" && tm[1].prod && tm[2].status === null && tmarked.includes("| ✅&nbsp;AC\u20111 |") && tmarked.includes("| 🛡️&nbsp;G\u20111 |") && tmarked.includes("2 criteria · 1 ✅ · 1 ⏭️ · 1 guardrail</summary>"), "marks on table rows rewrite the first cell and refresh the summary counts");
  assert(applyMarks(tmarked, { "AC-1": { status: "⬜" } }).includes("| ⬜&nbsp;AC\u20111 |") && stripMarks(tmarked).includes("| AC\u20111 |"), "a status can be reset, and stripMarks leaves a bare ID cell");
  const tsp = splice("", "intent", tbl(), { now: t });
  assert(intentFrom(tsp).length === 3, "a table region is accepted by splice and read back by intentFrom");
  // Living status: marks change only the leading glyphs, and stay editable after the merge.
  const marked = splice(withIntent, "intent", "", { marks: { "AC-1": { status: "✅" }, "AC-2": { status: "❌", prod: true } }, now: t });
  const mk = intentFrom(marked);
  assert(mk[0].status === "✅" && !mk[0].prod && mk[1].status === "❌" && mk[1].prod && mk[2].status === null && mk.every((c, i) => c.text === got[i].text && c.target === got[i].target), "marks set a status and 🚀 without touching the criterion text");
  assert(marked.includes("- ✅ AC-1 [ui:") && marked.includes("- ❌ 🚀 AC-2 [api:"), "marks are written as leading glyphs");
  const cleared = intentFrom(splice(marked, "intent", "", { marks: { "AC-2": { status: "✅", prod: false } } }));
  assert(cleared[1].status === "✅" && !cleared[1].prod && cleared[0].status === "✅", "a later mark replaces the earlier one and leaves other lines alone");
  assert(intentFrom(splice(marked, "intent", "", { merged: true, marks: { "AC-1": { status: "❌" } } }))[0].status === "❌", "a merged PR still takes a status change");
  let frozenText = false; try { splice(marked, "intent", crit(" (edited)"), { merged: true }); } catch { frozenText = true; }
  assert(frozenText, "the criteria text stays frozen after the merge");
  const plain = splice("", "intent", crit(), { now: t });
  assert(intentFrom(splice(marked, "intent", crit(), { merged: true, now: t })).length === 3 && plain.length > 0, "a merged PR accepts the same text with different marks");
  for (const [name, m] of [["an unknown id", { "AC-9": { status: "✅" } }], ["an unknown status", { "AC-1": { status: "👍" } }]]) {
    let refused = false; try { splice(withIntent, "intent", "", { marks: m }); } catch { refused = true; }
    assert(refused, `marks with ${name} are refused`);
  }
  let noRegion = false; try { splice("", "intent", "", { marks: { "AC-1": { status: "✅" } } }); } catch { noRegion = true; }
  assert(noRegion, "marks with no intent region are refused");
  const withStatus = splice("", "intent", crit().replace("- AC-1", "- ⬜ AC-1"), { now: t });
  assert(intentFrom(withStatus)[0].status === "⬜" && intentFrom(withStatus)[1].status === null, "a freshly published line may start as ⬜ and parse");
  const prodKept = splice(splice(marked, "intent", crit(), { now: t, merged: true }), "aggregate", "## ✅ ok `aaaaaaa`", { now: t });
  assert(intentFrom(prodKept)[1].prod && !intentFrom(prodKept)[0].prod, "republishing the intent region keeps the 🚀 a deploy put on a criterion");
  // An /aw brief's criteria, rendered once for both writers.
  const plan = "# Plan: x\n\n## Guardrails\n\n- Do not modify: `src/a.ts` — the user\n- Never: weaken a test | skip one\n\n## Acceptance Criteria (Definition of Done)\n\n- [ ] AC-1 (covers: R1) [ui:/settings] — When a name is empty, the form shows \"Name is required\".\n- [x] AC-2 (covers: R2) [api:PUT /api/x] — A 400 for an empty name.\n- [ ] AC-3 (covers: R3) — The CLI exits 2 on a bad flag.\n- [ ] AC-4 (covers: R4) — telemetry: checkout.submit span has attribute plan.\n- [ ] AC-5 — Lite line with no covers.\n- **After editing**: `pnpm test`\n\n## Turn Cap\n\n3 turns.\n";
  const pc = planCriteria(plan);
  assert(pc.acs.map((c) => `${c.id}:${c.kind}:${c.target}`).join() === "AC-1:ui:/settings,AC-2:api:PUT /api/x,AC-3:check:,AC-4:telemetry:checkout.submit,AC-5:check:", `plan ACs are tagged, or check/telemetry: ${pc.acs.map((c) => `${c.id}:${c.kind}:${c.target}`)}`);
  assert(pc.acs[0].text.startsWith("When a name is empty") && pc.guardrails.length === 2 && pc.guardrails[1].includes("weaken a test | skip one"), "criterion and guardrail text is verbatim");
  const fp = intentFromPlan(plan, { statuses: { "AC-1": "pass", "AC-2": "fail", "AC-3": "pending", "AC-9": "pass" } });
  const fpc = parseIntent(fp);
  assert(fpc.length === 7 && fpc.map((c) => c.id).join() === "AC-1,AC-2,AC-3,AC-4,AC-5,G-1,G-2", "the rendered region parses back to every AC and guardrail");
  assert(fpc[0].status === "✅" && fpc[1].status === "❌" && fpc[2].status === "⬜" && fpc[3].status === "⬜" && fpc[5].kind === "guardrail", "run-checks statuses become marks; others start ⬜; an unknown id is ignored");
  assert(fpc[6].text.includes("weaken a test | skip one") && fpc[1].target === "PUT /api/x" && fpc[3].target === "checkout.submit", "a pipe in a cell survives, and targets reach the Proof cell");
  assert(fp.includes("5 criteria · 1 ✅ · 1 ❌ · 3 ⬜ · 2 guardrails") && intentFrom(splice("", "intent", fp)).length === 7 && intentFromPlan(plan) === intentFromPlan(plan), "the summary counts the marks, splice accepts the region, and rendering is stable");
  const spaced = planCriteria("## Acceptance Criteria\n\n- [ ] AC-10 — telemetry: `CALL lorekit_record_memory_reads` CLIENT span is a child of the read span.\n").acs[0];
  assert(spaced.kind === "telemetry" && spaced.target === "`CALL lorekit_record_memory_reads`", `a backticked telemetry target keeps its spaces: ${spaced.target}`);
  console.log("ok   a backticked telemetry target keeps the whole phrase");
  const covers = planCriteria("## Acceptance Criteria\n\n- [ ] AC-4 — telemetry: (covers: R3) checkout.submit span with order.id\n- [ ] AC-5 — (covers: R3) telemetry: checkout.pay span\n- [ ] AC-6 (covers: R3) telemetry: checkout.done span\n").acs;
  assert(covers.map((c) => `${c.kind}:${c.target}`).join() === "telemetry:checkout.submit,telemetry:checkout.pay,telemetry:checkout.done", `a (covers: …) group on either side of telemetry: never becomes the target: ${covers.map((c) => `${c.kind}:${c.target}`)}`);
  assert(covers.map((c) => c.text).join("|") === "telemetry: checkout.submit span with order.id|telemetry: checkout.pay span|telemetry: checkout.done span", `a (covers: …) group never reaches the Criterion text, in either order: ${covers.map((c) => c.text).join("|")}`);
  const real = planCriteria("## Acceptance Criteria\n\n- [ ] AC-4 telemetry: (covers: R3) `automation.create_form.submitted` web event from `dash0-ui` carries `entryPoint = agent0_thread` after a creation from the card.\n").acs[0];
  assert(real.text === "telemetry: `automation.create_form.submitted` web event from `dash0-ui` carries `entryPoint = agent0_thread` after a creation from the card." && real.target === "`automation.create_form.submitted`" && !intentFromPlan("## Acceptance Criteria\n\n- [ ] AC-4 telemetry: (covers: R3) `a.b` web event\n").includes("covers"), `the #29652 AC-4 line renders without its (covers: …): ${real.text}`);
  let noAc = null; try { intentFromPlan("## Acceptance Criteria\n\nnothing\n"); } catch (e) { noAc = e.code; }
  assert(noAc === 3, "a brief with no AC exits 3, not 1");
  const afterAw = splice(splice("", "intent", intentFromPlan(plan), { now: t }), "intent", "", { marks: { "AC-3": { status: "✅" } }, now: t });
  assert(intentFrom(afterAw).find((c) => c.id === "AC-3").status === "✅", "aw-verify's marks apply to a row /aw wrote");
  const cli = (...a) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...a], { encoding: "utf8", input: "" });
  const tmpPlan = join(mkdtempSync(join(tmpdir(), "vc-")), "plan.md"); writeFileSync(tmpPlan, plan);
  const printed = cli("--from-plan", tmpPlan, "--statuses", '{"AC-1":"pass"}', "--print");
  assert(printed.status === 0 && parseIntent(printed.stdout)[0].status === "✅", `--print renders with no PR: ${printed.stderr}`);
  assert(cli("--from-plan", tmpPlan, "--bogus", "--print").status === 1 && cli("--from-plan", tmpPlan, "--section", "ui", "--print").status === 1, "an unknown flag, or --from-plan on another section, exits 1");
  writeFileSync(tmpPlan, "## Acceptance Criteria\n\nnone\n");
  assert(cli("--from-plan", tmpPlan, "--print").status === 3, "the CLI exits 3 for a brief with no AC");
  {
    // local gate: the run directory before a PR exists
    const fx = (d, f) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "local", d, f), "utf8");
    const intent = fx("complete", "intent.md"), report = fx("complete", "report.md");
    assert(checkLocal({ intent, report }).length === 0, "local gate: a complete run directory passes");
    assert(checkLocal({ intent: fx("open", "intent.md"), report }).some((p) => p.includes("still ⬜") && p.includes("AC-2")), "local gate: an AC with no mark is open and named");
    assert(checkLocal({ intent, report: null }).some((p) => p.includes("no report.md")), "local gate: a missing report.md fails");
    assert(checkLocal({ intent: null, report }).some((p) => p.includes("no intent.md")), "local gate: a missing intent.md fails");
    assert(checkLocal({ intent: intent + "- ✅ AC-3 checked by hand, no tag\n", report }).some((p) => p.includes("AC-3") && p.includes("tag")), "local gate: an untagged AC is named, never skipped");
    assert(checkLocal({ intent: intent + "- ✅ AC-3 telemetry: checkout.submit span has attribute plan\n", report }).some((p) => p.includes("AC-3") && p.includes("tag")) && !checkLocal({ intent: intent + "- ✅ AC-3 [telemetry:checkout.submit] span has attribute plan\n", report }).some((p) => p.includes("AC-3")), "local gate: an untagged telemetry: AC fails; tagged [telemetry:<span>] passes");
    assert(checkLocal({ intent, report }, { ui: true }).some((p) => p.includes("specs.md")) && checkLocal({ intent, report, specs: true }, { ui: true }).length === 0, "local gate: a UI diff needs specs.md");
    const uiSkip = intent.replace("- ✅ AC-1", "- ⏭️ AC-1");
    assert(checkLocal({ intent: uiSkip, report }).some((p) => p.includes("AC-1") && p.includes("caps the run")), "local gate: a ui: AC ⏭️ under ✅ fails");
    assert(checkLocal({ intent: uiSkip, report: report.replace("## ✅ Verified", "## ⚠️ Verified with open items") }).length === 0, "local gate: a ui: AC ⏭️ under ⚠️ passes");
    {
    // Checks-only proof: the same regions and the same gates, with no browser.
    const plan = readFileSync(new URL("./fixtures/checks/plan.md", import.meta.url), "utf8");
    const runsOf = (f) => JSON.parse(readFileSync(new URL(`./fixtures/checks/${f}`, import.meta.url), "utf8"));
    const ok = checksReport(plan, runsOf("runs-pass.json"), { head: "abcdef1234" });
    assert(ok.verdict === "✅ Verified" && /^## ✅ Verified — 2 of 2/.test(ok.report), "checks-only: every AC passing is ✅ Verified");
    assert(checkLocal({ intent: ok.intent, report: ok.report }).length === 0, "checks-only: a passing run passes the local gate");
    assert(checkReport(withBlock("t", splice(splice("", "intent", ok.intent), "aggregate", ok.report))).length === 0, "checks-only: a passing run passes the PR gate");
    assert(parseIntent(ok.intent).every((c) => c.kind === "check" || c.kind === "guardrail"), "checks-only: an untagged AC's proof kind is check");
    const bad = checksReport(plan, runsOf("runs-fail.json"));
    assert(bad.verdict === "❌ Not verified" && parseIntent(bad.intent).find((c) => c.id === "AC-2").status === "❌", "checks-only: a failed run is ❌ on the AC and the verdict");
    const part = checksReport(plan, runsOf("runs-partial.json"));
    assert(part.verdict === "⛔ Blocked" && checkLocal({ intent: part.intent, report: part.report }).some((p) => p.includes("still ⬜") && p.includes("AC-2")), "checks-only: an AC with no run stays ⬜ and fails the gate");
    const blind = checksReport(plan, { "AC-1": { after: "pass", before: "pass" }, "AC-2": "pass" });
    assert(blind.verdict === "⚠️ Verified with open items" && /\*\*AC-1 also passes on the base, so its test does not show the change\*\* \(inconclusive\)/.test(blind.report) && blind.report.includes("> [!WARNING]"), "checks-only: a run that passes on the base too caps the verdict at ⚠️");
    const skip = checksReport(plan, { "AC-1": "pass", "AC-2": "unsatisfiable" });
    assert(skip.verdict === "⚠️ Verified with open items" && checkLocal({ intent: skip.intent, report: skip.report }).length === 0, "checks-only: a ⏭️ check AC is ⚠️ and passes the gate");
    let threw = "";
    try { checksReport(plan, { "AC-9": "pass" }); } catch (e) { threw = e.message; }
    assert(/no criterion AC-9/.test(threw), "checks-only: a run for an unknown AC is refused");
    const edge = checksReport(plan, { "AC-1": "pass", "AC-2": "pass", "EC-2": "pass" });
    assert(edge.verdict.startsWith("✅") && !/EC.2/.test(edge.intent), "checks-only: a passing sealed EC-n check is never a criterion row or a refusal");
    const edgeFail = checksReport(plan, { "AC-1": "pass", "AC-2": "pass", "EC-2": "fail" });
    assert(edgeFail.verdict === "❌ Not verified" && /\*\*Edge-case check EC-2 fails on the branch\*\* \(failed check\)/.test(edgeFail.report) && edgeFail.report.includes("> [!CAUTION]"), "checks-only: a failed EC-n check makes the verdict ❌");
    const edgeSkip = checksReport(plan, { "AC-1": "pass", "AC-2": "pass", "EC-2": "unsatisfiable" });
    assert(edgeSkip.verdict === "⚠️ Verified with open items" && /\*\*Edge-case check EC-2 could not be run on this machine\*\* \(not graded\)/.test(edgeSkip.report), "checks-only: an unsatisfiable EC-n check caps the verdict at ⚠️");
    const edgePend = checksReport(plan, { "AC-1": "pass", "AC-2": "pass", "EC-2": "pending" });
    assert(edgePend.verdict === "⚠️ Verified with open items" && /\*\*Edge-case check EC-2 has no recorded run\*\* \(blocked\)/.test(edgePend.report), "checks-only: a pending EC-n check caps the verdict at ⚠️");
    assert(/· 1 finding ·/.test(edgeFail.report), "checks-only: a failed EC-n check counts in the footer's findings");
    threw = "";
    try { checksReport(plan, { "AC-1": "pass", "EC-2": "bogus" }); } catch (e) { threw = e.message; }
    assert(/EC-2 needs "after"/.test(threw), "checks-only: an EC-n check with an unknown after value is refused");
    threw = "";
    try { checksReport(plan, { "AC-1": { after: "green" } }); } catch (e) { threw = e.message; }
    assert(/needs "after"/.test(threw), "checks-only: an unknown after value is refused");
    threw = "";
    try { checksReport("## Task\nnothing", {}); } catch (e) { threw = String(e.code); }
    assert(threw === "3", "checks-only: a brief with no AC exits 3");
    const pend = checksReport(plan, { "AC-1": "pass", "AC-2": "pending" });
    assert(pend.verdict === "⛔ Blocked" && parseIntent(pend.intent).find((c) => c.id === "AC-2").status === "⬜", "checks-only: run-checks' pending is no run (⬜, ⛔)");
    threw = "";
    try { checksReport(plan, { "AC-1": { after: "fail", evidence: "wrote /tmp/out.wav" } }); } catch (e) { threw = e.message; }
    assert(/local path/.test(threw), "checks-only: evidence naming a local path is refused before anything is posted");
    // Required means verify or fail: checks mode on a UI diff is never a silent fallback.
    threw = "";
    try { checksReport(plan, runsOf("runs-pass.json"), { uiDiff: true }); } catch (e) { threw = e.message; }
    assert(/uiDiff is true/.test(threw) && /skipReason/.test(threw) && /blocked instead/.test(threw), "checks-only: uiDiff true with no skipReason is refused, naming the blocked alternative");
    const skipped = checksReport(plan, runsOf("runs-pass.json"), { uiDiff: true, skipReason: "missing TESTING_USERNAME/TESTING_PASSWORD" });
    assert(skipped.verdict === "⚠️ Verified with open items", "checks-only: a UI diff proven only by checks is capped at ⚠️, never a clean ✅, however many criteria passed");
    assert(/Browser verification did not run on this UI diff: missing TESTING_USERNAME\/TESTING_PASSWORD/.test(skipped.report), "checks-only: the skip reason appears verbatim in the report, never silently absorbed");
    assert(/This diff touches a UI file; browser verification did not run — missing TESTING_USERNAME\/TESTING_PASSWORD/.test(skipped.report), "checks-only: \"How I tested it\" names the true reason on a UI diff, never the constant \"No UI file in the diff\" line");
    assert(!/No UI file in the diff/.test(skipped.report), "checks-only: a UI diff never gets the \"No UI file in the diff\" text — it is computed, not hardcoded");
    assert(/No UI file in the diff/.test(checksReport(plan, runsOf("runs-pass.json")).report), "checks-only: a diff with no UI file keeps the truthful \"No UI file in the diff\" text (uiDiff defaults to false)");
    const body = (r) => withBlock("t", splice(splice("", "intent", r.intent), "aggregate", r.report));
    assert(checkReport(body(bad)).length === 0 && provenProblems(body(bad)).some((p) => p.includes("AC-2")) && provenProblems(body(bad)).some((p) => p.includes("Not verified")), "proven: a complete ❌ report passes --check but not --proven");
    assert(provenProblems(body(part)).some((p) => p.includes("Blocked")), "proven: a ⛔ verdict is not proven");
    assert(provenProblems(body(ok)).length === 0 && provenProblems(body(skip)).length === 0, "proven: ✅ and ⚠️ are proven");
    assert(provenProblems(body(ok), [], { head: "abcdef1999" }).length === 0, "proven: a report on the live head is proven");
    const browser = (env, sha = "abcdef1") => withBlock("t", splice(splice("", "intent", ok.intent), "aggregate", `## ✅ Verified — x\n\n<sub>\`${sha}\` · ${env} · 0 findings · updated now</sub>\n\n<details><summary>Details</summary>\n\nlong hidden text that goes past forty characters easily\n\n</details>`));
    assert(browserProblems(browser("preview"), [], { head: "abcdef1999" }).length === 0, "browser: a preview run on the head passes");
    assert(browserProblems(body(ok), [], { head: "abcdef1999" }).some((p) => p.includes("checks-only")), "browser: a checks-only report is not a browser run");
    assert(browserProblems(browser("local"), [], { head: "abcdef1999" }).some((p) => p.includes("local")), "browser: a local run is not a preview run");
    assert(browserProblems(browser("preview", "1234567"), [], { head: "abcdef1999" }).some((p) => p.includes("1234567")), "browser: a preview run on an older commit is not proof of the head");
    assert(browserProblems("no report here").some((p) => p.includes("no browser report")), "browser: no aggregate fails");
    assert(provenProblems(body(ok), [], { head: "1234567aaa" }).some((p) => p.includes("abcdef1") && p.includes("1234567")), "proven: a report on an older commit is not proof of the head");
    assert(provenProblems(body(skip), [], { head: "1234567aaa" }).some((p) => p.includes("names no commit")), "proven: a report with no commit cannot be tied to the head");
    // --run: provenance shows in the report; the runner reads real exit codes in a real repo.
    assert(/\| hand \|/.test(ok.report) && /Recorded by \|/.test(ok.report) && /\*\*AC-1 was recorded by hand, not run by the script\*\*/.test(ok.report) && /\*\*AC-2 was recorded by hand/.test(ok.report), "checks-only: a typed result is labelled hand and listed for a human");
    assert(/\| run-checks \|/.test(skip.report) && !/Recorded by hand/.test(skip.report), "checks-only: a run-checks status is labelled run-checks");
    assert(evidenceOf("\x1b[32m 3 passed\x1b[0m\n", 0) === "3 passed" && evidenceOf("ok\nwrote /tmp/x.log\n", 0) === "ok" && evidenceOf("", 2) === "exit 2" && evidenceOf(" Tests  1 failed | 45 passed (46)\n ⎯⎯⎯⎯[2/2]⎯\n Duration  443ms\n", 1) === "Tests 1 failed | 45 passed (46)" && evidenceOf("FAIL a > b\nTests 1 failed (1)\nFAIL x\n", 1) === "Tests 1 failed (1)", "run: evidence is the runner's summary line, else the last clean line, never a local path");
    const repo = mkdtempSync(join(tmpdir(), "vc-run-"));
    const g = (...a) => { const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { cwd: repo, encoding: "utf8" }); if (r.status) throw new Error(r.stderr); };
    try {
      g("init", "-q", "-b", "main");
      writeFileSync(join(repo, "lib.js"), "module.exports = () => 'tmp';\n");
      g("add", "."); g("commit", "-qm", "base");
      g("switch", "-qc", "fix");
      writeFileSync(join(repo, "lib.js"), "module.exports = () => process.env.TEMP || 'tmp';\n");
      writeFileSync(join(repo, "lib.test.js"), "process.env.TEMP = 'T';\nif (require('./lib')() !== 'T') { console.log('1 failed'); process.exit(1); }\nconsole.log('1 passed');\n");
      g("add", "."); g("commit", "-qm", "fix");
      const runs = recordRuns({ "AC-1": "node lib.test.js", "AC-2": "node -e 'process.exit(3)'" }, { cwd: repo, base: "main" });
      assert(runs["AC-1"].before === "fail" && runs["AC-1"].after === "pass" && runs["AC-1"].by === "run" && /base: 1 failed → head: 1 passed/.test(runs["AC-1"].evidence), `run: the new test fails on the base and passes on the head (${JSON.stringify(runs["AC-1"])})`);
      assert(runs["AC-2"].after === "fail" && runs["AC-2"].evidence.includes("exit 3"), "run: a non-zero exit is a fail");
      const rep = checksReport(plan, runs);
      assert(rep.verdict === "❌ Not verified" && /executed every command and read its exit code; none was typed by hand/.test(rep.report) && !/Recorded by \|/.test(rep.report) && !/recorded by hand/.test(rep.report), "run: script-recorded runs say so once, with no Recorded by column");
      const after = recordRuns({ "AC-1": "node lib.test.js" }, { cwd: repo });
      assert(after["AC-1"].after === "pass" && after["AC-1"].before === undefined, "run: without --base only the head runs");
      const list = spawnSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).stdout.trim().split("\n");
      assert(list.length === 1, "run: the base worktree is removed afterwards");
    } finally { rmSync(repo, { recursive: true, force: true }); }
    }
    assert(!checkLocal({ intent, report }).some((p) => p.includes("AC-2")), "local gate: an api: AC ⏭️ (tests-only) under ✅ stays allowed");
    const marked = applyMarks(fx("open", "intent.md"), { "AC-2": { status: "✅" } });
    assert(marked.includes("- ✅ AC-2 [api:PUT /api/notification-settings] An empty") && marked.split("\n").length === fx("open", "intent.md").split("\n").length, "local gate: --marks --local sets only the leading mark");
    // local gate: the /aw brief's own AC shapes, which aw-verify copies verbatim into intent.md
    const one = (line) => checkLocal({ intent: `## Acceptance criteria\n${line}\n`, report });
    const ok = (line, status = "✅") => { const r = parseIntent(line, { local: true }); return r.length === 1 && r[0].id === "AC-1" && r[0].kind === "ui" && r[0].target === "/x" && r[0].text === "text" && r[0].status === status; };
    assert(ok("- ✅ AC-1 (covers: R1) [ui:/x] — text") && one("- ✅ AC-1 (covers: R1) [ui:/x] — text").length === 0, "local gate: a (covers: …) AC with a ` — ` separator parses and passes");
    assert(ok("- [x] ✅ AC-1 (covers: R1) [ui:/x] — text") && ok("- [ ] ✅ AC-1 [ui:/x] - text") && ok("  - ✅ AC-1 [ui:/x]: text"), "local gate: a checkbox, a `-` or `:` separator, and indentation parse");
    assert(ok("- ⏭ AC-1 [ui:/x] text", "⏭️") && ok("- ✅️ AC-1 [ui:/x] text"), "local gate: a mark with or without U+FE0F parses, ⏭ as ⏭️");
    assert(one("- [x] AC-1 (covers: R1) [ui:/x] — text").some((p) => p.includes("still ⬜") && p.includes("AC-1")) && one("- [ ] AC-1 (covers: R1) [ui:/x] — text").some((p) => p.includes("still ⬜") && p.includes("AC-1")), "local gate: a checkbox AC with no mark is counted and open, never \"no criterion\"");
    assert(checkLocal({ intent: intent + "- [ ] ✅ AC-3 (covers: R2) — checked by hand\n", report }).some((p) => p.includes("AC-3") && p.includes("tag")), "local gate: an untagged checkbox (covers: …) AC is named untagged");
    assert(checkLocal({ intent: intent + "- ⏭ AC-3 [ui:/y] text\n", report }).some((p) => p.includes("AC-3") && p.includes("caps the run")), "local gate: a ⏭ (no U+FE0F) ui: AC is counted, never skipped");
    const covered = applyMarks("- [ ] AC-1 (covers: R1) [ui:/x] — text\n- [x] ⏭ AC-2 [api:GET /y] text", { "AC-1": { status: "✅" }, "AC-2": { status: "❌" } }, { local: true });
    assert(covered === "- [ ] ✅ AC-1 (covers: R1) [ui:/x] — text\n- [x] ❌ AC-2 [api:GET /y] text", "local gate: --marks --local sets only the leading mark on the (covers: …) and checkbox forms");
    assert(checkLocal({ intent, report }, { ui: true }).some((p) => p.includes("Intent step") && !p.includes("ui-verify author")), "local gate: a missing specs.md points at the step that writes it");
    assert(checkLocal({ intent: intent + "  - ✅ AC-3 checked by hand, no tag\n", report }).some((p) => p.includes("AC-3") && p.includes("tag")) && applyMarks("  - AC-1 [ui:/x] text", { "AC-1": { status: "✅" } }, { local: true }) === "  - ✅ AC-1 [ui:/x] text", "local gate: an indented AC is counted when untagged and marked in place");
    for (const odd of ["1. ⬜ AC-9 [ui:/x] text", "- **AC-9** [ui:/x] text", "- ⬜  AC-9 [ui:/x] text", "- ⬜AC-9 [ui:/x] text", "- 🚀 ⬜ AC-9 [ui:/x] text", "- [] AC-9 [ui:/x] text", "- ⬜ AC\u20119 [ui:/x] text", "- ⬜ AC-9 [UI:/x] text"]) {
      assert(checkLocal({ intent: `${intent}${odd}\n`, report }).some((p) => p.includes("AC-9") && p.includes("not in the")), `local gate: an AC line the parser rejects is reported, never skipped: ${odd}`);
    }
    assert(checkLocal({ intent: `${intent}- AC-1 later untagged copy\n`, report }).some((p) => p.includes("AC-1") && p.includes("not in the")), "local gate: an untagged line that reuses a tagged ID is still reported");
    assert(!checkLocal({ intent: `${intent}- see AC-7 for the toggle\n1. Step one mentions AC-8\n`, report }).some((p) => p.includes("not in the")), "local gate: an AC named mid-sentence is not a criterion line");
    const run = mkdtempSync(join(tmpdir(), "vc-local-"));
    writeFileSync(join(run, "intent.md"), "- [ ] AC-1 (covers: R1) [ui:/x] — text\n"); writeFileSync(join(run, "report.md"), report);
    const markedCli = cli("--local", run, "--marks", '{"AC-1":{"status":"✅"}}');
    assert(markedCli.status === 0 && readFileSync(join(run, "intent.md"), "utf8") === "- [ ] ✅ AC-1 (covers: R1) [ui:/x] — text\n" && cli("--check", "--local", run).status === 0, `local gate: the CLI marks and passes the (covers: …) form: ${markedCli.stderr}`);
    assert(parseIntent("- ⏭ AC-1 [ui:/x] text\n- [x] AC-2 [ui:/x] text").length === 0, "PR gate: the strict line grammar is unchanged");
    const intentUi = "<details><summary>📋 Acceptance criteria — 1 criterion</summary>\n\n| | Criterion | Proof |\n| :-- | :-- | :-- |\n| ⏭️&nbsp;AC‑1 | does x | ui:/x · tests |\n\n</details>";
    const agg = "## ✅ Verified — does x\n\nWorks.\n\n<details><summary>Details</summary>\n\nmore\n\n</details>";
    assert(checkReport(withBlock("t", splice(splice("", "intent", intentUi), "aggregate", agg))).some((p) => p.includes("caps the run")), "PR gate: a ui: AC ⏭️ under ✅ fails");
  }
  // Media provenance and freshness (the stale-media case: dash0hq/dash0#30978, #30955, #30951 —
  // a proof re-stamped on a new head without recapturing the screenshots it still shows).
  {
    const img = (alt, path = `${url}/a.png`) => `<img src="${path}" width="420" alt="${alt}">`;
    const okImg = `## ✅ Verified — x\n\n${img("The chart renders inline · AC-1 · 076fafc")}\n\n<sub>\`076fafc\` · preview · 0 findings · updated now</sub>\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`;
    assert(mediaItems(okImg)[0].sha === "076fafc" && mediaItems(okImg)[0].ac[0] === "AC-1" && mediaItems(okImg)[0].crit === null, "mediaItems reads an <img> alt text's provenance suffix");
    const withCrit = img("x · AC-1,AC-2 · 076fafc · crit:a1b2c3d4");
    const two = mediaItems(withCrit)[0];
    assert(two.ac.join() === "AC-1,AC-2" && two.crit === "a1b2c3d4", "mediaItems reads several AC ids and an optional crit hash");
    assert(mediaItems(img("no provenance here"))[0].sha === null, "mediaItems reports no sha when the caption carries no provenance suffix");
    const mdImg = `![Placed inline · AC-1 · 076fafc](${url}/b.png)`;
    assert(mediaItems(mdImg)[0].sha === "076fafc" && mediaItems(mdImg)[0].ac[0] === "AC-1", "mediaItems reads a markdown image's alt text the same way");
    const recCaption = `▶️ ✅ <b>Place an image</b> → it renders inline · AC-1 · 076fafc\n\n${url}/c.mp4`;
    assert(mediaItems(recCaption)[0].sha === "076fafc", "mediaItems reads a recording's caption line, the nearest non-blank line above its bare URL");
    let noProv = false;
    try { splice("", "aggregate", `## ✅ Verified — x\n\n${img("no provenance")}\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`); } catch (e) { noProv = /provenance/.test(e.message); }
    assert(noProv, "splice refuses an aggregate screenshot with no provenance suffix");
    const provenAgg = splice("", "aggregate", okImg);
    assert(provenAgg.includes(img("The chart renders inline · AC-1 · 076fafc")), "splice accepts and writes a screenshot that carries its provenance suffix");
    assert(critHash("same text") === critHash("same text") && critHash("same text") !== critHash("different text") && /^[0-9a-f]{8}$/.test(critHash("x")), "critHash is stable for the same text, differs for different text, and is 8 lowercase hex characters");
    assert(mediaJustifications("intro\n\n<!-- media:unchanged-since=abc1234 — only the copy changed -->\n\nmore").length === 1
      && mediaJustifications("<!-- media:unchanged-since=abc1234 — only the copy changed -->")[0].sha === "abc1234", "mediaJustifications reads an unchanged-since marker from anywhere in the PR body");
    assert(mediaJustifications("<!-- media:unchanged-since=abc1234 —  -->").length === 0, "mediaJustifications refuses a justification with an empty reason");
    // mediaFreshnessProblems: the gate the merge gate's --media-fresh runs.
    const intentRegion = "<details><summary>📋 Acceptance criteria — 1 criterion</summary>\n\n- AC-1 [ui:/x] Saving shows a toast\n\n</details>";
    const aggAt = (sha, caption = "The chart renders inline") => withBlock("t", splice(splice("", "intent", intentRegion), "aggregate",
      `## ✅ Verified — x\n\n${img(`${caption} · AC-1 · ${sha}`)}\n\n<sub>\`${sha}\` · preview · 0 findings · updated now</sub>\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`));
    assert(mediaFreshnessProblems(aggAt("abc1234")).length === 0, "mediaFreshnessProblems: no head given means nothing to compare against, so it passes");
    assert(mediaFreshnessProblems(aggAt("abc1234"), [], { head: "abc1234def" }).length === 0, "mediaFreshnessProblems: media captured at the live head is fresh");
    const uiFiles = (sha, head) => ["components/ui/src/Card.tsx"];
    const nonUiFiles = (sha, head) => ["services/billing/charge.ts"];
    // A minimal stand-in classifier (the real one is is-ui-diff.mjs's `classify`): UI iff a path
    // sits under a "ui" directory segment. Every test below injects it alongside diffFiles, as the
    // CLI always does, so "no classify" tests only the CLI's own fail-closed fallback, below.
    const classifyUi = (files) => ({ isUI: files.some((f) => f.split("/").includes("ui")), matched: files.map((path) => ({ path })) });
    assert(mediaFreshnessProblems(aggAt("abc1234"), [], { head: "def5678aaa", diffFiles: uiFiles, classify: classifyUi }).some((p) => p.includes("touches a UI file")), "mediaFreshnessProblems: older media, and the diff since then touches a UI file, fails");
    assert(mediaFreshnessProblems(aggAt("abc1234"), [], { head: "def5678aaa", diffFiles: nonUiFiles, classify: classifyUi }).length === 0, "mediaFreshnessProblems: older media is still proof when the diff since then touches no UI file");
    const bodyWithJustification = `<!-- media:unchanged-since=abc1234 — only the breadcrumb copy changed, same layout -->\n\n${aggAt("abc1234")}`;
    assert(mediaFreshnessProblems(bodyWithJustification, [], { head: "def5678aaa", diffFiles: uiFiles, classify: classifyUi }).length === 0, "mediaFreshnessProblems: a justification naming the exact capture sha excuses a UI-touching diff");
    assert(mediaFreshnessProblems(`<!-- media:unchanged-since=zzzzzzz — unrelated -->\n\n${aggAt("abc1234")}`, [], { head: "def5678aaa", diffFiles: uiFiles, classify: classifyUi }).some((p) => p.includes("touches a UI file")), "mediaFreshnessProblems: a justification naming a different sha does not excuse this item");
    assert(mediaFreshnessProblems(aggAt("abc1234"), [], { head: "def5678aaa" }).some((p) => p.includes("no checkout")), "mediaFreshnessProblems: with no diffFiles at all, a stale item fails rather than passing silently");
    assert(mediaFreshnessProblems(aggAt("abc1234"), [], { head: "def5678aaa", diffFiles: uiFiles }).some((p) => p.includes("no checkout")), "mediaFreshnessProblems: with diffFiles but no classify (the classifier failed to load), a stale item still fails rather than guessing");
    const aggWithCrit = (sha, critHashValue) => withBlock("t", splice(splice("", "intent", intentRegion), "aggregate",
      `## ✅ Verified — x\n\n${img(`The chart renders inline · AC-1 · ${sha} · crit:${critHashValue}`)}\n\n<sub>\`${sha}\` · preview · 0 findings · updated now</sub>\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`));
    assert(mediaFreshnessProblems(aggWithCrit("abc1234", critHash("Saving shows a toast")), [], { head: "def5678aaa", diffFiles: nonUiFiles, classify: classifyUi }).length === 0, "mediaFreshnessProblems: the crit hash matches the current criterion text, so an unchanged-UI diff still passes");
    const rewordedIntent = "<details><summary>📋 Acceptance criteria — 1 criterion</summary>\n\n- AC-1 [ui:/x] Saving shows a confirmation toast\n\n</details>";
    const rewordedBody = withBlock("t", splice(splice("", "intent", rewordedIntent), "aggregate",
      `## ✅ Verified — x\n\n${img(`The chart renders inline · AC-1 · abc1234 · crit:${critHash("Saving shows a toast")}`)}\n\n<sub>\`abc1234\` · preview · 0 findings · updated now</sub>\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`));
    assert(mediaFreshnessProblems(rewordedBody, [], { head: "def5678aaa", diffFiles: nonUiFiles, classify: classifyUi }).some((p) => p.includes("criterion text has changed")), "mediaFreshnessProblems: AC-1's reworded text fails even when the file diff touches no UI file");
    assert(mediaFreshnessProblems(`<!-- media:unchanged-since=abc1234 — reworded only -->\n\n${rewordedBody}`, [], { head: "def5678aaa", diffFiles: uiFiles, classify: classifyUi }).some((p) => p.includes("criterion text has changed")), "mediaFreshnessProblems: an unchanged-since justification never excuses a changed criterion's text");
    // Replace, not append: a fresh aggregate drops the stale screenshot's URL everywhere, and
    // orphanedAssets/unpublishOrphaned are the other half (an unpublish best-effort hook). Two
    // distinct asset IDs (orphanedAssets reads only the ID segment, before any trailing path), so
    // "old" and "new" are actually told apart, unlike every other media fixture above that reuses
    // one shared `url` and only varies the appended file name.
    const oldUrl = "https://github.com/user-attachments/assets/aaaa1111old/old.png";
    const newUrl = "https://github.com/user-attachments/assets/bbbb2222new/new.png";
    const before = img("old shot · AC-1 · abc1234", oldUrl);
    const after = img("new shot · AC-1 · def5678", newUrl);
    const beforeAgg = withBlock("t", splice("", "aggregate", `## ✅ Verified — x\n\n${before}\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`));
    const afterAgg = withBlock("t", splice(splice("", "aggregate", `## ✅ Verified — x\n\n${before}\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`), "aggregate", `## ✅ Verified — x\n\n${after}\n\n<details><summary>Details</summary>\n\nmore\n\n</details>`, { replaceAll: true }));
    assert(!afterAgg.includes(oldUrl) && afterAgg.includes(newUrl), "a replaced aggregate drops the superseded screenshot's URL from the rendered body, never appends it alongside the new one");
    assert(orphanedAssets(beforeAgg, afterAgg).length === 1 && orphanedAssets(beforeAgg, afterAgg)[0].endsWith("aaaa1111old"), "orphanedAssets finds exactly the URL the replacement dropped");
    assert(orphanedAssets(beforeAgg, beforeAgg).length === 0, "orphanedAssets finds nothing when nothing was dropped");
    const prevDel = process.env.AW_MEDIA_DELETE_COMMAND;
    try {
      // The ambient environment may already export AW_MEDIA_DELETE_COMMAND for real media
      // publishing (an orb set up for `attach-media` does); the "unconfigured" assertion needs a
      // guaranteed-unset one, same as every env var the later assertions here already save, set,
      // and restore — otherwise this self-test both fails outside a blank environment and runs a
      // real delete command as a side effect of what is supposed to be a safe check.
      delete process.env.AW_MEDIA_DELETE_COMMAND;
      let unpubLogged = "";
      unpublishOrphaned([oldUrl], (m) => { unpubLogged = m; });
      assert(/still reachable on GitHub/.test(unpubLogged) && /old\.png/.test(unpubLogged), "unpublishOrphaned names what it could not actually delete when no delete command is configured");
      process.env.AW_MEDIA_DELETE_COMMAND = "echo deleting {url} >&2";
      let ran = "";
      unpublishOrphaned([oldUrl], (m) => { ran = m; });
      assert(ran === "", "unpublishOrphaned logs nothing when the configured delete command exits 0");
      process.env.AW_MEDIA_DELETE_COMMAND = "exit 3";
      let failed = "";
      unpublishOrphaned([oldUrl], (m) => { failed = m; });
      assert(/exited 3/.test(failed), "unpublishOrphaned logs a failing delete command's exit code instead of silently keeping the asset");
    } finally {
      if (prevDel === undefined) delete process.env.AW_MEDIA_DELETE_COMMAND; else process.env.AW_MEDIA_DELETE_COMMAND = prevDel;
    }
  }
  console.log(`verify-comment self-test: ${n} assertions passed`);
}

// Every flag the CLI reads; an unknown one exits 1, so a renamed flag fails loudly instead of being ignored.
export const FLAGS = ["--pr", "--repo", "--section", "--file", "--replace-all", "--to", "--dry-run", "--existing", "--seed",
  "--head", "--notice-out", "--comment-url", "--marks", "--from-plan", "--statuses", "--print", "--self-test", "--check", "--ui", "--no-upload", "--local", "--checks", "--proven", "--browser", "--run", "--base", "--test-files", "--out", "--ui-diff", "--reason", "--fold-check", "--body-file", "--media-fresh", "--repo-dir", "--surface-json", "--headline"];
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i === -1 ? undefined : args[i + 1]; };
const has = (k) => args.includes(k);

// Separate from selfTest() because it is async (uploadViaFallbackCommand spawns a process); top-level
// await works here because this file is an ES module.
async function selfTestAsync() {
  let pass = 0, fail = 0;
  const t = (name, cond) => { if (cond) pass++; else { fail++; console.error(`FAIL ${name}`); } };
  const prevCmd = process.env.AW_MEDIA_UPLOAD_COMMAND;
  try {
    delete process.env.AW_MEDIA_UPLOAD_COMMAND;
    t("uploadViaFallbackCommand: unconfigured (no AW_MEDIA_UPLOAD_COMMAND) returns null, never a made-up URL", (await uploadViaFallbackCommand("/tmp/x.png", "image/png", () => {})) === null);
    process.env.AW_MEDIA_UPLOAD_COMMAND = 'echo "https://example.invalid/assets/{file}"';
    t("uploadViaFallbackCommand: {file} is substituted and the printed URL is used", (await uploadViaFallbackCommand("a.png", "image/png", () => {})) === "https://example.invalid/assets/a.png");
    process.env.AW_MEDIA_UPLOAD_COMMAND = "exit 3";
    let logged = "";
    t("uploadViaFallbackCommand: a failing command returns null and is logged, never thrown past", (await uploadViaFallbackCommand("a.png", "image/png", (m) => { logged = m; })) === null && /exited 3/.test(logged));
    process.env.AW_MEDIA_UPLOAD_COMMAND = "echo not-a-url";
    t("uploadViaFallbackCommand: output with no http(s) URL is refused, never adopted as one", (await uploadViaFallbackCommand("a.png", "image/png", () => {})) === null);
  } finally {
    if (prevCmd === undefined) delete process.env.AW_MEDIA_UPLOAD_COMMAND; else process.env.AW_MEDIA_UPLOAD_COMMAND = prevCmd;
  }
  console.log(`verify-comment self-test (async): ${pass} passed, ${fail} failed`);
  return fail === 0;
}

const isMain = process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url);
if (isMain && args.includes("--self-test")) {
  selfTest();
  const ok = await selfTestAsync();
  if (!ok) process.exit(1);
}
else if (isMain) {
  try {
    const unknown = args.find((a) => a.startsWith("--") && !FLAGS.includes(a));
    if (unknown) throw new Error(`unknown flag ${unknown}`);
    const checksArg = opt("--checks");
    if (checksArg) {
      if (!opt("--from-plan")) throw new Error("--checks needs --from-plan <plan.md>");
      const planMd = (() => { try { return readFileSync(opt("--from-plan"), "utf8"); } catch (e) { if (e.code === "ENOENT") throw Object.assign(new Error(`no brief at ${opt("--from-plan")}`), { code: 3 }); throw e; } })();
      let runs = JSON.parse(checksArg.trim().startsWith("{") ? checksArg : readFileSync(checksArg, "utf8"));
      if (has("--run")) {
        const commands = Object.fromEntries(Object.entries(runs).map(([id, r]) => [id, typeof r === "string" ? r : r?.command]));
        const missing = Object.entries(commands).filter(([, c]) => !c).map(([id]) => id);
        if (missing.length) throw new Error(`--run needs a command for ${missing.join(", ")} ({"AC-1": "<command>"})`);
        const tf = opt("--test-files");
        runs = recordRuns(commands, { base: opt("--base") ?? null, testFiles: tf ? tf.split(",").map((s) => s.trim()).filter(Boolean) : null });
        const dest = opt("--out") ?? (opt("--local") ? join(opt("--local"), "runs.json") : null);
        if (dest) writeFileSync(dest, JSON.stringify(runs, null, 2) + "\n");
        for (const [id, r] of Object.entries(runs)) console.error(`${id}: before ${r.before ?? "n/a"} · after ${r.after} — ${r.evidence}`);
      }
      const out = opt("--local");
      // `--ui-diff yes` means this diff DOES touch a UI file (computed by the caller with is-ui-diff.mjs,
      // per rules/checks-mode.md Step 1); checks mode is then a deliberate, named skip of browser
      // verification and needs `--reason`, never a silent stand-in for a failed login or missing browser.
      const uiDiffArg = opt("--ui-diff");
      if (uiDiffArg !== undefined && !["yes", "no"].includes(uiDiffArg)) throw new Error(`--ui-diff "${uiDiffArg}" is not yes or no`);
      const uiDiff = uiDiffArg === "yes";
      if (uiDiff && !opt("--reason")) throw new Error("--ui-diff yes needs --reason \"<why browser verification did not run>\" — checks mode is never a silent fallback for a failed login, missing credentials, or missing browser (rules/checks-mode.md)");
      const { intent, report, verdict } = checksReport(planMd, runs, { head: opt("--head") ?? null, updated: out || has("--print") ? new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC" : "{{UPDATED}}", uiDiff, skipReason: opt("--reason") ?? null, headline: opt("--headline") ?? null });
      if (has("--print")) { process.stdout.write(`${intent}\n\n${report}\n`); process.exit(0); }
      if (out) {
        writeFileSync(join(out, "intent.md"), intent + "\n");
        writeFileSync(join(out, "report.md"), report + "\n");
        console.log(`wrote ${join(out, "intent.md")} and ${join(out, "report.md")} — ${verdict}`);
        process.exit(0);
      }
      if (!opt("--pr")) throw new Error("--checks needs --pr, --local <dir>, or --print");
      if (!opt("--head")) throw new Error("--checks --pr needs --head <sha>: the commit the runs were recorded on, which the merge gate compares with the PR head");
      console.log(upsert({ pr: opt("--pr"), repo: opt("--repo"), section: "intent", content: intent, replaceAll: false, to: opt("--to") ?? "auto" }));
      console.log(upsert({ pr: opt("--pr"), repo: opt("--repo"), section: "aggregate", content: report, replaceAll: true, to: opt("--to") ?? "auto" }));
      process.exit(0);
    }
    const local = opt("--local");
    if (local) {
      const read = (f) => { try { return readFileSync(join(local, f), "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
      const marksArg = opt("--marks");
      if (has("--check")) {
        const problems = checkLocal({ intent: read("intent.md"), report: read("report.md"), specs: read("../specs.md") !== null }, { ui: has("--ui") });
        if (problems.length) { console.error(`verify-comment: the local run is incomplete (${local}):\n${problems.map((p) => `  - ${p}`).join("\n")}`); process.exit(1); }
        console.log("local report complete: every criterion marked, report in the template shape" + (has("--ui") ? ", specs.md present" : ""));
        process.exit(0);
      }
      if (!marksArg) throw new Error("--local takes --check or --marks");
      const intent = read("intent.md");
      if (intent === null) throw new Error(`no intent.md in ${local}`);
      const marks = JSON.parse(marksArg.trim().startsWith("{") ? marksArg : readFileSync(marksArg, "utf8"));
      writeFileSync(join(local, "intent.md"), applyMarks(intent, marks, { local: true }));
      console.log(`marked ${Object.keys(marks).join(", ")} in ${join(local, "intent.md")}`);
      process.exit(0);
    }
    if (has("--fold-check")) {
      const bodyFile = opt("--body-file");
      let body;
      if (bodyFile) {
        body = readFileSync(bodyFile === "-" ? 0 : bodyFile, "utf8");
      } else {
        if (!opt("--pr")) throw new Error("--fold-check needs --pr <n|url> or --body-file <path>");
        const foldPr = String(opt("--pr"));
        const num = foldPr.match(/(\d+)\/?$/)?.[1];
        if (!num) throw new Error(`cannot read a PR number from "${foldPr}"`);
        const slug = opt("--repo") || foldPr.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1] || gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
        body = Buffer.from(gh(["api", `repos/${slug}/pulls/${num}`, "--jq", ".body // \"\" | @base64"]).trim(), "base64").toString("utf8");
      }
      const { ok, mediaCount, hidden } = foldCheck(body);
      if (!ok) { console.error(`verify-comment: FOLD_CHECK: failed — this media is folded inside a collapsed section a reviewer must click to see: "${hidden}". Move at least one image or video above the first <details> block, or under the media strip's "+N more" fold (rules/pr-comment.md § Media strip)`); process.exit(1); }
      console.log(mediaCount === 0 ? "FOLD_CHECK: ok (no media in this PR)" : `FOLD_CHECK: ok (${mediaCount} media reference${mediaCount === 1 ? "" : "s"}, none hidden)`);
      process.exit(0);
    }
    if (has("--check")) {
      if (!opt("--pr")) throw new Error("--check needs --pr");
      const checkPr = String(opt("--pr"));
      const num = checkPr.match(/(\d+)\/?$/)?.[1];
      if (!num) throw new Error(`cannot read a PR number from "${checkPr}"`);
      const slug = opt("--repo") || checkPr.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1] || gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
      const body = Buffer.from(gh(["api", `repos/${slug}/pulls/${num}`, "--jq", ".body // \"\" | @base64"]).trim(), "base64").toString("utf8");
      const comments = gh(["api", `repos/${slug}/issues/${num}/comments`, "--paginate", "--jq", ".[] | (.body | @base64)"]).split("\n").filter(Boolean).map((b) => Buffer.from(b, "base64").toString("utf8")).reverse();
      const liveHead = has("--proven") || has("--browser") || has("--media-fresh") ? gh(["api", `repos/${slug}/pulls/${num}`, "--jq", ".head.sha"]).trim() : null;
      let mediaProblems = [];
      if (has("--media-fresh")) {
        const repoDir = opt("--repo-dir") || process.cwd();
        const diffFiles = existsSync(join(repoDir, ".git")) ? gitDiffFiles(repoDir) : null;
        let classifyFn = null;
        if (diffFiles) {
          try {
            const { classify } = await import(pathToFileURL(isUiDiffScript()).href);
            const surfaceArg = opt("--surface-json");
            const surface = surfaceArg ? JSON.parse(surfaceArg) : null;
            classifyFn = (files) => classify(files, surface);
          } catch (e) { console.error(`verify-comment: --media-fresh could not load the ui-verify UI-file classifier (${e.message}); a stale item cannot be confirmed fresh and will be refused`); }
        }
        mediaProblems = mediaFreshnessProblems(body, comments, { head: liveHead, diffFiles, classify: classifyFn });
      }
      const problems = [...checkReport(body, comments, { ui: has("--ui") }), ...(has("--proven") ? provenProblems(body, comments, { head: liveHead }) : []), ...(has("--browser") ? browserProblems(body, comments, { head: liveHead }) : []), ...mediaProblems];
      if (problems.length) { console.error(`verify-comment: the PR's report is incomplete:\n${problems.map((p) => `  - ${p}`).join("\n")}`); process.exit(1); }
      console.log("report complete: intent region ticked, aggregate in the template shape" + (has("--ui") ? ", ui-verify spec present" : "") + (has("--proven") ? ", every criterion proven" : "") + (has("--browser") ? ", browser run on the preview at the head" : "") + (has("--media-fresh") ? ", media fresh at the head" : ""));
      process.exit(0);
    }
    const fromPlan = opt("--from-plan");
    const section = opt("--section") ?? (fromPlan ? "intent" : undefined);
    const file = opt("--file");
    const marksArg = opt("--marks");
    const marks = marksArg ? JSON.parse(marksArg.trim().startsWith("{") ? marksArg : readFileSync(marksArg, "utf8")) : null;
    if (!section || (!file && !marks && !fromPlan)) throw new Error("--section and --file (or --marks, or --from-plan) are required");
    const statusArg = opt("--statuses");
    const statuses = statusArg && statusArg.trim() ? JSON.parse(statusArg.trim().startsWith("{") ? statusArg : readFileSync(statusArg, "utf8")) : null;
    if (fromPlan && section !== "intent") throw new Error("--from-plan writes the intent section only");
    const planText = (p) => { try { return readFileSync(p, "utf8"); } catch (e) { if (e.code === "ENOENT") { const n = new Error(`no brief at ${p}`); n.code = 3; throw n; } throw e; } };
    let content = marks ? "" : fromPlan ? intentFromPlan(planText(fromPlan), { statuses }) : readFileSync(file === "-" ? 0 : file, "utf8");
    if (has("--print")) { process.stdout.write(content + "\n"); process.exit(0); }
    const replaceAll = has("--replace-all");
    const to = opt("--to") ?? "auto";
    if (has("--dry-run")) {
      if (!["auto", "body", "comment"].includes(to)) throw new Error(`unknown --to "${to}" (expected auto, body, comment)`);
      const existingPath = opt("--existing");
      const read = (p) => (p ? readFileSync(p === "-" ? 0 : p, "utf8") : "");
      const prBody = read(existingPath);
      const seedPath = opt("--seed");
      const existing = to === "body" ? (bodyBlock(prBody) || read(seedPath)) : prBody;
      const head = opt("--head") ?? null;
      const block = splice(existing, section, content, { replaceAll, head, where: to === "body" ? "body" : "comment", marks });
      const noticeOut = opt("--notice-out");
      if (noticeOut) {
        if (!opt("--comment-url")) throw new Error("--notice-out needs --comment-url");
        const notice = existing ? flipNotice(existing, section, block, opt("--comment-url"), head) : null;
        if (notice) writeFileSync(noticeOut, notice); else rmSync(noticeOut, { force: true });
      }
      process.stdout.write(to === "body" ? withBlock(prBody, block) : block);
    } else {
      if (!opt("--pr")) throw new Error("--pr is required unless --dry-run");
      if (section === "aggregate" && content && !marks && !visibleBody(content)) { console.error("refused: the aggregate shows only its headline and collapsed blocks. Put the verdict summary, what needs a human and the findings in the open, above Details (report.md.template); a reviewer who sees only closed sections learns nothing"); process.exit(1); }
      if (!has("--no-upload") && content) {
        const slug = opt("--repo") || opt("--pr").match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1] || gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
        content = await uploadMedia(content, { slug, baseDirs: [process.cwd(), ...(file && file !== "-" ? [dirname(resolve(file))] : [])] });
      }
      const rel = content ? relativeMediaLine(content) : null;
      if (rel) { console.error(`refused: ${rel} is a local media path that was not uploaded (missing file, over 10 MB, no token, or --no-upload). Upload it or say "not attached (<reason>)"`); process.exit(1); }
      console.log(upsert({ pr: opt("--pr"), repo: opt("--repo"), section, content, replaceAll, to, marks }));
    }
  } catch (e) {
    console.error(`verify-comment: ${e.message}`);
    process.exit(e.code === 2 ? 2 : e.code === 3 ? 3 : 1);
  }
}
