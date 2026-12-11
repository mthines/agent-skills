// Model transports shared by the L2 runners. Add a backend here, not a second eval system.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const BACKENDS = {
  anthropic: {
    provider: "anthropic", defaultModel: "claude-sonnet-4-6",
    missing: (env) => !env.ANTHROPIC_API_KEY ? "no ANTHROPIC_API_KEY" : null,
    async ask({ model, env, system, input, maxTokens, timeoutMs }) {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model, max_tokens: maxTokens,
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: input }],
        }),
      });
      if (!res.ok) {
        const error = new Error(`API ${res.status}: ${(await res.text()).slice(0, 600)}`);
        error.status = res.status;
        throw error;
      }
      const body = await res.json();
      return { text: (body.content?.[0]?.text || "").trim(), usage: body.usage || null };
    },
  },
  codex: {
    provider: "openai", defaultModel: null, missing: () => null,
    async ask({ model, env, system, input, timeoutMs }) {
      // Outside the checkout: no project instructions, skills, MCP servers, or persisted session.
      // Replace the coding-agent instructions with the same rubric Anthropic gets as its system turn.
      const dir = mkdtempSync(join(tmpdir(), "l2-codex-"));
      try {
        const instructions = join(dir, "instructions.md");
        writeFileSync(instructions, system);
        const args = ["exec", "--model", model, "--json", "--ephemeral", "--ignore-user-config",
          "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only", "-C", dir,
          "--enable", "skip_host_skill_discovery", "--disable", "plugins", "--disable", "apps",
          "--disable", "shell_tool",
          "-c", `model_instructions_file=${JSON.stringify(instructions)}`,
          "-c", "skills.include_instructions=false", "-c", "skills.bundled.enabled=false",
          "-c", "suppress_unstable_features_warning=true",
          "-c", "project_doc_max_bytes=0", "-c", 'forced_login_method="chatgpt"',
          "-c", 'approval_policy="never"', "-"];
        const stdout = await new Promise((resolve, reject) => {
          const child = spawn("codex", args, { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
          let out = "", err = "", timedOut = false;
          const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
          child.stdout.on("data", (data) => { out += data; });
          child.stderr.on("data", (data) => { err = (err + data).slice(-4000); });
          child.on("error", (error) => { clearTimeout(timer); reject(error); });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (timedOut) reject(new Error(`codex timed out after ${timeoutMs}ms`));
            else if (code !== 0) reject(new Error(`codex exited ${code}: ${(err || out).slice(-1000)}`));
            else resolve(out);
          });
          child.stdin.on("error", () => {}); // A failed spawn can close stdin before the prompt is sent.
          child.stdin.end(input);
        });
        const events = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
        // Top-level `error` also carries retry notices, including successful WebSocket recovery.
        // Require a completed turn below; only turn.failed and the process exit are terminal.
        const failure = events.find((e) => e.type === "turn.failed");
        if (failure) throw new Error(`codex: ${failure.error?.message || failure.message || JSON.stringify(failure)}`);
        if (events.some((e) => e.type.startsWith("item.") && ["command_execution", "mcp_tool_call", "web_search", "file_change", "todo_list", "collab_tool_call"].includes(e.item?.type))) {
          throw new Error("codex used a tool instead of answering from the supplied rubric");
        }
        const completion = events.find((e) => e.type === "turn.completed");
        const reply = events.filter((e) => e.type === "item.completed" && e.item?.type === "agent_message").at(-1);
        if (!completion || !reply?.item.text?.trim()) throw new Error("codex returned no completed answer");
        const u = completion.usage;
        // Codex cached input is INCLUDED in input_tokens; Anthropic's fresh input excludes it.
        const usage = u ? {
          input_tokens: u.input_tokens - (u.cached_input_tokens || 0), output_tokens: u.output_tokens,
          cache_read_input_tokens: u.cached_input_tokens || 0,
        } : null;
        return { text: reply.item.text.trim(), usage };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  claude: {
    // Claude Code with the person's subscription login: --safe-mode drops CLAUDE.md, skills, plugins,
    // hooks, and MCP servers but keeps auth; ANTHROPIC_API_KEY is removed so the login is what pays.
    provider: "anthropic", defaultModel: "sonnet", missing: () => null,
    async ask({ model, env, system, input, timeoutMs }) {
      const dir = mkdtempSync(join(tmpdir(), "l2-claude-"));
      try {
        const prompt = join(dir, "system.md");
        writeFileSync(prompt, system);
        const args = ["-p", "--model", model, "--safe-mode", "--tools", "", "--no-session-persistence",
          "--output-format", "json", "--system-prompt-file", prompt];
        const { ANTHROPIC_API_KEY: _key, ...childEnv } = env;
        const stdout = await new Promise((resolve, reject) => {
          const child = spawn("claude", args, { cwd: dir, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
          let out = "", err = "", timedOut = false;
          const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
          child.stdout.on("data", (data) => { out += data; });
          child.stderr.on("data", (data) => { err = (err + data).slice(-4000); });
          child.on("error", (error) => { clearTimeout(timer); reject(error); });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (timedOut) reject(new Error(`claude timed out after ${timeoutMs}ms`));
            else if (code !== 0) reject(new Error(`claude exited ${code}: ${(err || out).slice(-1000)}`));
            else resolve(out);
          });
          child.stdin.on("error", () => {});
          child.stdin.end(input);
        });
        const r = JSON.parse(stdout);
        if (r.is_error || r.subtype !== "success") throw new Error(`claude: ${r.result || r.subtype || "error"}`);
        if (r.num_turns > 1) throw new Error("claude used a tool instead of answering from the supplied rubric");
        if (!r.result?.trim()) throw new Error("claude returned no completed answer");
        const u = r.usage;
        const usage = u ? { input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens || 0 } : null;
        return { text: r.result.trim(), usage };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
};

export function resolveBackend(argv = process.argv.slice(2), env = process.env) {
  function option(flag, fallback) {
    const i = argv.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
    if (i < 0) return fallback;
    const value = argv[i] === flag ? argv[i + 1] : argv[i].slice(flag.length + 1);
    if (!value?.trim() || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    return value;
  }
  const name = option("--backend", env.EVAL_BACKEND || "anthropic");
  const backend = BACKENDS[name];
  if (!Object.hasOwn(BACKENDS, name)) throw new Error(`Unknown eval backend ${JSON.stringify(name)}. Supported: ${Object.keys(BACKENDS).join(", ")}`);
  const model = option("--model", env.EVAL_MODEL || backend.defaultModel);
  if (!model?.trim()) throw new Error(`${name} requires --model or EVAL_MODEL (use the exact backend model ID)`);
  const timeoutMs = Number(env.EVAL_TIMEOUT_MS || 120000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("EVAL_TIMEOUT_MS must be a positive integer");
  return {
    name, model, provider: backend.provider, missing: backend.missing(env),
    anthropicCachePricing: name === "anthropic",
    ask: (system, input, maxTokens = 16) => backend.ask({ model, env, system, input, maxTokens, timeoutMs }),
  };
}

async function selfTest() {
  const { default: assert } = await import("node:assert/strict");
  const a = resolveBackend([], {});
  assert.equal(a.name, "anthropic");
  assert.equal(a.model, "claude-sonnet-4-6");
  assert.equal(a.missing, "no ANTHROPIC_API_KEY");
  assert.throws(() => resolveBackend(["--backend", "other"], {}), /Supported: anthropic, codex/);
  assert.throws(() => resolveBackend(["--backend", "toString"], {}), /Unknown/);
  assert.throws(() => resolveBackend(["--backend", "codex"], {}), /requires --model/);
  assert.equal(resolveBackend(["--backend=codex", "--model=gpt-6.1-sol"], {}).model, "gpt-6.1-sol");
  assert.equal(resolveBackend(["--backend=codex", "--model=gpt-6.1-sol"], {}).name, "codex");
  assert.throws(() => resolveBackend(["--backend="], {}), /requires a value/);
  assert.throws(() => resolveBackend(["--model="], {}), /requires a value/);
  for (const flag of ["--backend", "--model"]) assert.throws(() => resolveBackend([flag], {}), /requires a value/);
  assert.throws(() => resolveBackend([], { EVAL_TIMEOUT_MS: "NaN" }), /positive integer/);
  const fetchBefore = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, options) => {
      assert.deepEqual(JSON.parse(options.body), {
        model: "exact-anthropic", max_tokens: 47,
        system: [{ type: "text", text: "rubric", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: "case" }],
      });
      return { ok: true, json: async () => ({ content: [{ text: " Full " }], usage: { input_tokens: 7, output_tokens: 2 } }) };
    };
    assert.deepEqual(await resolveBackend(["--model", "exact-anthropic"], { ANTHROPIC_API_KEY: "fake" }).ask("rubric", "case", 47),
      { text: "Full", usage: { input_tokens: 7, output_tokens: 2 } });
    globalThis.fetch = async () => ({ ok: false, status: 429, text: async () => "quota" });
    await assert.rejects(a.ask("rubric", "case"), (e) => e.status === 429 && /quota/.test(e.message));
  } finally { globalThis.fetch = fetchBefore; }

  const dir = mkdtempSync(join(tmpdir(), "l2-backend-test-"));
  try {
    writeFileSync(join(dir, "codex"), `#!${process.execPath}
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const a = process.argv.slice(2);
assert.equal(a[a.indexOf('--model') + 1], 'gpt-6.1-sol');
const system = readFileSync(JSON.parse(a.find(x => x.startsWith('model_instructions_file=')).split('=').slice(1).join('=')), 'utf8');
const input = readFileSync(0, 'utf8');
assert(a.includes('--ignore-user-config') && a.includes('--ignore-rules') && a.includes('--ephemeral'));
assert(a.includes('read-only') && a.includes('project_doc_max_bytes=0'));
assert(a.includes('skills.include_instructions=false') && a.includes('skills.bundled.enabled=false'));
assert(a.includes('forced_login_method="chatgpt"'));
if (process.env.TEST_MODE === 'runner') {
  assert(system.includes('Reply with exactly one of: promoted, not-promoted'));
  assert(input.length > 0);
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'promoted'}}));
  console.log(JSON.stringify({type:'turn.completed'}));
  process.exit(0);
}
assert.equal(system, 'live rubric');
assert.equal(input, 'case input');
if (process.env.TEST_MODE === 'exit') { console.error('login expired'); process.exit(9); }
if (process.env.TEST_MODE === 'timeout') { await new Promise(r => setTimeout(r, 10000)); }
if (process.env.TEST_MODE === 'recovered' || process.env.TEST_MODE === 'stream-only') console.log(JSON.stringify({type:'error',message:'Reconnecting... 2/5 (403 Forbidden)'}));
const event = process.env.TEST_MODE === 'tool' ? {type:'item.completed',item:{type:'command_execution'}} : {type:'item.completed',item:{type:'agent_message',text:' Lite '}};
console.log(JSON.stringify(event));
if (process.env.TEST_MODE === 'failure') console.log(JSON.stringify({type:'turn.failed',error:{message:'bad model'}}));
else if (!['empty', 'stream-only'].includes(process.env.TEST_MODE)) console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:101,cached_input_tokens:70,output_tokens:3}}));
`, { mode: 0o700 });
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, EVAL_BACKEND: "anthropic", EVAL_MODEL: "wrong" };
    const backend = (extra = {}) => resolveBackend(["--backend", "codex", "--model", "gpt-6.1-sol"], { ...env, ...extra });
    assert.equal(backend().missing, null);
    assert.equal(backend().provider, "openai");
    assert.deepEqual(await backend().ask("live rubric", "case input"), {
      text: "Lite", usage: { input_tokens: 31, cache_read_input_tokens: 70, output_tokens: 3 },
    });
    assert.equal((await backend({ TEST_MODE: "recovered" }).ask("live rubric", "case input")).text, "Lite");
    for (const [mode, pattern] of [["exit", /login expired/], ["failure", /bad model/], ["empty", /no completed answer/], ["stream-only", /no completed answer/], ["tool", /used a tool/], ["timeout", /timed out/]]) {
      await assert.rejects(backend({ TEST_MODE: mode, EVAL_TIMEOUT_MS: mode === "timeout" ? "200" : "5000" }).ask("live rubric", "case input"), pattern);
    }
    await assert.rejects(backend({ PATH: dir + "/missing" }).ask("live rubric", "case input"), /ENOENT/);
    // Exercise the unchanged scorer through the real entry point: three of these six
    // established cases are promoted. A fixed answer must score 3/6 and breach 100%.
    const runner = new URL("./l2.mjs", import.meta.url);
    const run = spawnSync(process.execPath, [runner.pathname, "--backend", "codex", "--model", "gpt-6.1-sol", "--suite", "reviewer-agreement-bump"], {
      env: { ...env, TEST_MODE: "runner", EVAL_GATE: "100", EVAL_GATE_MIN_CASES: "1", EVAL_REQUIRE_KEY: "1",
        ANTHROPIC_API_KEY: "", OTEL_EXPORTER_OTLP_ENDPOINT: "", GITHUB_STEP_SUMMARY: "" },
      encoding: "utf8", timeout: 10000,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stdout, /reviewer-agreement-bump: 3\/6 \(50\.0%\)/);
    assert.match(run.stderr, /below the EVAL_GATE floor/);

    writeFileSync(join(dir, "claude"), `#!${process.execPath}
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const a = process.argv.slice(2);
assert.equal(a[a.indexOf('--model') + 1], 'sonnet');
assert(a.includes('--safe-mode') && a.includes('--no-session-persistence'));
assert.equal(a[a.indexOf('--tools') + 1], '');
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(readFileSync(a[a.indexOf('--system-prompt-file') + 1], 'utf8'), 'live rubric');
assert.equal(readFileSync(0, 'utf8'), 'case input');
const m = process.env.TEST_MODE;
if (m === 'exit') { console.error('not logged in'); process.exit(1); }
console.log(JSON.stringify({ type: 'result', subtype: m === 'failure' ? 'error_during_execution' : 'success', is_error: m === 'failure',
  num_turns: m === 'tool' ? 3 : 1, result: m === 'empty' ? '' : ' Full ', usage: { input_tokens: 9, output_tokens: 1, cache_read_input_tokens: 40 } }));
`, { mode: 0o700 });
    const claude = (extra = {}) => resolveBackend(["--backend", "claude"], { ...env, ANTHROPIC_API_KEY: "must-not-leak", EVAL_MODEL: "", ...extra });
    assert.equal(claude().model, "sonnet");
    assert.equal(claude().missing, null);
    assert.deepEqual(await claude().ask("live rubric", "case input"), { text: "Full", usage: { input_tokens: 9, output_tokens: 1, cache_read_input_tokens: 40 } });
    for (const [mode, pattern] of [["exit", /not logged in/], ["failure", /claude:/], ["empty", /no completed answer/], ["tool", /used a tool/]]) {
      await assert.rejects(claude({ TEST_MODE: mode }).ask("live rubric", "case input"), pattern);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  console.log("backend self-test: PASS (selection, Anthropic contract, Codex exact model, usage, failures, isolation)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href && process.argv.includes("--self-test")) {
  await selfTest();
}
