#!/usr/bin/env node
/**
 * record-comment-relevance.mjs — the thread-outcome decision tables and the GitHub reads they need.
 *
 * The LoreKit write path (the `reviewer-comment-relevance` and `codebase-knowledge` writers and the
 * workflow that ran them) was removed with the reviewer's auto-learned memory. What stays is shared:
 * `scripts/eval/thread-outcomes.mjs` labels eval data with `decideResolvedThread` / `decideMergeSweep`
 * over `fetchReviewThreads` / `hasFixCommit`, and `scripts/eval/ab-review.mjs` uses `ghApi` / `ghApiAll`.
 *
 * The rule underneath the tables: a directional outcome requires corroborated evidence.
 * Where the evidence cannot decide (thread state unreadable, an outdated anchor, an edited region),
 * the table returns `{ skip, reason }` instead of a verdict.
 *
 * Usage: node scripts/record-comment-relevance.mjs --self-test
 *        node scripts/record-comment-relevance.mjs --human-comment … (the fast lane's amplify write; see humanComment)
 */

import { execSync, execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

// ── Helpers ──────────────────────────────────────────────────────────────────────

function log(...args) {
  console.log("[record-comment-relevance]", ...args);
}

export function ghApi(path) {
  const raw = execSync(`gh api "${path}"`, {
    env: { ...process.env, GH_TOKEN: process.env.GITHUB_TOKEN },
    encoding: "utf8",
    timeout: 15_000,
  });
  return JSON.parse(raw);
}

/**
 * Page size for the list endpoints. GitHub's default is 30, which is the whole bug
 * this helper exists to fix: a PR with more than 30 review comments pushed this
 * agent's own flag off page 1, and every caller below reads a *negative* signal from
 * a comment's absence. So a truncated read does not degrade the signal, it INVERTS
 * it — a line the reviewer did flag is recorded as `missed`, and the strongest
 * amplify evidence the file has (`rule-amplify`, weight 3) is written as
 * `hotspot-missed` (weight 1).
 */
const PAGE_SIZE = 100;
const MAX_PAGES = 20; // 2,000 items — beyond this, truncation is reported, never silent.

/**
 * Paginated GET for endpoints that return a JSON array.
 *
 * Pages explicitly with `per_page` + `page` rather than `gh api --paginate`: the
 * `--paginate` output for an array endpoint is concatenated JSON documents (invalid
 * JSON past page 1) and the `--slurp` flag that fixes it is not present on every `gh`
 * a caller's runner may have. Explicit paging behaves identically on every version and
 * is checkable offline.
 *
 * Throws when the item count exceeds MAX_PAGES * PAGE_SIZE, because returning a
 * silently short array here is exactly the failure mode being fixed.
 */
export function ghApiAll(path, fetch = ghApi) {
  const sep = path.includes("?") ? "&" : "?";
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const chunk = fetch(`${path}${sep}per_page=${PAGE_SIZE}&page=${page}`);
    if (!Array.isArray(chunk)) {
      throw new Error(`ghApiAll expected a JSON array from ${path}, got ${typeof chunk}`);
    }
    out.push(...chunk);
    if (chunk.length < PAGE_SIZE) return out;
  }
  throw new Error(
    `ghApiAll: ${path} exceeded ${MAX_PAGES * PAGE_SIZE} items; refusing to return a truncated list ` +
      `because every caller reads absence as a negative signal`,
  );
}

/**
 * Found (thread-outcomes.mjs's first live run against a real PR) and fixed: the prior
 * implementation built one shell command STRING via template-literal interpolation of
 * `JSON.stringify(query)` and ran it through `execSync` (which spawns `/bin/sh -c
 * <string>`). A JSON-escaped newline (`\n`, two literal characters) inside a
 * double-quoted shell argument is NOT interpreted as a real newline by the shell — bash
 * only special-cases `\"`, `\\`, `` \` ``, and `$` inside double quotes — so the
 * multi-line GraphQL document text reached `gh api graphql -f query=` corrupted,
 * producing `gh: Expected one of SCHEMA, ... actual: UNKNOWN_CHAR ("n")` and silently
 * routing every caller into `fetchReviewThreads`'s `{complete:false}` abort path. This
 * was never caught by `--self-test`, which only exercises the pure decision functions
 * offline. `execFileSync` with an argv ARRAY (no shell re-parsing of the query text at
 * all) is the fix — the same class of bug `ghApiAll`'s own doc comment already
 * diagnoses for `--paginate`'s multi-document output, one layer up the stack.
 */
