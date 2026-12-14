#!/usr/bin/env node
// login-hook.mjs — signs the repo's test user in for a run, so the agent never handles the credentials.
//
// The agent asks for a session by writing a marker, `.agent/<branch>/verify/needs-login`:
//   {"env":"preview","url":"https://shop-git-feat-x.vercel.app"}
// This script, run by the agent's `--wait` (or sooner by an optional PostToolUse hook), finds the marker and
// runs that environment's `auth.refresh.command` from the committed `.agents/aw/environments.yml`, with
// the variables of the gitignored `.agents/aw/.env.test-user` (TESTING_USERNAME, TESTING_PASSWORD) and
// PREVIEW_URL in the command's environment only. When that file is absent — a host (CI, a sandbox) that
// already exports TESTING_USERNAME/TESTING_PASSWORD as real process env vars, instead of the file — the
// hook uses those directly rather than failing: `refresh.command` already inherits `process.env`, so
// nothing more is needed. The var names are `AW_TEST_USER_ENV_VARS` (comma-separated), default
// `TESTING_USERNAME,TESTING_PASSWORD`; only when neither the file nor every named var is present does the
// hook fail with "no credentials" — it never decides there is "no sign-in" just because the file is
// missing. It writes `verify/login-result` (no secret in it), a redacted `verify/login-hook.log`, and
// removes the marker. The agent then reads the result with --wait.
// A `refresh.command` that needs Playwright's Chromium and finds it missing exits non-zero with the
// installer's own "Executable doesn't exist … playwright install" text; the hook recognizes that text in
// the command's output and reports the specific, actionable reason instead of a bare exit code (the
// shipped login script templates also auto-install the browser once before giving up — see
// templates/scripts/login-credentials.mjs.template).
//
// Hook mode (stdin is the hook's JSON; its `cwd` picks the checkout). Always exits 0: a hook that fails
// must never block the agent's tool call; the outcome is in login-result.
//   node login-hook.mjs
// Agent side, after the call that wrote the marker (bounded; polls in Node, no shell sleep):
//   node login-hook.mjs --wait .agent/<branch>/verify [--timeout <seconds>]   → last line LOGIN: ok|failed — …
// With no hook installed, --wait signs in itself once the marker sits untouched past a short grace, so a
// hook only starts the login sooner; the agent still never sees a credential, only the status line.
// Manual run over one checkout: node login-hook.mjs --repo <dir>      Self-test: node login-hook.mjs --self-test
//
// The URL is checked before anything runs: a preview URL must be https and its host must match the
// environment's `url.comment.host_pattern` or `url.template`; a local URL must share `url`'s origin.
// The marker is written by an agent that reads untrusted pages, so it never chooses where the
// credentials are typed: the committed config does.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "./lib/yaml-lite.mjs";

export const MARKER = "needs-login";
const RUNNING = "needs-login.running";
const RESULT = "login-result";
const LOG = "login-hook.log";
export const ENV_FILE = ".agents/aw/.env.test-user";
export const REUSE_MS = 30 * 60 * 1000;
// Names `handle` checks in `process.env` when `ENV_FILE` (or `AW_TEST_USER_ENV_FILE`) does not exist,
// so a host that already exports the fixture user's credentials as real env vars is not treated as
// having none. Overridable (comma-separated) with `AW_TEST_USER_ENV_VARS`, for a repo whose convention
// uses other names.
export const DEFAULT_TEST_USER_VARS = ["TESTING_USERNAME", "TESTING_PASSWORD"];
const NO_HOOK_GRACE_MS = 5000;
// The installer's own wording (`playwright install`, `cdn.playwright.dev`, Playwright's exact
// "Executable doesn't exist" message) across every Playwright version — recognized, never guessed, so a
// renamed message is simply not matched rather than mis-happening to match something else.
const BROWSER_MISSING = /Executable doesn't exist|browserType\.launch:.*Looks like Playwright (?:Test |)was just installed|please run the following command.*playwright install/is;

// `verify/needs-login` anywhere under `.agent/` (a branch name holds slashes, so walk a few levels).
export function findMarkers(root, maxDepth = 6) {
  const base = join(root, ".agent");
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(dir, e.name);
      if (e.name === "verify" && existsSync(join(p, MARKER))) out.push(p);
      else if (depth < maxDepth) walk(p, depth + 1);
    }
  };
  walk(base, 0);
  return out;
}

