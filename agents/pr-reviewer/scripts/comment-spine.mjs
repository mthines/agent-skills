#!/usr/bin/env node
// The shared vocabulary of the two pr-reviewer output surfaces.
//
// Why this module exists: the report and the inline findings are the same reviewer speaking, and a
// reader who learns one should already know the other. That only holds if the severity glyphs, the
// attribution footer, the caps, and the button markup have exactly ONE definition — a second copy
// drifts on the first edit that touches only one surface, which is how the two surfaces came to
// share no visual vocabulary at all (no shared footer, glyphs on the report only, a title on
// neither).
//
// Both renderers import this. Nothing here reads argv, stdin, or the filesystem; it is pure so a
// caller cannot get a different vocabulary by calling it differently.
//
// The division of labour with each renderer: this file owns what the two surfaces AGREE on, each
// renderer owns its own layout. A constant used by one surface only does not belong here.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Severity tiers, worst first. Order is load-bearing: `worstTier` and the tally both rely on it. */
export const TIERS = ["critical", "high", "medium", "low"];

/**
 * The tier glyph set. Already the report's vocabulary before this module existed (the accordion's
 * severity tally); the inline surface now uses the same four, which is most of what makes the two
 * read as one system.
 */
export const TIER_GLYPH = { critical: "🔴", high: "🟠", medium: "🟡", low: "⚪" };

/** The verdict glyph on the report headline. Not a tier — a whole-run state. */
export const VERDICT_GLYPH = { PASS: "✅", WARN: "⚠️", FAIL: "❌" };
export const VERDICTS = Object.keys(VERDICT_GLYPH);

/** Conventional-Comments prefixes this reviewer emits (`conventional-comments.md § Category`). */
export const CONV_PREFIXES = ["praise", "nitpick", "suggestion", "issue", "question"];

/**
 * Prefixes that carry a claim — the ones that get a title, an `Evidence:` line, a fix fence, a
 * fingerprint marker, and a fix button. The rest are one-liners and stay one-liners: a title on a
 * `nitpick` costs more vertical space than the nitpick is worth, which is the whole reason the
 * inline surface was kept terse in the first place.
 */
export const CLAIM_PREFIXES = ["issue", "suggestion"];

// ── caps ─────────────────────────────────────────────────────────────────────────────────────────
//
// The title takes 60 of the old 240-char prose budget and the prose drops to 200, so the posted
// total is ~20 chars above where it was rather than 60 — the title replaces the opening clause that
// used to do its job badly, it does not add to it.
export const TITLE_MAX = 60;
export const PROSE_MAX = 200;
/**
 * The `(unverified: …)` tag on line 1. Short because line 1 is the only part of a comment that is
 * always read, and because the agent body's own 320-char line-1 ceiling budgets for
 * `title + decoration + prose` and nothing else.
 */
export const UNVERIFIED_MAX = 40;
export const EVIDENCE_MAX = 180;
export const EVIDENCE_REFS_MAX = 3;
/** Words in one evidence reference's parenthetical note. A/B rounds 3 and 5: render-comment.mjs
 *  enforced 5 as a literal that `--shape-caps` never printed, so verifiers that pasted the caps
 *  still wrote 6–9-word notes and spent a self-check round on each (7 rejections in round 5). */
export const EVIDENCE_NOTE_MAX_WORDS = 5;
export const FENCE_MAX_LINES = 10;
export const GATE_DETAILS_MAX = 120;

/** A 7-char sha, everywhere. Both surfaces render the same length or neither is trustworthy. */
export const SHA7 = /^[0-9a-f]{7}$/;
/** A review lens name as it appears in a footer: a file or directory stem, never markup. */
export const LENS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Where the footer's one link points. */
export const AGENT_URL =
  "https://github.com/mthines/agent-skills/blob/main/agents/pr-reviewer.md";

/** The reviewer's own name, as it appears to a reader. One spelling, both surfaces. */
export const AGENT_NAME = "pr-reviewer";

/**
 * The worst tier present in a findings array, or null for an empty one.
 * Drives the report headline's glyph, so it must agree with the tally beneath it.
 */
export function worstTier(findings) {
  for (const tier of TIERS) {
    if (findings.some((f) => f.tier === tier)) return tier;
  }
  return null;
}