function ghGraphql(query, vars) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push("-F", `${k}=${String(v)}`);
  const raw = execFileSync("gh", args, {
    env: { ...process.env, GH_TOKEN: process.env.GITHUB_TOKEN },
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

/**
 * Detect "won't fix" language in a list of comment replies.
 *
 * EVERY alternative carries \b on both sides. Enumerating "the ones that could
 * match inside a word" is how this regex was wrong three times running - each fix
 * bounded the reported instance and left the class. Bound them all; the cost of a
 * boundary on a phrase that did not need one is zero.
 *   intentional        - else matches inside "unintentional"  ("That was unintentional - fixed")
 *   by design          - else matches "by designers"          ("Reviewed by designers, then fixed")
 *   n/a                - else matches inside a path fragment  ("Fixed, see src/bin/a.js")
 *   as designed        - else matches "was designed"          ("This was designed upstream - fixed")
 *   wont fix           - else matches "wont fixate"           ("I wont fixate on this, addressed it")
 *   nwf                - else matches inside a longer token
 * These were latent while this regex governed only the decline path. They became
 * inversions once a decline match gained precedence over an acknowledgement
 * (outcome-learning.md, "What counts as an acknowledgement"): each one turns an
 * ordinary "fixed it" reply into not-relevant/wont-fix for a fix that landed.
 */
const WONT_FIX_RE = /\bwon.?t\s+fix\b|\bwont\s+fix\b|\bby\s+design\b|\bintentional\b|\bnot\s+going\s+to\b|\bnwf\b|\bn\/a\b|\bout\s+of\s+scope\b|\bas\s+designed\b|\bworking\s+as\s+intended\b/i;

function hasWontFixReply(replies) {
  return replies.some((r) => WONT_FIX_RE.test(r.body ?? ""));
}

/**
 * Every review thread on the PR with the two fields REST cannot supply.
 *
 * `isResolved` is what closes the double-write: a thread the resolve trigger already
 * recorded must not be swept again. `isOutdated` is what closes the obsolete inversion:
 * an anchor that no longer exists makes both the touch branch and the terminal branch
 * unsound.
 *
 * Returns `{complete, byRootComment}`. `complete: false` means the walk stopped early —
 * treat the map as unusable and write nothing on the strength of it, NEVER as
 * "no more threads". Guessing "unresolved" here would convert a tooling gap into a
 * stream of false `ignored-at-merge` records, which is the failure this whole file
 * exists to avoid.
 */
export function fetchReviewThreads({ repo, prNumber }) {
  const [owner, name] = String(repo).split("/");
  const query = `
    query($owner:String!,$repo:String!,$pr:Int!,$cursor:String){
      repository(owner:$owner,name:$repo){
        pullRequest(number:$pr){
          reviewThreads(first:100, after:$cursor){
            pageInfo{ hasNextPage endCursor }
            nodes{ id isResolved isOutdated comments(first:100){ nodes{ databaseId } } }
          }
        }
      }
    }`;
  const byRootComment = new Map();
  let cursor = "";
  for (let page = 0; page < 50; page++) {
    let data;
    try {
      data = ghGraphql(query, { owner, repo: name, pr: prNumber, cursor: cursor || "null" });
    } catch (err) {
      log("thread-state query failed:", err.message);
      return { complete: false, byRootComment };
    }
    const conn = data?.data?.repository?.pullRequest?.reviewThreads;
    if (!conn) return { complete: false, byRootComment };
    for (const node of conn.nodes ?? []) {
      const rootId = node.comments?.nodes?.[0]?.databaseId;
      if (rootId != null) {
        byRootComment.set(String(rootId), { id: node.id, isResolved: !!node.isResolved, isOutdated: !!node.isOutdated });
      }
    }
    if (!conn.pageInfo?.hasNextPage) return { complete: true, byRootComment };
    cursor = conn.pageInfo.endCursor;
  }
  return { complete: false, byRootComment };
}

/**
 * Did a commit after `since` touch the comment's region?
 *
 * With a line anchor this is `(path, line ± 10)`. WITHOUT one — a file-level comment,
 * whose `line` and `original_line` are both null — it degrades to "did any commit touch
 * this file at all", which is the honest weaker question and the one that closes
 * defect 2: an untouched file proves no fix, a touched file proves nothing.
 * Returns `{touched, granularity}`.
 */
export function hasFixCommit({ repo, prNumber, path, line, since }) {
  const granularity = line > 0 ? "line" : "file";
  try {
    const commits = ghApiAll(`/repos/${repo}/pulls/${prNumber}/commits`);
    const afterComments = commits.filter((c) => new Date(c.commit.author.date) > new Date(since));
    for (const commit of afterComments) {
      try {
        const detail = ghApi(`/repos/${repo}/commits/${commit.sha}`);
        const touchedFile = (detail.files ?? []).find((f) => f.filename === path);
        if (!touchedFile) continue;
        if (granularity === "file") return { touched: true, granularity };
        const patch = touchedFile.patch ?? "";
        const hunkHeaders = [...patch.matchAll(/@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/g)];
        for (const [, startStr, countStr] of hunkHeaders) {
          const start = parseInt(startStr, 10);
          const count = parseInt(countStr ?? "1", 10);
          const end = start + count;
          if (line >= start - 10 && line <= end + 10) return { touched: true, granularity };
        }
      } catch {
        // individual commit detail failed — continue
      }
    }
  } catch {
    // commit listing failed
  }
  return { touched: false, granularity };
}


// ── Decision tables (pure — exercised by --self-test) ────────────────────────────

/**
 * One resolved thread → a record, or a documented refusal to write.
 * Precedence mirrors `thread-resolution.md § Status precedence`: the author's own words
 * outrank anything inferred from the diff, and an undecidable anchor outranks both
 * inference branches.
 */
export function decideResolvedThread({ thumbsDownBy, replies, thread, regionTouched, commentPath, commentLine }) {
  if (thumbsDownBy) {
    return { relevance: "not-relevant", resolutionMethod: "wont-fix", reason: `PR author (${thumbsDownBy}) reacted 👎` };
  }
  if (hasWontFixReply(replies ?? [])) {
    return { relevance: "not-relevant", resolutionMethod: "wont-fix", reason: "Thread contains a won't-fix/by-design reply" };
  }
  // Defect 3. Without thread state we cannot tell a fix from a deletion, and the
  // terminal branch would assert acceptance on no evidence at all.
  if (!thread) {
    return { skip: "thread-state-unavailable", reason: "Thread state could not be read; both inference branches are unsound without it" };
  }
  if (thread.isOutdated) {
    return { skip: "anchor-gone", reason: "Thread is outdated — the code the finding was about is gone, so the outcome carries no signal about whether the finding was any good" };
  }
  if (commentPath && commentLine > 0 && regionTouched) {
    return { relevance: "relevant", resolutionMethod: "fixed", reason: `A commit after the comment touches ${commentPath}:${commentLine} ± 10` };
  }
  return { relevance: "relevant", resolutionMethod: "fixed", reason: "Thread resolved with a live anchor and no decline detected" };
}

/**
 * One thread at merge time → a record, or a documented refusal to write.
 * A resolved thread is classified by `decideResolvedThread`, because no Actions event
 * fires on resolution and the sweep is the only writer that sees it.
 * `ignored-at-merge` is only written where the evidence actually supports it: the thread
 * was open, nobody declined it, and no commit touched the region (or, for a file-level
 * comment, the file).
 */
export function decideMergeSweep({ thread, replies, thumbsDownBy, commentPath, commentLine, touch }) {
  if (!thread) {
    return { skip: "thread-state-unknown", reason: "Thread not present in the thread map; cannot establish it was open at merge" };
  }
  // One record per thread: a resolved thread gets the resolve verdict, never also the
  // open-thread verdict below.
  if (thread.isResolved) {
    const regionTouched = touch?.touched === true && touch.granularity === "line";
    return decideResolvedThread({ thumbsDownBy, replies, thread, regionTouched, commentPath, commentLine });
  }
  if (hasWontFixReply(replies ?? [])) {
    return { relevance: "not-relevant", resolutionMethod: "wont-fix", reason: "Thread was declined in a reply" };
  }
  // A 👎 with no reply is still a decline — and recording it as `ignored-at-merge`
  // would file an explicit rejection as mere neglect.
  if (thumbsDownBy) {
    return { relevance: "not-relevant", resolutionMethod: "wont-fix", reason: `Declined by 👎 from ${thumbsDownBy} with no reply` };
  }
  if (thread.isOutdated) {
    return { skip: "anchor-gone", reason: "Thread is outdated — the finding's subject is gone, so neither acceptance nor rejection happened" };
  }
  if (touch?.touched) {
    return {
      skip: "region-edited",
      reason: touch.granularity === "line"
        ? "A commit touched the commented region; the outcome is unknown, not ignored"
        : "A commit touched the commented file (no line anchor to narrow to); the outcome is unknown, not ignored",
    };
  }
  if (!commentPath) {
    return { skip: "no-anchor", reason: "Comment carries no path; nothing to corroborate against" };
  }
  return {
    relevance: "weak-not-relevant",
    resolutionMethod: "ignored-at-merge",
    reason: `Thread on ${commentPath}:${commentLine || 0} was open at merge with no fix ${touch?.granularity === "file" ? "(file untouched)" : "commit"} and no decline`,
  };
}

/**
 * A human's review comment at `path:line` is a reviewer miss when no comment on the same PR carries a
 * pr-reviewer fingerprint marker on that file within ±10 lines. Only a miss writes the fast lane's
 * `amplify` lesson (agents/shared/rules/memory-buckets.md § Fast lane).
 */
export function decideMissed({ path, line, comments }) {
  if (!path) return { skip: "no-anchor" };
  const flagged = (comments ?? []).some((c) => c.path === path && /<!--\s*fp:v2:/.test(c.body ?? "")
    && (!line || !(c.line ?? c.original_line) || Math.abs((c.line ?? c.original_line) - line) <= 10));
  return flagged ? { skip: "reviewer-flagged" } : { missed: true };
}

// --human-comment --repo o/r --pr N --path P --line L --finder F --class C --lesson "<≤ 200 chars>":
// the amplify write for one human comment on a defect, delegated to lessons.mjs (prints its CALL or skip line).
function humanComment(o) {
  const d = decideMissed({ path: o.path, line: Number(o.line) || 0, comments: ghApiAll(`repos/${o.repo}/pulls/${o.pr}/comments`) });
  if (!d.missed) { log(`human-comment: no lesson (${d.skip})`); return; }
  const lessons = fileURLToPath(new URL("../agents/shared/scripts/lessons.mjs", import.meta.url));
  process.stdout.write(execFileSync(process.execPath, [lessons, "write", "--prefix", "reviewer", "--sig", `${o.finder}:${o.class}`,
    "--path", o.path, "--direction", "amplify", "--pr", String(o.pr), "--trigger", "missed", "--lesson", o.lesson], { encoding: "utf8" }));
}

// ── Self-test ────────────────────────────────────────────────────────────────────

function selfTest() {
  const cases = [];
  const t = (name, fn) => cases.push([name, fn]);
  const open = { isResolved: false, isOutdated: false };
  const resolved = { isResolved: true, isOutdated: false };
  const outdated = { isResolved: false, isOutdated: true };

  // ── pagination (DEFECT 4: absence is read as a negative signal, so a short read inverts it) ──
  const fakePages = (total) => (p) => {
    const page = Number(/[?&]page=(\d+)/.exec(p)[1]);
    const start = (page - 1) * PAGE_SIZE;
    return Array.from({ length: Math.max(0, Math.min(PAGE_SIZE, total - start)) }, (_, i) => ({ id: start + i }));
  };

  t("pagination: a single short page returns everything and stops", () =>
    ghApiAll("/x", fakePages(7)).length === 7);

  t("pagination: an exactly-full page is followed by a probe for the next", () => {
    // Asserts the CALL, not the length: a page-1-only implementation also returns
    // PAGE_SIZE items here, so length alone cannot tell the two apart.
    let calls = 0;
    const r = ghApiAll("/x", (p) => { calls++; return fakePages(PAGE_SIZE)(p); });
    return calls === 2 && r.length === PAGE_SIZE;
  });

  t("pagination: 3 pages of comments are all returned, in order", () => {
    const all = ghApiAll("/x", fakePages(PAGE_SIZE * 2 + 5));
    return all.length === PAGE_SIZE * 2 + 5 && all[0].id === 0 && all.at(-1).id === PAGE_SIZE * 2 + 4;
  });

  t("pagination: the 31st comment is reachable — the exact defect, against an API that defaults to 30", () => {
    // The fake honours per_page and falls back to GitHub's default of 30 when it is
    // absent, which is what made the 31st comment invisible. Asserting against a
    // fake that always honours per_page would pass without pagination at all,
    // because 31 fits in one 100-item page.
    const apiDefaulting = (p) => {
      const size = Number(/[?&]per_page=(\d+)/.exec(p)?.[1] ?? 30);
      const page = Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1);
      const start = (page - 1) * size;
      return Array.from({ length: Math.max(0, Math.min(size, 31 - start)) }, (_, i) => ({ id: start + i }));
    };
    return PAGE_SIZE > 30 && ghApiAll("/x", apiDefaulting).some((c) => c.id === 30);
  });

  t("pagination: per_page is actually requested, not left to the API default", () => {
    let seen = "";
    ghApiAll("/x", (p) => { seen = p; return []; });
    return seen.includes(`per_page=${PAGE_SIZE}`) && seen.includes("page=1");
  });

  t("pagination: an existing query string is appended to with &, not ?", () => {
    let seen = "";
    ghApiAll("/x?since=2026-01-01", (p) => { seen = p; return []; });
    return seen.includes("?since=2026-01-01&per_page=");
  });

  t("pagination: overflow throws rather than silently truncating", () => {
    try { ghApiAll("/x", fakePages(PAGE_SIZE * MAX_PAGES + 1)); return false; }
    catch (e) { return /refusing to return a truncated list/.test(e.message); }
  });

  t("pagination: a non-array response throws instead of being spread", () => {
    try { ghApiAll("/x", () => ({ message: "Not Found" })); return false; }
    catch (e) { return /expected a JSON array/.test(e.message); }
  });

  // ── thread-resolved ──
  t("a 👎 from the author is a decline", () =>
    decideResolvedThread({ thumbsDownBy: "alice", replies: [], thread: open }).resolutionMethod === "wont-fix");

  t("a won't-fix reply is a decline", () =>
    decideResolvedThread({ thumbsDownBy: null, replies: [{ body: "by design" }], thread: open }).resolutionMethod === "wont-fix");

  t("a decline outranks a region touch", () =>
    decideResolvedThread({ thumbsDownBy: null, replies: [{ body: "out of scope" }], thread: open, regionTouched: true, commentPath: "a.ts", commentLine: 3 }).relevance === "not-relevant");

  t("DEFECT 3: an outdated anchor writes nothing, even with a region touch", () => {
    const v = decideResolvedThread({ thumbsDownBy: null, replies: [], thread: outdated, regionTouched: true, commentPath: "a.ts", commentLine: 3 });
    return v.skip === "anchor-gone" && !v.relevance;
  });

  t("DEFECT 3: an outdated anchor writes nothing on the terminal branch either", () =>
    decideResolvedThread({ thumbsDownBy: null, replies: [], thread: outdated }).skip === "anchor-gone");

  t("an outdated anchor does NOT suppress the author's own words", () =>
    decideResolvedThread({ thumbsDownBy: "bob", replies: [], thread: outdated }).resolutionMethod === "wont-fix");

  t("missing thread state writes nothing rather than guessing", () =>
    decideResolvedThread({ thumbsDownBy: null, replies: [], thread: null, regionTouched: true, commentPath: "a.ts", commentLine: 1 }).skip === "thread-state-unavailable");

  t("a live anchor with a region touch is relevant/fixed", () =>
    decideResolvedThread({ thumbsDownBy: null, replies: [], thread: open, regionTouched: true, commentPath: "a.ts", commentLine: 3 }).resolutionMethod === "fixed");

  t("a live anchor resolved with no decline is still relevant/fixed", () =>
    decideResolvedThread({ thumbsDownBy: null, replies: [], thread: open, regionTouched: false, commentPath: "a.ts", commentLine: 3 }).relevance === "relevant");

  // ── pr-merged sweep ──
  t("DEFECT 1: a resolved, untouched thread is relevant/fixed, never ignored-at-merge", () => {
    const v = decideMergeSweep({ thread: resolved, replies: [], commentPath: "a.ts", commentLine: 3, touch: { touched: false, granularity: "line" } });
    return v.relevance === "relevant" && v.resolutionMethod === "fixed";
  });

  t("a resolved thread with a won't-fix reply is a decline at merge", () =>
    decideMergeSweep({ thread: resolved, replies: [{ body: "by design" }], commentPath: "a.ts", commentLine: 3, touch: { touched: false, granularity: "line" } }).resolutionMethod === "wont-fix");

  t("a resolved, outdated thread writes nothing at merge", () =>
    decideMergeSweep({ thread: { isResolved: true, isOutdated: true }, replies: [], commentPath: "a.ts", commentLine: 3, touch: { touched: true, granularity: "line" } }).skip === "anchor-gone");

  t("DEFECT 1: a 👎-declined thread is recorded as a decline, not as neglect", () => {
    const v = decideMergeSweep({ thread: open, replies: [], thumbsDownBy: "alice", commentPath: "a.ts", commentLine: 3, touch: { touched: false, granularity: "line" } });
    return v.resolutionMethod === "wont-fix" && v.relevance === "not-relevant";
  });

  t("DEFECT 2: a file-level comment on an UNTOUCHED file is decidable as ignored-at-merge", () => {
    const v = decideMergeSweep({ thread: open, replies: [], commentPath: "a.ts", commentLine: 0, touch: { touched: false, granularity: "file" } });
    return v.resolutionMethod === "ignored-at-merge" && /file untouched/.test(v.reason);
  });

  t("DEFECT 2: a file-level comment on a TOUCHED file writes nothing", () => {
    const v = decideMergeSweep({ thread: open, replies: [], commentPath: "a.ts", commentLine: 0, touch: { touched: true, granularity: "file" } });
    return v.skip === "region-edited" && /no line anchor/.test(v.reason);
  });

  t("a line-anchored thread whose region was edited writes nothing", () =>
    decideMergeSweep({ thread: open, replies: [], commentPath: "a.ts", commentLine: 9, touch: { touched: true, granularity: "line" } }).skip === "region-edited");

  t("an open, untouched, undeclined thread is ignored-at-merge", () =>
    decideMergeSweep({ thread: open, replies: [], commentPath: "a.ts", commentLine: 9, touch: { touched: false, granularity: "line" } }).resolutionMethod === "ignored-at-merge");

  t("a thread absent from the thread map writes nothing", () =>
    decideMergeSweep({ thread: null, replies: [], commentPath: "a.ts", commentLine: 9, touch: { touched: false, granularity: "line" } }).skip === "thread-state-unknown");

  t("an outdated open thread writes nothing at merge", () =>
    decideMergeSweep({ thread: outdated, replies: [], commentPath: "a.ts", commentLine: 9, touch: { touched: false, granularity: "line" } }).skip === "anchor-gone");

  t("a declined thread at merge is recorded as a decline, not as ignored", () =>
    decideMergeSweep({ thread: open, replies: [{ body: "won't fix" }], commentPath: "a.ts", commentLine: 9, touch: { touched: false, granularity: "line" } }).resolutionMethod === "wont-fix");

  t("no path means nothing to corroborate against", () =>
    decideMergeSweep({ thread: open, replies: [], commentPath: "", commentLine: 0, touch: { touched: false, granularity: "file" } }).skip === "no-anchor");

  // ── one verdict per thread ──
  //
  // The sweep is the only writer for both resolved and open threads, so the invariant is
  // that a resolved thread gets exactly the resolve verdict and an open one never does.
  t("a resolved thread at merge gets exactly the resolve verdict", () => {
    for (const touched of [true, false]) {
      for (const replies of [[], [{ body: "won't fix" }]]) {
        for (const thumbsDownBy of [null, "alice"]) {
          const a = decideResolvedThread({ thumbsDownBy, replies, thread: resolved, regionTouched: touched, commentPath: "a.ts", commentLine: 3 });
          const b = decideMergeSweep({ thumbsDownBy, replies, thread: resolved, commentPath: "a.ts", commentLine: 3, touch: { touched, granularity: "line" } });
          if (JSON.stringify(a) !== JSON.stringify(b)) return false;
        }
      }
    }
    return true;
  });

  t("an open thread at merge is never recorded as fixed", () => {
    for (const thread of [open, outdated]) {
      for (const touched of [true, false]) {
        const b = decideMergeSweep({ thread, replies: [], commentPath: "a.ts", commentLine: 3, touch: { touched, granularity: "line" } });
        if (b.resolutionMethod === "fixed") return false;
      }
    }
    return true;
  });

  // ── decideMissed: only a defect the reviewer did not flag nearby is a miss ──
  t("human-comment: no pr-reviewer marker on the file is a miss; one within ±10 lines is not", () => {
    const fp = { path: "lib/a.mjs", line: 12, body: "issue: x <!-- fp:v2:correctness:logic:f@lib/a.mjs -->" };
    return decideMissed({ path: "lib/a.mjs", line: 40, comments: [fp] }).missed === true
      && decideMissed({ path: "lib/a.mjs", line: 20, comments: [fp] }).skip === "reviewer-flagged"
      && decideMissed({ path: "lib/a.mjs", line: 20, comments: [{ ...fp, body: "a human note" }] }).missed === true
      && decideMissed({ path: "", line: 1, comments: [] }).skip === "no-anchor";
  });

  let failed = 0;
  for (const [name, fn] of cases) {
    let ok = false;
    try { ok = fn() === true; } catch (err) { process.stderr.write(`self-test THREW: ${name}: ${err.message}\n`); }
    if (!ok) { failed++; process.stderr.write(`self-test FAIL: ${name}\n`); }
  }
  if (failed > 0) process.exit(1);
  process.stderr.write(`self-test OK: ${cases.length} cases\n`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const o = Object.fromEntries(argv.flatMap((a, i) => (a.startsWith("--") && argv[i + 1] && !argv[i + 1].startsWith("--") ? [[a.slice(2), argv[i + 1]]] : [])));
  if (argv.includes("--self-test")) selfTest();
  else if (argv.includes("--human-comment") && ["repo", "pr", "path", "finder", "class", "lesson"].every((k) => o[k])) humanComment(o);
  else { process.stderr.write("usage: node scripts/record-comment-relevance.mjs --self-test | --human-comment --repo o/r --pr N --path P [--line L] --finder F --class C --lesson <text>\n"); process.exit(2); }
}