export function parseMarker(text) {
  const s = String(text).trim();
  if (s.startsWith("{")) return JSON.parse(s);
  const o = {};
  for (const l of s.split("\n")) {
    const m = l.match(/^\s*(env|url|fresh)\s*[:=]\s*(.+?)\s*$/);
    if (m) o[m[1]] = m[1] === "fresh" ? m[2] === "true" : m[2];
  }
  return o;
}

export function parseDotenv(text) {
  const o = {};
  for (const raw of String(text).split("\n")) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    o[m[1]] = v;
  }
  return o;
}

// Why a URL may not receive the credentials, or null when it may.
export function urlProblem(envName, envCfg, rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return `"${rawUrl}" is not a URL`; }
  const url = envCfg?.url;
  if (typeof url === "string") {
    let want;
    try { want = new URL(url); } catch { return `environments.${envName}.url is not a URL`; }
    if (envName === "local" && want.origin === "http://localhost:3000" && u.protocol === "http:"
      && !u.username && !u.password && /^300[0-9]$/.test(u.port)
      && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*localhost$/.test(u.hostname)) return null;
    return u.origin === want.origin ? null : `${u.origin} is not environments.${envName}.url (${want.origin})`;
  }
  if (u.protocol !== "https:") return `${u.origin} is not https`;
  const patterns = [];
  if (url?.comment?.host_pattern) patterns.push(new RegExp(`^(?:${url.comment.host_pattern})$`));
  if (typeof url?.template === "string") {
    try {
      new URL(url.template.replace(/\{pr\}/g, "0"));
      const esc = (x) => x.replace(/[.+^$()|[\]\\*?]/g, "\\$&");
      patterns.push(new RegExp("^" + url.template.replace(/^[a-z]+:\/\//, "").split("/")[0].split("{pr}").map(esc).join("\\d+") + "$"));
    } catch { /* an unparsable template checks nothing */ }
  }
  if (!patterns.length) return `environments.${envName}.url has no host_pattern or template to check ${u.host} against`;
  return patterns.some((re) => re.test(u.host)) ? null : `${u.host} matches no host_pattern or template of environments.${envName}.url`;
}

const redact = (text, secrets) => secrets.filter((s) => s && s.length >= 3)
  .reduce((t, s) => t.split(s).join("***"), String(text));

const gitRoot = (cwd) => {
  try { return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return cwd; }
};
const gitIgnored = (root, rel) => spawnSync("git", ["check-ignore", "-q", rel], { cwd: root }).status === 0;
// A new worktree often lacks the gitignored env file: use the first other worktree of this repo that has it.
const inWorktrees = (root, rel) => {
  const out = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout || "";
  return out.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9))
    .find((w) => w !== root && existsSync(join(w, rel)));
};
const mtime = (p) => { try { return statSync(p).mtimeMs; } catch { return 0; } };

