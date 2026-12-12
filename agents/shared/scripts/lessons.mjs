#!/usr/bin/env node
// lessons.mjs — the LoreKit fast lane: one read per skill, one write per deterministic event.
// Contract: agents/shared/rules/memory-buckets.md § Fast lane. Every miss is a skip, never a block.
// Live, it prints the exact `CALL mcp__lorekit__<tool> <json>` to make. File arm (EVAL_LOREKIT_STUB=<memories.jsonl>):
// it reads that file and appends writes and archives to ops.jsonl beside it. AW_MEMORY=off disables both.
//
//   search  --prefix reviewer|aw-verify|ci[,…] [--paths a,b] [--terms x,y] [--result <live.json>] [--out <file>]
//   write   --prefix <p> (--sig <a:b> | --fp <fingerprint>) [--path <file>] --lesson <text> --trigger <t>
//           [--pr <n>] [--direction suppress|amplify] [--prior <search out>] [--cited k,k] [--applied]
//   archive --key <key>
//   applied --lessons <search out> --artifacts <file,…>      prints the `--memory` string (telemetry § 5)
//   proven  [--result <memory_list.json>]                      prints PROVEN: <key> <reason> -> <target>
//   policy                                                      prints the grooming policy_create call
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { DEFECT_CLASSES, FINDERS, normalizeDefectClass, parseFingerprint } from "../../pr-reviewer/scripts/fingerprint.mjs";

const PREFIXES = ["reviewer", "aw-verify", "ci"];
const LIMIT = 5, READ_BYTES = 1024, LESSON_MAX = 200, VALUE_MAX = 400, LIST_MAX = 10, TTL = 60;
const LEDGER = ".agents/memory/promoted.txt";