/**
 * `🟠 high` — the glyph paired with its word, always.
 *
 * WCAG 1.4.1: a glyph alone is not a state. The report's severity line used to render
 * `🔴 3 · 🟠 1`, which a reader who does not already know the mapping cannot read at all and a
 * screen reader announces as four colour names. The word is what makes the glyph a scanning aid
 * rather than the only carrier of the meaning.
 */
export function tierBadge(tier) {
  if (!TIERS.includes(tier)) throw new Error(`unknown tier: ${JSON.stringify(tier)}`);
  return `${TIER_GLYPH[tier]} ${tier}`;
}

/**
 * The review worklist a run leaves behind: every review thread still open after it posted.
 *
 * `openThreads` are the threads open BEFORE this run posted (Step 1.0, after Step 2.9c resolved
 * what it could); `findings` and `notes` are the threads this run just opened. Blocking counts the
 * blocking subset of the first two — a note is never blocking. One formula, imported by both the
 * report renderer (the `Progress` row's current point) and finalize.mjs (the `round` the
 * PR-state record stores for the next run's line), so the two cannot drift.
 * @param {{ openThreads?: any[], findings?: any[], notes?: any[] }} lists
 * @returns {{ open: number, blocking: number }}
 */
export function worklistCounts({ openThreads = [], findings = [], notes = [] } = {}) {
  const blocking = openThreads.filter((t) => t?.blocking === true).length
    + findings.filter((f) => f?.blocking === true).length;
  return { open: openThreads.length + findings.length + notes.length, blocking };
}

/** `🔴 3 critical · 🟠 1 high` — zero tiers omitted, order fixed by TIERS. */
export function tierTally(counts) {
  return TIERS
    .filter((t) => Number.isInteger(counts?.[t]) && counts[t] > 0)
    .map((t) => `${TIER_GLYPH[t]} ${counts[t]} ${t}`)
    .join(" · ");
}

/**
 * The attribution footer. ONE string, both surfaces.
 *
 * This is the single cue that makes a report and an inline comment read as the same reviewer, and
 * before this function neither surface had it: the report's was collapsed inside `Review details`
 * (so a reader of the closed report saw no attribution and no commit) and the inline comments had
 * none at all — which matters most exactly where an inline comment is usually read, in a
 * notification email with no surrounding page to identify the author.
 *
 * What is shared is the **identity** half — `` `pr-reviewer` · commit `<sha>` `` — and it is
 * byte-identical on both surfaces. Everything after it is the report's, because it is either
 * something only the report knows (`run`, the run mode / delta phrase; `at`, the rewrite stamp) or
 * something that reads as noise repeated per finding (`docs`).
 *
 * **`docs` is report-only, and off by default.** The methodology link belongs once per review, on
 * the object that *is* the review — a reader asking "how were these produced" is asking about the
 * run, not about the one finding in front of them. Repeating it on every inline comment spent a
 * third of a one-line footer restating the same link 4–20 times on a busy PR, and pushed the commit
 * sha (which is load-bearing, below) further from the eye. Defaulting it OFF rather than having the
 * inline renderer opt out is deliberate: a surface has to *ask* for the link, so a new one cannot
 * inherit it by omission, and the inline footer cannot silently regain it in a refactor.
 *
 * The `commit \`<sha>\`` substring is load-bearing provenance, not decoration: a sticky is an issue
 * comment and has no `commit_id`, so this is the only record of what was reviewed — and it is what
 * `pr-reviewer`'s own fallback rung reads to recover a delta baseline when its state record is
 * unusable (`reviewer-report-ingest.md § Footer SHA`). Keep it matchable by that substring alone.
 */