// One marker → one login attempt. Returns the result it wrote.
export function handle(root, verifyDir, { envFile = process.env.AW_TEST_USER_ENV_FILE || ENV_FILE } = {}) {
  const marker = join(verifyDir, MARKER), running = join(verifyDir, RUNNING);
  try { renameSync(marker, running); } catch { return null; } // another hook took it
  const write = (status, reason, extra = {}) => {
    const r = { status, reason, at: new Date().toISOString(), ...extra };
    writeFileSync(join(verifyDir, RESULT + ".tmp"), JSON.stringify(r) + "\n");
    renameSync(join(verifyDir, RESULT + ".tmp"), join(verifyDir, RESULT));
    rmSync(running, { force: true });
    return r;
  };
  let req;
  try { req = parseMarker(readFileSync(running, "utf8")); } catch (e) { return write("failed", `marker unreadable: ${e.message}`); }
  if (!req.env || !req.url) return write("failed", "marker needs env and url");

  const cfgPath = join(root, ".agents/aw/environments.yml");
  if (!existsSync(cfgPath)) return write("failed", "no .agents/aw/environments.yml", { env: req.env });
  let envCfg;
  try { envCfg = parseYaml(readFileSync(cfgPath, "utf8"))?.environments?.[req.env]; } catch (e) { return write("failed", `environments.yml: ${e.message}`, { env: req.env }); }
  if (!envCfg) return write("failed", `no environments.${req.env}`, { env: req.env });
  const refresh = envCfg.auth?.refresh;
  if (!refresh?.command) return write("failed", `no environments.${req.env}.auth.refresh.command`, { env: req.env });
  const bad = urlProblem(req.env, envCfg, req.url);
  if (bad) return write("failed", `url refused: ${bad}`, { env: req.env });

  let envRoot = root;
  if (!isAbsolute(envFile) && !existsSync(join(root, envFile))) envRoot = inWorktrees(root, envFile) ?? root;
  const envPath = isAbsolute(envFile) ? envFile : join(envRoot, envFile);
  const testUserVars = (process.env.AW_TEST_USER_ENV_VARS || DEFAULT_TEST_USER_VARS.join(","))
    .split(",").map((v) => v.trim()).filter(Boolean);
  let creds = {};
  if (existsSync(envPath)) {
    const inRepo = !relative(envRoot, envPath).startsWith("..");
    if (inRepo && !gitIgnored(envRoot, relative(envRoot, envPath))) return write("failed", `${envFile} is not gitignored; refusing to read it`, { env: req.env });
    creds = parseDotenv(readFileSync(envPath, "utf8"));
  } else {
    // No file — the credentials may already be real env vars on this host (CI, a sandbox that injects
    // secrets directly), not a reason to call this "no sign-in": `refresh.command` below inherits
    // `process.env` regardless, so nothing else is needed once every named var is present.
    const present = testUserVars.every((v) => process.env[v] != null && process.env[v] !== "");
    if (!present) return write("failed", `no credentials: no ${envFile}, and ${testUserVars.join("/")} not set in the environment`, { env: req.env });
  }

  const state = envCfg.auth?.storage_state ? join(root, envCfg.auth.storage_state) : null;
  // A session is per host: keep a copy per host and reuse one under REUSE_MS old, so moving between a base and a
  // head preview signs in once per host, not on every switch. `fresh: true` on the marker forces a real sign-in.
  const host = (() => { try { return new URL(req.url).host; } catch { return null; } })();
  // Only a gitignored copy is kept, so a session never lands in a commit. The copy is reused only when it differs
  // from the session in use: an identical one is the session that just failed, and handing it back would loop.
  const candidate = state && host ? state.replace(/(\.json)?$/, `@${host}$1`) : null;
  const perHost = candidate && gitIgnored(root, relative(root, candidate)) ? candidate : null;
  const same = () => existsSync(state) && readFileSync(state).equals(readFileSync(perHost));
  if (perHost && !req.fresh && existsSync(perHost) && Date.now() - mtime(perHost) < REUSE_MS && !same()) {
    copyFileSync(perHost, state);
    return write("ok", `reused this host's session from ${Math.round((Date.now() - mtime(perHost)) / 60000)} min ago`, { env: req.env, storage_state: envCfg.auth.storage_state, reused: true });
  }
  const before = state ? mtime(state) : 0;
  const timeout = (Number(refresh.timeout_seconds) || 300) * 1000;
  const run = spawnSync("sh", ["-c", String(refresh.command)], {
    cwd: root, timeout, encoding: "utf8",
    env: { ...process.env, ...creds, PREVIEW_URL: req.url, AUTH_STORAGE_STATE: envCfg.auth?.storage_state ?? "" },
  });
  // Redact every credential value the command's environment could hold: the file's own entries, plus
  // the named test-user vars when they came from `process.env` rather than the (absent) file.
  const secrets = [...Object.values(creds), ...testUserVars.map((v) => process.env[v]).filter(Boolean)];
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  writeFileSync(join(verifyDir, LOG), redact(`$ refresh.command (env ${req.env}, ${req.url})\n${output}\nexit ${run.status ?? run.signal}\n`, secrets));
  if (run.error?.code === "ETIMEDOUT" || run.signal === "SIGTERM") return write("failed", `refresh.command timed out after ${timeout / 1000}s`, { env: req.env });
  if (run.status !== 0) {
    const reason = BROWSER_MISSING.test(output)
      ? `Playwright's Chromium is not installed; run \`npx playwright install chromium\` and re-run (see ${LOG})`
      : `refresh.command exited ${run.status}; see ${LOG}`;
    return write("failed", reason, { env: req.env });
  }
  if (state && mtime(state) <= before) return write("failed", `${envCfg.auth.storage_state} was not refreshed`, { env: req.env });
  if (perHost) copyFileSync(state, perHost);
  return write("ok", "signed in", { env: req.env, storage_state: envCfg.auth?.storage_state ?? null });
}