const git = (args, cwd) => { try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
const list = (v) => (v === undefined || v === true ? [] : String(v).split(",").map((s) => s.trim()).filter(Boolean));
const uniq = (a) => [...new Set(a)].slice(-LIST_MAX);
const prefixOf = (key) => String(key).split("::")[0];
const parseValue = (v) => { if (v && typeof v === "object") return v; try { return JSON.parse(v); } catch { return {}; } };

export function scopeFromRemote(cwd) {
  const m = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(git(["remote", "get-url", "origin"], cwd));
  return m ? `repo::${m[1]}/${m[2]}` : null;
}

/** Normalise a key: trim, a file path folds to its directory glob, `dir/*` widens to `dir/**`, a rule-id code is upper-cased. */
export function normKey(key) {
  const k = String(key).replace(/\s+/g, "");
  const [host, sig = ""] = [prefixOf(k), k.slice(k.indexOf("::") + 2)];
  if (host === "ci") { const [check, ...code] = sig.split(":"); const c = code.join(":"); return `ci::${check}:${/^[a-z]+\d+$/i.test(c) ? c.toUpperCase() : c}`; }
  const at = sig.lastIndexOf("@");
  if (at < 0) return k;
  return `${host}::${sig.slice(0, at)}@${globOf(sig.slice(at + 1))}`;
}

/** A path's directory glob; a trailing `/**` or `/*` is kept as a directory. Null at the repo root. */
export function globOf(path) {
  const p = String(path).replace(/^\.\//, "").replace(/\/\*\*?$/, "/__dir__");
  const dir = p.endsWith("/__dir__") ? p.slice(0, -8) : posix.dirname(p);
  return dir === "." || dir === "" || dir === "**" ? null : `${dir}/**`;
}

export const globMatches = (glob, path) => !!glob && String(path).replace(/^\.\//, "").startsWith(glob.replace(/\*\*$/, ""));
const sigGlob = (key) => { const s = String(key); const at = s.lastIndexOf("@"); return at < 0 ? null : s.slice(at + 1); };

/** Every CI job id in `.github/workflows/*.yml`: the default `ci` terms. */
export function ciJobIds(root) {
  const dir = join(root, ".github/workflows");
  if (!existsSync(dir)) return [];
  const ids = [];
  for (const f of readdirSync(dir).filter((x) => /\.ya?ml$/.test(x))) {
    const jobs = /^jobs:\s*\n([\s\S]*)/m.exec(readFileSync(join(dir, f), "utf8"))?.[1] ?? "";
    for (const m of jobs.matchAll(/^ {2}([\w-]+):\s*$/gm)) ids.push(m[1]);
  }
  return uniq(ids);
}

/** Records from a file-arm store or a saved live result (array, or `{results|memories|items}`). */
export function loadRecords(file) {
  const text = readFileSync(file, "utf8").trim();
  if (!text) return [];
  if (text.startsWith("[") || text.startsWith("{\"results") || text.startsWith("{\"memories") || text.startsWith("{\"items")) {
    const j = JSON.parse(text);
    return Array.isArray(j) ? j : j.results ?? j.memories ?? j.items ?? [];
  }
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** The read filter (§ 4): scope, tag, archived, ledger, relevance, then ≤ 5 records and ≤ 1 KB. */
export function selectLessons(records, { prefixes, scope, paths = [], terms = [], ledger = [] }) {
  const relevant = (r, v) => {
    const glob = sigGlob(r.key);
    if (glob && paths.length) return paths.some((p) => globMatches(glob, p));
    if (terms.length) return terms.some((t) => `${r.key} ${v.lesson ?? ""}`.toLowerCase().includes(t.toLowerCase()));
    return true;
  };
  const kept = records
    .filter((r) => r && r.archived !== true && !ledger.includes(normKey(r.key)) && (!scope || !r.scope || r.scope === scope))
    .filter((r) => prefixes.includes(prefixOf(r.key)) && (!r.tags || r.tags.includes("loop::lessons")))
    .map((r) => ({ r, v: parseValue(r.value) })).filter(({ r, v }) => relevant(r, v))
    .sort((a, b) => (b.r.seen_count ?? 0) - (a.r.seen_count ?? 0) || String(b.r.updated_at ?? "").localeCompare(String(a.r.updated_at ?? "")))
    .slice(0, LIMIT)
    .map(({ r, v }) => ({ key: r.key, lesson: v.lesson ?? "", ...(v.direction ? { direction: v.direction } : {}), seen_count: r.seen_count ?? 1, value: v }));
  const compact = (k) => JSON.stringify(k.map(({ key, lesson, direction }) => ({ key, lesson, direction })));
  while (kept.length && Buffer.byteLength(compact(kept)) > READ_BYTES) kept.pop();
  return { loaded: kept.length, ids: kept.map((k) => k.key), bytes: kept.length ? Buffer.byteLength(compact(kept)) : 0, records: kept };
}

/** The value schema (§ 2): merged with the prior record of the same key, ≤ 400 bytes. Throws on a bad value. */
export function buildValue({ sig, lesson, direction, pr, prior = {}, applied = false }) {
  const text = String(lesson || prior.lesson || "").trim();
  if (!text || text.length > LESSON_MAX) throw new Error(`lesson must be 1–${LESSON_MAX} chars (got ${text.length})`);
  const prs = uniq([...(prior.prs ?? []), ...(pr && !applied ? [Number(pr)] : [])]);
  const appliedPrs = uniq([...(prior.applied_prs ?? []), ...(pr && applied ? [Number(pr)] : [])]);
  const value = { v: 1, sig, lesson: text, ...(direction ? { direction } : {}), prs, applied_prs: appliedPrs,
    seen_at_first_apply: prior.seen_at_first_apply ?? (applied ? prior.seen_count ?? null : null) };
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > VALUE_MAX) throw new Error(`value is ${Buffer.byteLength(json)} bytes (max ${VALUE_MAX}); shorten the lesson`);
  return json;
}

/** The key for one event. Reviewer keys validate finder and class against fingerprint.mjs. Null at the repo root. */
export function eventKey({ prefix, sig, fp, path }) {
  if (fp) {
    const f = parseFingerprint(fp);
    if (!f) throw new Error(`not a fingerprint: ${fp}`);
    return eventKey({ prefix: "reviewer", sig: `${f.finder}:${f.defect_class}`, path: f.path });
  }
  if (!PREFIXES.includes(prefix)) throw new Error(`--prefix must be one of ${PREFIXES.join(", ")}`);
  if (!/^[\w.-]+:[^:@\s]+$/.test(String(sig || "")) && prefix !== "ci") throw new Error(`--sig must be <a>:<b> (got ${sig})`);
  if (prefix === "reviewer") {
    const [finder, cls] = sig.split(":");
    if (!FINDERS.includes(finder) || !DEFECT_CLASSES.includes(normalizeDefectClass(cls))) throw new Error(`unknown finder or class in ${sig}`);
  }
  if (prefix === "ci") return normKey(`ci::${sig}`);
  const glob = path ? globOf(path) : null;
  return glob ? normKey(`${prefix}::${sig}@${glob}`) : null;
}

/** § 5 `memory.applied`: keys whose effect is visible in the run's artifacts. */
export function appliedKeys(lessons, artifactTexts) {
  const text = artifactTexts.join("\n");
  const rows = text.split("\n").flatMap((l) => { try { const o = JSON.parse(l); return o && typeof o === "object" ? [o] : []; } catch { return []; } });
  const found = rows.map((o) => {
    const f = o.fp ? parseFingerprint(String(o.fp).replace(/^fp:v2:/, "")) : null;
    return { finder: f?.finder ?? o.finder, cls: f?.defect_class ?? o.defect_class, path: f?.path ?? o.path, ok: !o.verdict || o.verdict === "confirmed" };
  });
  return lessons.filter((l) => {
    const p = prefixOf(l.key), sig = l.key.slice(l.key.indexOf("::") + 2), glob = sigGlob(l.key);
    const [a, b] = sig.replace(/@.*$/, "").split(":");
    if (p === "reviewer" && l.direction === "suppress") return text.includes(`[lesson] DROP ${l.key}`);
    if (p === "reviewer") return found.some((f) => f.ok && f.finder === a && f.cls === b && globMatches(glob, f.path));
    if (p === "aw-verify") return new RegExp(`^\\s*Covers ${a}:.*\\b${b}=AC-\\d+`, "m").test(text);
    return new RegExp(`^${a}\\s+(pass|success)\\b`, "mi").test(text) || text.includes(`CI-GREEN ${a}`);
  }).map((l) => l.key);
}

/** § 7: proven by recurrence or by prevention, with its target repo file. */
export function provenOf(r) {
  const v = parseValue(r.value), key = normKey(r.key), seen = r.seen_count ?? 1;
  const prs = new Set(v.prs ?? []).size, applied = new Set(v.applied_prs ?? []).size;
  const reason = seen >= 3 && prs >= 2 ? "recurred" : applied >= 2 && v.seen_at_first_apply != null && seen <= v.seen_at_first_apply ? "prevented" : null;
  if (!reason) return null;
  const sig = key.slice(key.indexOf("::") + 2), [a, b] = sig.replace(/@.*$/, "").split(":"), glob = sigGlob(key);
  const target = prefixOf(key) === "ci" ? "AGENTS.md"
    : prefixOf(key) === "aw-verify" ? `.agents/intent/profiles/lesson-${a}-${b}.md`
      : v.direction === "suppress" ? `${glob.replace(/\/\*\*$/, "")}/.review.yaml` : `.agents/review/lenses/lesson-${a}-${b}.md`;
  return { key, reason, target };
}

const opts = (argv) => { const o = {}; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith("--")) continue; const n = argv[i + 1]; if (n === undefined || n.startsWith("--")) o[a.slice(2)] = true; else { o[a.slice(2)] = n; i++; } } return o; };

/** Which arm answers: `off`, `file` (the stub, resolved against cwd, the top level, then the main worktree), or `on`. */
export function arm(env, cwd) {
  if (env.AW_MEMORY === "off") return { arm: "off" };
  const stub = env.EVAL_LOREKIT_STUB;
  if (!stub) return { arm: "on" };
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  const cand = isAbsolute(stub) ? [stub] : [cwd, git(["rev-parse", "--show-toplevel"], cwd), common && dirname(common)].filter(Boolean).map((d) => join(d, stub));
  const file = cand.find((f) => existsSync(f));
  return file ? { arm: "file", file } : { arm: "off", reason: `stub ${stub} not found` };
}

export function run(argv, { env = process.env, cwd = process.cwd(), out = (s) => console.log(s) } = {}) {
  const [cmd, ...rest] = argv, o = opts(rest), a = arm(env, cwd);
  const root = git(["rev-parse", "--show-toplevel"], cwd) || cwd;
  const scope = o.scope ?? scopeFromRemote(cwd);
  const call = (tool, args) => out(`CALL mcp__lorekit__${tool} ${JSON.stringify(args)}`);
  const ops = (rec) => appendFileSync(join(dirname(a.file), "ops.jsonl"), `${JSON.stringify(rec)}\n`);
  if (cmd === "search") {
    const prefixes = list(o.prefix || "reviewer").filter((p) => PREFIXES.includes(p));
    const paths = list(o.paths), terms = [...list(o.terms), ...(prefixes.includes("ci") && !o.terms ? ciJobIds(root) : [])];
    const live = a.arm === "on" && o.result;
    if (a.arm === "off" || (a.arm === "on" && !o.result && !scope)) { out(`LESSONS: arm=off loaded=0${a.reason ? ` (${a.reason})` : scope ? "" : " (no repo:: scope)"}`); return 0; }
    if (a.arm === "on" && !live) {
      const q = uniq([...paths.flatMap((p) => { const d = []; for (let x = posix.dirname(p); x !== "." && x !== "/"; x = posix.dirname(x)) d.push(x); return d; }), ...terms]);
      call("memory_search", { q: q.join(" OR "), scopes: [scope], tags: prefixes.length === 1 ? ["loop::lessons", `lessons::${prefixes[0]}`] : ["loop::lessons"], limit: LIMIT });
      out(`LESSONS: arm=on pending — save the result to a file and rerun this command with --result <file>`);
      return 0;
    }
    const ledger = existsSync(join(root, LEDGER)) ? readFileSync(join(root, LEDGER), "utf8").split("\n").map((l) => l.trim()).filter(Boolean).map(normKey) : [];
    const sel = selectLessons(loadRecords(live ? o.result : a.file), { prefixes, scope: a.arm === "file" ? scope : null, paths, terms, ledger });
    const result = { arm: a.arm, ...sel };
    if (o.out) writeFileSync(o.out, JSON.stringify(result));
    out(`LESSONS: arm=${a.arm} loaded=${sel.loaded} bytes=${sel.bytes}${sel.ids.length ? ` ids=${sel.ids.join("|")}` : ""}`);
    for (const r of sel.records) out(`- [${r.key}]${r.direction ? ` (${r.direction})` : ""} ${r.lesson}`);
    return 0;
  }
  if (cmd === "write") {
    const key = eventKey({ prefix: o.prefix, sig: o.sig, fp: o.fp, path: o.path });
    if (!key) { out(`LESSON: skip — ${o.path ?? "no path"} has no directory glob (repo root)`); return 0; }
    const prior = o.prior && existsSync(o.prior) ? (JSON.parse(readFileSync(o.prior, "utf8")).records ?? []).find((r) => normKey(r.key) === key) : null;
    const value = buildValue({ sig: key.slice(key.indexOf("::") + 2), lesson: o.lesson === true ? "" : o.lesson, direction: o.direction === true ? undefined : o.direction,
      pr: o.pr, prior: prior ? { ...prior.value, seen_count: prior.seen_count } : {}, applied: !!o.applied });
    if (a.arm === "off") { out(`LESSON: skip — memory off`); return 0; }
    if (a.arm === "file") { ops({ op: "write", key, value }); out(`LESSON: wrote ${key} (file arm)`); return 0; }
    if (!scope) { out(`LESSON: skip — no repo:: scope`); return 0; }
    const host = { reviewer: "reviewer", "aw-verify": "aw-verify", ci: "atelier" }[prefixOf(key)];
    call("memory_write", { scope, key, host: o.host ?? host, kind: "lesson", tags: ["loop::lessons", `lessons::${prefixOf(key)}`], content_type: "application/json",
      value, ttl_days: TTL, trigger: o.trigger ?? "event", ...(o.pr ? { origin_pr: Number(o.pr) } : {}), origin_repo: scope.slice(6),
      origin_commit: git(["rev-parse", "HEAD"], cwd) || undefined, source_agent: o.host ?? host, ...(o.cited ? { cited: list(o.cited) } : {}) });
    return 0;
  }
  if (cmd === "archive") {
    const key = normKey(o.key);
    if (a.arm === "file") { ops({ op: "archive", key }); out(`LESSON: archived ${key} (file arm)`); }
    else if (a.arm === "on" && scope) call("memory_archive", { scope, key });
    else out(`LESSON: skip — memory off`);
    return 0;
  }
  if (cmd === "applied") {
    const l = o.lessons && existsSync(o.lessons) ? JSON.parse(readFileSync(o.lessons, "utf8")) : { arm: a.arm, records: [], ids: [], bytes: 0, loaded: 0 };
    const texts = list(o.artifacts).filter((f) => existsSync(f)).map((f) => readFileSync(f, "utf8"));
    const applied = appliedKeys(l.records ?? [], texts);
    out(`arm=${l.arm},loaded=${l.loaded ?? 0},bytes=${l.bytes ?? 0},ids=${(l.ids ?? []).join("|")},applied=${applied.join("|")},applied_count=${applied.length}`);
    return 0;
  }
  if (cmd === "proven") {
    if (a.arm === "on" && !o.result) { call("memory_list", { scope, tags: ["loop::lessons"], view: "full", limit: 100 }); out("PROVEN: pending — save the result and rerun with --result <file>"); return 0; }
    if (a.arm === "off") { out("PROVEN: none (memory off)"); return 0; }
    const found = loadRecords(o.result ?? a.file).filter((r) => r.archived !== true && r.protected !== true).map(provenOf).filter(Boolean);
    for (const p of found) out(`PROVEN: ${p.key} ${p.reason} -> ${p.target}`);
    if (!found.length) out("PROVEN: none");
    return 0;
  }
  if (cmd === "policy") {
    call("policy_create", { scope, name: "fast-lane one-offs", mode: "auto", enabled: true, tags: ["loop::lessons"], min_age_days: 30, max_opened_count: 0, max_seen_count: 1 });
    return 0;
  }
  out("usage: lessons.mjs search|write|archive|applied|proven|policy … | --self-test");
  return 2;
}

function selfTest() {
  let failed = 0;
  const t = (name, ok) => { if (!ok) failed++; console.log(`${ok ? "✓" : "✗ FAIL"} ${name}`); };
  t("a file path folds to its directory glob; the root has none", globOf("scripts/build/a.mjs") === "scripts/build/**" && globOf("README.md") === null && globOf("lib/*") === "lib/**");
  t("keys normalise: glob variant, rule-id case, whitespace", normKey("reviewer::correctness:error-path@scripts/build/*") === "reviewer::correctness:error-path@scripts/build/**"
    && normKey("ci::docs-lint:md040") === "ci::docs-lint:MD040" && normKey("ci::unit-test:ETIMEDOUT ") === "ci::unit-test:ETIMEDOUT");
  t("a fingerprint drops its symbol and file name", eventKey({ fp: "correctness:error-path:readManifest@scripts/build/manifest.mjs" }) === "reviewer::correctness:error-path@scripts/build/**");
  let threw = false; try { eventKey({ prefix: "reviewer", sig: "vibes:logic", path: "a/b.ts" }); } catch { threw = true; }
  t("an unknown finder is refused", threw);
  const rec = (key, extra = {}, value = {}) => ({ scope: "repo::acme/x", key, tags: ["loop::lessons", `lessons::${prefixOf(key)}`], seen_count: 3, value: JSON.stringify({ v: 1, lesson: `lesson ${key}`, prs: [1, 2, 3], applied_prs: [], ...value }), archived: false, ...extra });
  const store = [rec("reviewer::correctness:error-path@scripts/build/**", {}, { direction: "suppress" }), rec("reviewer::correctness:error-path@services/api/**", {}, { direction: "suppress" }),
    rec("ci::docs-lint:MD040"), rec("aw-verify::ui-component:interrupt@public/**", { archived: true })];
  const s1 = selectLessons(store, { prefixes: ["reviewer"], scope: "repo::acme/x", paths: ["scripts/build/manifest.mjs"] });
  t("the reviewer read keeps only the lesson whose glob covers a changed file", s1.ids.join() === "reviewer::correctness:error-path@scripts/build/**");
  t("an archived or ledger key is never returned", selectLessons(store, { prefixes: ["aw-verify"], paths: ["public/index.html"] }).loaded === 0
    && selectLessons(store, { prefixes: ["ci"], terms: ["docs-lint"], ledger: ["ci::docs-lint:MD040"] }).loaded === 0);
  const big = Array.from({ length: 9 }, (_, i) => rec(`ci::job${i}:E${i}`, {}, { lesson: "x".repeat(190) }));
  const s2 = selectLessons(big, { prefixes: ["ci"] });
  t("the read stays at ≤ 5 records and ≤ 1 KB", s2.loaded <= 5 && s2.bytes <= 1024 && s2.loaded > 0);
  const v = JSON.parse(buildValue({ sig: "docs-lint:MD040", lesson: "Fence with a language.", pr: 11, prior: { prs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10], lesson: "old" } }));
  t("a write merges prs, de-duplicated and capped at 10", v.prs.length === 10 && v.prs[0] === 2 && v.prs.at(-1) === 11 && v.lesson === "Fence with a language.");
  threw = false; try { buildValue({ sig: "a:b", lesson: "y".repeat(201) }); } catch { threw = true; }
  t("a lesson over 200 chars is refused", threw);
  const app = appliedKeys([{ key: "reviewer::correctness:error-path@scripts/build/**", direction: "suppress" }, { key: "reviewer::consumer-impact:contract-break@lib/**", direction: "amplify" },
    { key: "aw-verify::ui-component:interrupt@public/**" }, { key: "ci::docs-lint:MD040" }],
  ["[lesson] DROP reviewer::correctness:error-path@scripts/build/** scripts/build/manifest.mjs:4", '{"fp":"consumer-impact:contract-break:parseAmount@lib/currency.mjs","state":"open"}',
    "  Covers ui-component: primary-task=AC-1; interrupt=AC-3", "docs-lint\tpass\t12s"]);
  t("applied comes from artifacts: a drop, a confirmed finding, a Covers line, a green check", app.length === 4);
  t("proven: recurred, prevented, and neither", provenOf(rec("ci::docs-lint:MD040"))?.target === "AGENTS.md"
    && provenOf(rec("aw-verify::ui-component:interrupt@src/ui/**", { seen_count: 1 }, { prs: [30], applied_prs: [33, 36], seen_at_first_apply: 1 }))?.reason === "prevented"
    && provenOf(rec("aw-verify::ui-component:keyboard@src/ui/**", { seen_count: 2 }, { prs: [28, 34], applied_prs: [31, 35], seen_at_first_apply: 1 })) === null
    && provenOf(rec("reviewer::correctness:error-path@scripts/build/**", {}, { direction: "suppress" }))?.target === "scripts/build/.review.yaml");
  const dir = mkdtempSync(join(tmpdir(), "lessons-")), lines = [];
  try {
    writeFileSync(join(dir, "memories.jsonl"), store.map((r) => JSON.stringify(r)).join("\n"));
    const env = { EVAL_LOREKIT_STUB: join(dir, "memories.jsonl") }, say = (s) => lines.push(s);
    run(["search", "--prefix", "reviewer", "--paths", "scripts/build/x.mjs", "--scope", "repo::acme/x", "--out", join(dir, "l.json")], { env, cwd: dir, out: say });
    run(["write", "--prefix", "ci", "--sig", "docs-lint:md040", "--lesson", "Fence with a language.", "--pr", "4", "--trigger", "ci-fix"], { env, cwd: dir, out: say });
    run(["archive", "--key", "ci::docs-lint:MD040"], { env, cwd: dir, out: say });
    const opsText = readFileSync(join(dir, "ops.jsonl"), "utf8");
    t("file arm: search reads the stub, write and archive append to ops.jsonl", lines[0] === "LESSONS: arm=file loaded=1 bytes=" + JSON.parse(readFileSync(join(dir, "l.json"), "utf8")).bytes + " ids=reviewer::correctness:error-path@scripts/build/**"
      && /"op":"write","key":"ci::docs-lint:MD040"/.test(opsText) && /"op":"archive","key":"ci::docs-lint:MD040"/.test(opsText));
    lines.length = 0;
    run(["search", "--prefix", "reviewer"], { env: { AW_MEMORY: "off" }, cwd: dir, out: say });
    run(["search", "--prefix", "reviewer"], { env: { EVAL_LOREKIT_STUB: "missing.jsonl" }, cwd: dir, out: say });
    run(["search", "--prefix", "ci", "--terms", "docs-lint", "--scope", "repo::acme/x"], { env: {}, cwd: dir, out: say });
    t("off and a missing stub skip silently; live prints the one memory_search call", lines[0].startsWith("LESSONS: arm=off") && lines[1].startsWith("LESSONS: arm=off")
      && /^CALL mcp__lorekit__memory_search \{"q":"docs-lint","scopes":\["repo::acme\/x"\],"tags":\["loop::lessons","lessons::ci"\],"limit":5\}$/.test(lines[2]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log(failed ? `\n✗ lessons self-test: ${failed} failed` : "\n✓ lessons self-test: all checks passed");
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv.includes("--self-test")) selfTest();
  else { try { process.exit(run(process.argv.slice(2))); } catch (e) { console.error(`lessons: ${e.message}`); process.exit(2); } }
}