export function footerLine({ sha, run = null, at = null, docs = false, lens = null }) {
  if (!SHA7.test(String(sha))) {
    throw new Error(`footer sha must be exactly 7 lowercase hex chars, got ${JSON.stringify(sha)}`);
  }
  const parts = [`\`${AGENT_NAME}\``, `commit \`${sha}\``];
  // The lens that raised the finding, after the commit so the identity prefix stays byte-stable.
  // Inline-only: a report has no single lens, and `run` is the report's own phrase.
  if (lens) {
    if (!LENS_NAME.test(String(lens))) {
      throw new Error(`footer lens must match ${LENS_NAME}, got ${JSON.stringify(lens)}`);
    }
    parts.push(`lens \`${lens}\``);
  }
  if (run) parts.push(String(run));
  if (docs) parts.push(`[how these findings are produced](${AGENT_URL})`);
  // The freshness stamp. `at` is an object `{ datetime, display }`: `datetime` is a full ISO-8601
  // UTC instant, `display` a human fallback (e.g. `Sep 4, 2026 9:12am`). GitHub renders
  // `<relative-time>` LIVE in a comment body ("2 hours ago", auto-refreshing, matching the comment
  // header) and, when its user-content sanitizer strips the custom element, the reader still sees
  // the `display` fallback between the tags. Either way a real timestamp shows — never a bare
  // "updated  UTC". Only the report passes `at` (the inline footer omits it), so this is a
  // report-only render on the shared builder, exactly like `docs`. A plain string is still accepted
  // for backwards compatibility with any caller that has not moved to the object form.
  if (at) {
    if (typeof at === "object" && at.datetime) {
      parts.push(`updated <relative-time datetime="${at.datetime}">${at.display} UTC</relative-time>`);
    } else {
      parts.push(`updated ${at} UTC`);
    }
  }
  return `<sup>${parts.join(" · ")}</sup>`;
}

/**
 * A URL fit to sit inside `](…)`: http(s), and only RFC 3986 characters. A literal `)` ends the
 * markdown link, and a backtick opens a code span that escapes the rest of the markup.
 */
export function assertBareUrl(url) {
  const u = String(url);
  if (!/^https?:\/\//.test(u)) throw new Error(`url must be http(s), got ${JSON.stringify(u.slice(0, 60))}`);
  if (/[)\s]/.test(u)) throw new Error("url must be bare (no spaces or ')') — percent-encode it");
  const illegal = [...u].find((c) => !/[A-Za-z0-9\-._~:/?#[\]@!$&'*+,;=%]/.test(c));
  if (illegal !== undefined) {
    throw new Error(`url contains ${JSON.stringify(illegal)}, which is not a legal URL character — percent-encode it`);
  }
}

/**
 * The last gate before a body is posted: does this text still look like renderer output?
 *
 * Every other guard in this pipeline runs **before** the renderer writes to stdout. That is enough
 * on the `gh` path, which posts the bytes from a file (`--field body=@/tmp/report-body.md`), but
 * not on the MCP path, where the body has to travel through a tool-call argument — a copy no shell
 * performs and nothing downstream re-checks. On #165 that copy arrived HTML-escaped and wrapped in
 * a code span, on both surfaces, and every upstream guard had already passed.
 *
 * So this function takes the FINAL text, not a payload, and is meant to be run on whatever is
 * actually about to be written. It is exported as a CLI (`node comment-spine.mjs --check <file>`)
 * for exactly that reason.
 *
 * Fenced regions are excluded first: a ``` fence contains a double backtick as a substring, and a
 * quoted diff can legitimately contain anything at all.
 */
export function assertPostable(where, body) {
  const s = String(body);
  const bare = s.replace(/^```[\s\S]*?^```/gm, "");

  // 1. Escaped inline HTML. The renderers emit `<a>`, `<picture>`, `<source>`, `<img>`, `<details>`,
  //    `<summary>`, `<sup>` and `<br>` raw; an escaped form means something re-encoded the markup in transit.
  for (const sig of ["&lt;picture", "&lt;source", "&lt;a href", "&gt;&lt;", "&lt;img", "&lt;/a&gt;", "&lt;details", "&lt;summary", "&lt;sup", "&lt;br"]) {
    if (bare.includes(sig)) {
      throw new Error(`${where} carries escaped inline HTML (${sig}) — the markup was re-encoded`
        + " after the renderer wrote it; post the renderer's bytes verbatim");
    }
  }

  // 2. A backtick inside an href. Fatal for the reason assertBareUrl now rejects it, and worth
  //    checking again here because this sees the assembled body, including any hand-added slot.
  const hrefs = bare.match(/href="[^"]*"/g) ?? [];
  for (const h of hrefs) {
    if (h.includes("`")) {
      throw new Error(`${where} has a backtick inside an href (${h.slice(0, 60)}…) — it closes the`
        + " attribute and opens a code span, which escapes the surrounding markup");
    }
  }

  // 3. A link caged in a code span, in either direction: the whole link wrapped, or a stray
  //    backtick opening right after `](`. Both render as dead monospace text.
  const caged = bare.match(/``?\s*\[[^\]]*\]\([^)]*\)\s*``?/g);
  if (caged) throw new Error(`${where} traps a markdown link inside a code span: ${caged[0].slice(0, 90)}`);
  const cagedUrl = bare.match(/\]\(\s*`/);
  if (cagedUrl) {
    throw new Error(`${where} opens a code span inside a link target — the url must sit bare`
      + " between the parentheses");
  }
}

/**
 * `path:line` → an inline-code anchor, or a real link when a permalink is available.
 *
 * Never accept a pre-built markdown link from a caller: that is how a link once shipped caged
 * inside a code span and rendered as dead monospace text.
 */
export function anchor({ path, line, url }) {
  if (!path || String(path).trim() === "") throw new Error("anchor.path is required");
  if (String(path).includes("`")) throw new Error("anchor.path must not contain a backtick");
  if (line !== undefined && line !== null && !/^\d+(,\d+)*$/.test(String(line))) {
    throw new Error(`anchor.line must be a line number, got ${JSON.stringify(line)}`);
  }
  const label = line === undefined || line === null ? String(path) : `${path}:${line}`;
  if (url !== undefined && url !== null && String(url).trim() !== "") {
    assertBareUrl(url);
    return `[\`${label}\`](${url})`;
  }
  return `\`${label}\``;
}

/**
 * Prose that must not carry markup the renderer adds itself.
 *
 * Two bars, and the split is deliberate. Identifier fields (`path`, `key`, `title`) are wrapped or
 * emphasised by the renderer, so a backtick inside one would terminate that span. Prose fields keep
 * their inline code, because a finding body naming a symbol without backticks fails its own rule.
 */
export function assertPlain(where, v, { allowCode = false } = {}) {
  const s = String(v);
  if (/\[[^\]]*\]\([^)]*\)/.test(s)) {
    throw new Error(`${where} contains a markdown link — supply the url in its own field`
      + ` (got: ${s.slice(0, 60)})`);
  }
  if (!allowCode && s.includes("`")) {
    throw new Error(`${where} contains a backtick — supply plain text (got: ${s.slice(0, 60)})`);
  }
  if (s.includes("\n")) throw new Error(`${where} contains a newline — it must be a single line`);
}