export function runHook(cwd, opts) {
  const root = gitRoot(cwd);
  return findMarkers(root).map((dir) => handle(root, dir, opts)).filter(Boolean);
}

// The agent's bounded wait: the result; a marker no hook took within the grace is handled here, in this process.
export async function waitFor(verifyDir, timeoutS = 360, graceMs = NO_HOOK_GRACE_MS, root = gitRoot(verifyDir)) {
  const start = Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (;;) {
    const resultPath = join(verifyDir, RESULT);
    if (existsSync(resultPath)) {
      const r = JSON.parse(readFileSync(resultPath, "utf8"));
      return r.status === "ok" ? "LOGIN: ok" : `LOGIN: failed — ${r.reason}`;
    }
    const elapsed = Date.now() - start;
    if (existsSync(join(verifyDir, MARKER)) && !existsSync(join(verifyDir, RUNNING)) && elapsed >= graceMs) {
      const r = handle(root, verifyDir);
      if (r) return r.status === "ok" ? "LOGIN: ok" : `LOGIN: failed — ${r.reason}`;
      continue; // a late hook took the marker: wait for its result
    }
    if (!existsSync(join(verifyDir, MARKER)) && !existsSync(join(verifyDir, RUNNING))) return "LOGIN: failed — no marker and no result";
    if (elapsed >= timeoutS * 1000) return `LOGIN: failed — no result after ${timeoutS}s`;
    await sleep(250);
  }
}