/**
 * A run of `.`/`!`/`?` that ends a sentence: one or more terminal-punctuation characters
 * immediately followed by whitespace or the end of the string. `comment-shape.md § Mechanical
 * pre-emit check` carries the same rule in its Python reference; `payload.mjs`'s
 * `firstSentenceOrLine` reuses this regex directly rather than re-deriving it.
 *
 * Exported (not inlined into `sentenceCount`) because it is the one home for the rule — a second
 * hand-copied regex is exactly how the report and the inline surface drifted apart before
 * `comment-spine.mjs` existed.
 */
export const TERMINAL_PUNCT_RE = /[.!?]+(?=\s|$)/g;

/**
 * Sentence count over prose, matching `comment-shape.md § Mechanical pre-emit check`.
 *
 * Counts RUNS of terminal punctuation immediately followed by whitespace or end-of-string, not
 * every `.`/`!`/`?` character — a per-character count scored a version number or a filename as a
 * sentence (`3.2.6` as 2, `foo.md` as 1), which fails a perfectly good noun-phrase title closed:
 * `render-comment.mjs` had no legal form for a title naming a dotted symbol, because the backticked
 * spelling was rejected as markup and the bare spelling tripped this count on the dot. Punctuation
 * inside backticks or a fenced block is stripped first and never counted either way.
 *
 * Known strict-side residue, left in place deliberately (documented in `comment-shape.md`): an
 * abbreviation like `e.g. foo` still counts as one sentence, because its dot is followed by a
 * space exactly like a real sentence boundary. Splitting that case needs a dictionary of
 * abbreviations, which is the "NLP sentence splitting" alternative D7 rejects — one regex, one
 * home, a residue that fails closed rather than open.
 */