async function selfTest() {
  let pass = 0, fail = 0;
  const t = (name, cond) => { if (cond) pass++; else { fail++; console.error(`FAIL ${name}`); } };
  const dir = mkdtempSync(join(tmpdir(), "login-hook-"));
  try {
    const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
    git("init", "-q");
    mkdirSync(join(dir, ".agents/aw"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), ".agent/\n.agents/aw/.env.test-user\n.auth/\n");
    // The login stand-in writes the state only when the credentials reached it, and echoes them to test redaction.
    const login = `mkdir -p .auth && [ "$TESTING_USERNAME" = e2e@x.dev ] && [ "$TESTING_PASSWORD" = 's3cret pw' ] && echo "user $TESTING_USERNAME pw $TESTING_PASSWORD at $PREVIEW_URL" && date +%s%N > .auth/preview.json`;
    // A refresh.command that needs Playwright's Chromium and finds it missing: exits non-zero with the
    // installer's own wording, never a secret.
    const chromiumMissing = `echo "browserType.launch: Executable doesn't exist at /tmp/ms-playwright/chromium-1234/chrome-linux/chrome" 1>&2 && exit 7`;
    writeFileSync(join(dir, ".agents/aw/environments.yml"), [
      "version: 1", "environments:",
      "  local:", "    url: http://localhost:5173", "    auth:", "      storage_state: .auth/local.json",
      "      refresh: { command: 'mkdir -p .auth && date +%s%N > .auth/local.json' }",
      "  preview:", "    url:", "      from: pr-deployment",
      "      comment: { authors: [\"vercel[bot]\"], host_pattern: 'shop-git-[a-z0-9-]+\\.vercel\\.app' }",
      "    auth:", "      storage_state: .auth/preview.json", "      refresh:", "        when: always",
      `        command: >-\n          sh -c '${login.replace(/'/g, "'\\''")}'`, "        timeout_seconds: 30",
      "  chromium:", "    url: http://localhost:4000", "    auth:", "      storage_state: .auth/chromium.json",
      "      refresh:",
      `        command: >-\n          sh -c '${chromiumMissing.replace(/'/g, "'\\''")}'`, "",
    ].join("\n"));
    writeFileSync(join(dir, ENV_FILE), "TESTING_USERNAME=e2e@x.dev\nTESTING_PASSWORD='s3cret pw'\n");
    const vd = join(dir, ".agent/feat/x/verify");
    mkdirSync(vd, { recursive: true });
    // `fresh: true` by default, so a test about the sign-in itself never passes through a reused session.
    const mark = (o) => { rmSync(join(vd, RESULT), { force: true }); writeFileSync(join(vd, MARKER), JSON.stringify({ fresh: true, ...o })); };
    const result = () => JSON.parse(readFileSync(join(vd, RESULT), "utf8"));

    t("no marker: the hook does nothing", runHook(dir).length === 0 && !existsSync(join(vd, RESULT)));
    t("a marker under a branch with a slash is found", (mark({ env: "preview", url: "https://shop-git-feat-x.vercel.app" }), findMarkers(dir).length === 1));
    const [r] = runHook(dir);
    t("preview sign-in succeeds with the env file's credentials", r?.status === "ok" && existsSync(join(dir, ".auth/preview.json")));
    t("the marker is removed", !existsSync(join(vd, MARKER)) && !existsSync(join(vd, RUNNING)));
    const log = readFileSync(join(vd, LOG), "utf8");
    t("the log is redacted", !log.includes("s3cret pw") && !log.includes("e2e@x.dev") && log.includes("***"));
    t("the result holds no secret", !readFileSync(join(vd, RESULT), "utf8").includes("s3cret"));
    t("--wait reads ok", (await waitFor(vd, 2)) === "LOGIN: ok");

    // One session per host: switching back to a host reuses its copy; the same host, or fresh: true, signs in again.
    const statePath = join(dir, ".auth/preview.json");
    const hostX = "https://shop-git-feat-x.vercel.app", hostA = "https://shop-git-a.vercel.app";
    mark({ env: "preview", url: hostA }); runHook(dir);
    const sessionA = readFileSync(statePath, "utf8");
    mark({ env: "preview", url: hostX, fresh: false }); runHook(dir);
    t("switching to a host signed in earlier reuses its session", result().reused === true && readFileSync(statePath, "utf8") === readFileSync(join(dir, ".auth/preview@shop-git-feat-x.vercel.app.json"), "utf8") && readFileSync(statePath, "utf8") !== sessionA);
    mark({ env: "preview", url: hostX, fresh: false }); runHook(dir);
    t("asking again for the host whose session is in use signs in for real (that session just failed)", result().status === "ok" && !result().reused);
    mark({ env: "preview", url: hostA, fresh: true }); runHook(dir);
    t("fresh: true signs in even when another session is cached", result().status === "ok" && !result().reused);
    writeFileSync(join(dir, ".gitignore"), ".agent/\n.agents/aw/.env.test-user\n.auth/preview.json\n.auth/local.json\n");
    mark({ env: "preview", url: "https://shop-git-b.vercel.app" }); runHook(dir);
    t("a per-host copy is never written where git would not ignore it", result().status === "ok" && !existsSync(join(dir, ".auth/preview@shop-git-b.vercel.app.json")));
    writeFileSync(join(dir, ".gitignore"), ".agent/\n.agents/aw/.env.test-user\n.auth/\n");

    mark({ env: "preview", url: "https://evil.example.com/login" });
    const before = statSync(join(dir, ".auth/preview.json")).mtimeMs;
    runHook(dir);
    t("a host outside host_pattern is refused before the command runs", result().status === "failed" && /url refused/.test(result().reason) && statSync(join(dir, ".auth/preview.json")).mtimeMs === before);
    mark({ env: "preview", url: "http://shop-git-feat-x.vercel.app" });
    runHook(dir);
    t("a preview URL over http is refused", /not https/.test(result().reason));
    mark({ env: "local", url: "http://localhost:5173/sign-in" });
    runHook(dir);
    t("local: the url's origin is accepted", result().status === "ok" && existsSync(join(dir, ".auth/local.json")));
    mark({ env: "local", url: "http://localhost:9999" });
    runHook(dir);
    t("local: another origin is refused", /url refused/.test(result().reason));
    mark({ env: "staging", url: "https://x" });
    runHook(dir);
    t("an unknown environment fails", /no environments.staging/.test(result().reason));
    writeFileSync(join(vd, MARKER), "env: preview\nurl: https://shop-git-a.vercel.app\n");
    rmSync(join(vd, RESULT), { force: true });
    runHook(dir);
    t("a key: value marker is read", result().status === "ok");

    writeFileSync(join(dir, ".gitignore"), ".agent/\n.auth/\n");
    mark({ env: "preview", url: "https://shop-git-feat-x.vercel.app" });
    runHook(dir);
    t("an env file that is not gitignored is never read", /not gitignored/.test(result().reason));
    writeFileSync(join(dir, ".gitignore"), ".agent/\n.agents/aw/.env.test-user\n.auth/\n");

    // No .env.test-user file, but the credentials are already real env vars on this host (CI, a sandbox
    // that injects secrets directly): the hook must not decide "no sign-in" just because the file is
    // absent -- it reads process.env instead, since refresh.command inherits it either way.
    // The fixture's own creds are read back from the file (never retyped) so this test exercises the
    // exact value the stand-in login checks, whatever that value is.
    const fixtureCreds = parseDotenv(readFileSync(join(dir, ENV_FILE), "utf8"));
    rmSync(join(dir, ENV_FILE), { force: true });
    mark({ env: "preview", url: "https://shop-git-feat-x.vercel.app" });
    Object.assign(process.env, fixtureCreds);
    try {
      runHook(dir);
      t("no .env.test-user file, but TESTING_USERNAME/PASSWORD are real env vars: sign-in still succeeds", result().status === "ok");
      const log2 = readFileSync(join(vd, LOG), "utf8");
      t("the log redacts credentials that came from process.env too, not only the file", !log2.includes(fixtureCreds.TESTING_PASSWORD) && !log2.includes(fixtureCreds.TESTING_USERNAME) && log2.includes("***"));
    } finally {
      for (const k of Object.keys(fixtureCreds)) delete process.env[k];
    }

    // Neither the file nor the env vars: a specific, named reason -- never a bare "no .env.test-user"
    // that reads as "no sign-in available" when the real cause is "nobody set it up yet".
    mark({ env: "preview", url: "https://shop-git-feat-x.vercel.app" });
    runHook(dir);
    t("no file and no env vars: a named \"no credentials\" reason naming both", result().status === "failed" && /no credentials/.test(result().reason) && /TESTING_USERNAME/.test(result().reason) && /TESTING_PASSWORD/.test(result().reason));

    // AW_TEST_USER_ENV_VARS lets a repo whose convention uses other names still skip the file.
    mark({ env: "preview", url: "https://shop-git-feat-x.vercel.app" });
    process.env.AW_TEST_USER_ENV_VARS = "TESTING_USERNAME, TESTING_PASSWORD";
    Object.assign(process.env, fixtureCreds);
    try {
      runHook(dir);
      t("AW_TEST_USER_ENV_VARS is read (and trimmed) when the file is absent", result().status === "ok");
    } finally {
      delete process.env.AW_TEST_USER_ENV_VARS;
      for (const k of Object.keys(fixtureCreds)) delete process.env[k];
    }

    // Restore the file: the tests below assume it exists.
    writeFileSync(join(dir, ENV_FILE), Object.entries(fixtureCreds).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");

    // A new linked worktree has no copy of the gitignored env file: the hook finds it in another worktree.
    git("add", ".gitignore", ".agents/aw/environments.yml");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "--no-verify", "-qm", "x"], { cwd: dir, stdio: "ignore" });
    const wt = realpathSync(dir) + "-wt";
    git("worktree", "add", "-q", wt);
    try {
      const wvd = join(wt, ".agent/feat/x/verify");
      mkdirSync(wvd, { recursive: true });
      writeFileSync(join(wvd, MARKER), JSON.stringify({ env: "preview", url: "https://shop-git-feat-x.vercel.app" }));
      const [w] = runHook(wt);
      t("a new worktree without the env file signs in with another worktree's copy", w?.status === "ok" && existsSync(join(wt, ".auth/preview.json")));
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }

    // A refresh.command that fails because Playwright's Chromium is missing gets a specific, actionable
    // reason (install command named), never a bare "exited 7; see login-hook.log".
    mark({ env: "chromium", url: "http://localhost:4000" });
    runHook(dir);
    t("a refresh.command that fails on a missing Chromium names the install command", result().status === "failed" && /playwright install chromium/.test(result().reason) && /Chromium is not installed/.test(result().reason));

    mark({ env: "preview", url: "https://shop-git-feat-x.vercel.app" });
    rmSync(join(dir, ".auth/preview.json"), { force: true });
    t("--wait with no hook installed signs in itself", (await waitFor(vd, 30, 0, dir)) === "LOGIN: ok" && existsSync(join(dir, ".auth/preview.json")) && !existsSync(join(vd, MARKER)));
    mark({ env: "preview", url: "https://evil.example.com" });
    t("✗ --wait with no hook still refuses a URL off the environment's hosts", (await waitFor(vd, 30, 0, dir)).startsWith("LOGIN: failed — url refused"));
    rmSync(join(vd, RESULT), { force: true });
    writeFileSync(join(vd, RUNNING), "{}");
    t("--wait while the hook runs: bounded by the timeout", (await waitFor(vd, 0.3)).includes("no result after"));
    rmSync(join(vd, RUNNING), { force: true });
    t("a marker already taken is skipped", handle(dir, vd) === null);
    const outside = mkdtempSync(join(tmpdir(), "login-hook-env-"));
    writeFileSync(join(outside, "env"), "TESTING_USERNAME=e2e@x.dev\nTESTING_PASSWORD='s3cret pw'\n");
    mark({ env: "preview", url: "https://shop-git-feat-x.vercel.app" });
    for (const r of runHook(dir, { envFile: join(outside, "env") })) t("an absolute env file outside the checkout is used as is", r.status === "ok");
    rmSync(outside, { recursive: true, force: true });

    t("dotenv: export, quotes, comments", JSON.stringify(parseDotenv("export A=1\nB=\"x y\" \nC=z # note\n# D=4\n")) === JSON.stringify({ A: "1", B: "x y", C: "z" }));
    const local = { url: "http://localhost:3000" };
    for (const url of ["http://iterate-secrets.localhost:3000/agent0", "http://branch.localhost:3009", "http://localhost:3001"]) {
      t(`local: accepts ${url}`, urlProblem("local", local, url) === null);
    }
    for (const url of ["http://branch.localhost:3010", "http://branch.localhost:30000", "http://branch.localhost.example:3000", "http://notlocalhost:3000", "https://branch.localhost:3000", "http://user@branch.localhost:3000"]) {
      t(`local: refuses ${url}`, urlProblem("local", local, url) !== null);
    }
    t("preview does not inherit local worktree origins", urlProblem("preview", local, "http://branch.localhost:3000") !== null);
    t("other configured local origins remain exact", urlProblem("local", { url: "http://localhost:5173" }, "http://branch.localhost:3000") !== null);
    t("template host check", urlProblem("preview", { url: { template: "https://shop-pr-{pr}.vercel.app" } }, "https://shop-pr-42.vercel.app") === null
      && urlProblem("preview", { url: { template: "https://shop-pr-{pr}.vercel.app" } }, "https://shop-pr-x.vercel.app") !== null);
    t("template: only the {pr} slot is a number", urlProblem("preview", { url: { template: "https://preview-10-{pr}.x.dev" } }, "https://preview-1999-3.x.dev") !== null
      && urlProblem("preview", { url: { template: "https://preview-10-{pr}.x.dev" } }, "https://preview-10-3.x.dev") === null);
    t("no pattern at all: refused", urlProblem("preview", { url: { from: "pr-deployment" } }, "https://a.vercel.app") !== null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`login-hook self-test: ${pass} passed, ${fail} failed`);
  return fail === 0 ? 0 : 1;
}

async function main() {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes("--self-test")) process.exit(await selfTest());
  if (argv.includes("--wait")) {
    const line = await waitFor(opt("--wait"), Number(opt("--timeout")) || 360);
    console.log(line);
    process.exit(line === "LOGIN: ok" ? 0 : 1);
  }
  let cwd = opt("--repo") ?? process.cwd();
  if (!argv.includes("--repo") && !process.stdin.isTTY) {
    try { cwd = JSON.parse(readFileSync(0, "utf8") || "{}").cwd || cwd; } catch { /* not hook JSON: use the process cwd */ }
  }
  try {
    for (const r of runHook(cwd)) console.log(`aw-verify login-hook: ${r.env ?? "?"} ${r.status} — ${r.reason}`);
  } catch (e) {
    console.log(`aw-verify login-hook: error — ${e.message}`);
  }
  process.exit(0);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}
if (isMainModule()) main();