export function sentenceCount(prose) {
  const bare = String(prose).replace(/`[^`]*`/g, "");
  return (bare.match(TERMINAL_PUNCT_RE) ?? []).length;
}

/** The structural shapes a body may never open with (`comment-shape.md § Hard caps`). */
export const FORBIDDEN_OPENERS = ["#", "## ", "### ", "- ", "* ", "1. "];

export function assertNoStructure(where, prose) {
  const s = String(prose).trimStart();
  if (FORBIDDEN_OPENERS.some((p) => s.startsWith(p))) {
    throw new Error(`${where} opens with a heading or a list marker — neither is permitted in a`
      + " comment body (comment-shape.md § Hard caps)");
  }
}

/** Reject a field the caller supplied for a surface that does not have it. */
export function assertAbsent(where, v, why) {
  if (v !== undefined && v !== null && String(v).trim() !== "") {
    throw new Error(`${where} must be absent — ${why}`);
  }
}

/**
 * The comment-shape caps, sourced LIVE from the constants above — never restated as bare numbers.
 * (plan D4/AC-9): whoever writes a candidate's title and body — the reviewer verifying in its own
 * turn — reads the real caps here rather than a hand-typed `60-char` / `200-char` that drifts the
 * moment `TITLE_MAX`/`PROSE_MAX` change (`rules/dispatch-topology.md § Verification`).
 * @returns {string}
 */
export function shapeCapsBlock() {
  return [
    "## Comment shape caps (source of truth: comment-spine.mjs — do not restate these numbers)",
    "",
    `- TITLE: required on \`issue:\`/\`suggestion:\`, forbidden on a one-liner. <= ${TITLE_MAX} chars,`
      + " a noun phrase (no sentence punctuation outside backticks), no pipe `|`.",
    `- BODY: <= ${PROSE_MAX} chars, <= 2 sentences. A sentence is a run of \`.\`/\`!\`/\`?\` immediately`
      + " followed by whitespace or end-of-string — a dotted filename or version number"
      + " (`foo.md`, `3.2.6`) does not count, in backticks or bare; this is a reader-facing style"
      + " rule now (backtick code symbols for readability), not a counting workaround.",
    `- EVIDENCE line: <= ${EVIDENCE_MAX} chars, <= ${EVIDENCE_REFS_MAX} references; each reference's`
      + ` note is a parenthetical of <= ${EVIDENCE_NOTE_MAX_WORDS} words.`,
    `- Fix fence: <= ${FENCE_MAX_LINES} lines, one per comment, must declare a language.`,
    `- UNVERIFIED reason: <= ${UNVERIFIED_MAX} chars.`,
    "- No markdown heading or list marker opening the body. No markdown link inside TITLE/BODY —",
    "  supply a bare url in its own field.",
    "- Backtick every code symbol mentioned in prose (filenames, identifiers, version numbers).",
  ].join("\n");
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────
//
// `node comment-spine.mjs --check <file>` runs `assertPostable` over a final body and exits
// non-zero with the reason on stderr. This is the only executable form of the "post the renderer's
// bytes verbatim" rule, and it exists so the pre-write assertion blocks in `pr-reviewer.md` can
// call the same code the renderers do instead of re-deriving the signatures as greps that drift.
//
// `--shape-caps` prints `shapeCapsBlock()` and exits 0 — no file argument, since it reads nothing
// but this module's own constants.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  if (argv.includes("--shape-caps")) {
    process.stdout.write(`${shapeCapsBlock()}\n`);
    process.exit(0);
  }
  const flags = { check: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") flags.check = argv[++i];
    else {
      process.stderr.write(`unknown argument: ${a}\nusage: comment-spine.mjs --check <body-file> | --shape-caps\n`);
      process.exit(2);
    }
  }
  if (!flags.check) {
    process.stderr.write("usage: comment-spine.mjs --check <body-file> | --shape-caps\n");
    process.exit(2);
  }
  const { readFileSync } = await import("node:fs");
  let body;
  try {
    body = readFileSync(flags.check, "utf8");
  } catch (e) {
    process.stderr.write(`cannot read ${flags.check}: ${e.message}\n`);
    process.exit(2);
  }
  try {
    assertPostable(flags.check, body);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  process.stdout.write("ok\n");
}
