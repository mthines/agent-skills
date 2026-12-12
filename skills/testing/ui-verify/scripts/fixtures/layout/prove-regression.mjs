#!/usr/bin/env node
// prove-regression.mjs — end-to-end proof that layout-check-probe.js catches the
// dash0hq/dash0#30955-style overlap in a real browser, ignores intentional overlays
// (tooltips), and catches overflow and clipped text, against the static fixtures
// beside this file (README.md).
//
// Unlike grade-layout.mjs --self-test (canned probe output, run by L1 on every PR),
// this drives a real headless Chrome over the DevTools Protocol with a small
// zero-dependency client, so it proves the PROBE, not just the grading thresholds.
// Needs a local Chrome or Chromium; not part of the free, deterministic L1 gate.
//
// Usage:
//   node prove-regression.mjs
//   CHROME_BIN=/path/to/chrome node prove-regression.mjs

import { readFileSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROBE_SRC = readFileSync(join(HERE, "../../layout-check-probe.js"), "utf8");
const FIX = (name) => `file://${join(HERE, name)}`;

const CANDIDATES = [
  process.env.CHROME_BIN,
  "/home/user/.agent-browser/browsers/chrome-157.0.8103.78/chrome",
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
].filter(Boolean);

function findChrome() {
  for (const bin of CANDIDATES) {
    try {
      // spawn() never throws synchronously for a missing binary -- ENOENT only ever
      // surfaces on the async "error" event, which this loop does not listen for, so a
      // try/catch around spawn() alone never catches anything and always "finds" the
      // first candidate whether or not it exists. execFileSync blocks and throws
      // synchronously on ENOENT, so it is the check this loop actually needs.
      execFileSync(bin, ["--version"], { stdio: "ignore", timeout: 5000 });
      return bin;
    } catch {
      continue;
    }
  }
  return CANDIDATES[0];
}

function launchChrome(userDataDir) {
  const bin = findChrome();
  const proc = spawn(
    bin,
    ["--headless=new", "--disable-gpu", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "--disable-extensions", "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  return new Promise((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error(`chrome ("${bin}") did not start in time — set CHROME_BIN`)), 10000);
    proc.on("error", (e) => { clearTimeout(t); reject(new Error(`could not launch "${bin}": ${e.message} — set CHROME_BIN`)); });
    proc.stderr.on("data", (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(t); resolve({ proc, wsUrl: m[1] }); }
    });
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return new CDP(ws);
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }
}

async function collectAt(browser, sessionId, fileUrl, width, height, config) {
  await browser.send("Page.navigate", { url: fileUrl }, sessionId);
  await new Promise((r) => setTimeout(r, 300));
  await browser.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
  await new Promise((r) => setTimeout(r, 150));
  await browser.send("Runtime.evaluate", { expression: PROBE_SRC }, sessionId);
  const result = await browser.send(
    "Runtime.evaluate",
    { expression: `JSON.stringify(window.__layoutCheckProbe.collect(${JSON.stringify(config)}))`, returnByValue: true },
    sessionId
  );
  return JSON.parse(result.result.value);
}

const CONFIG = { exclude_selectors: [], min_intersection_ratio: 0.15, overflow_tolerance_px: 1 };

const CASES = [
  { name: "breadcrumb-overlap.html (the #30955 bug)", file: "breadcrumb-overlap.html", width: 375, expectType: "overlap", shouldFind: true },
  { name: "breadcrumb-fixed.html (the fix)", file: "breadcrumb-fixed.html", width: 375, expectType: "overlap", shouldFind: false },
  { name: "tooltip-overlay.html (intentional overlay, must be ignored)", file: "tooltip-overlay.html", width: 375, expectType: "overlap", shouldFind: false },
  { name: "overflow.html at mobile width", file: "overflow.html", width: 375, expectType: "overflow", shouldFind: true },
  { name: "overflow.html at desktop width", file: "overflow.html", width: 1440, expectType: "overflow", shouldFind: false },
  { name: "clipped.html (no fallback)", file: "clipped.html", width: 375, expectType: "clipped", shouldFind: true },
  { name: "clipped-with-title.html (has a fallback, must be ignored)", file: "clipped-with-title.html", width: 375, expectType: "clipped", shouldFind: false },
  { name: "button-over-content.html (a button on top of text)", file: "button-over-content.html", width: 375, expectType: "overlap", shouldFind: true },
  { name: "scrolled-list.html (rows clipped by their scroll container)", file: "scrolled-list.html", width: 375, expectType: "overlap", shouldFind: false },
  { name: "veiled.html (both under an opaque veil)", file: "veiled.html", width: 375, expectType: "overlap", shouldFind: false },
  { name: "sr-only.html (screen-reader-only text)", file: "sr-only.html", width: 375, expectType: "overlap", shouldFind: false },
];

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "layout-prove-"));
  const { proc, wsUrl } = await launchChrome(dir);
  try {
    const browser = await CDP.connect(wsUrl);
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });

    let pass = 0, fail = 0;
    for (const c of CASES) {
      const result = await collectAt(browser, sessionId, FIX(c.file), c.width, 800, CONFIG);
      const found = result.findings.some((f) => f.type === c.expectType);
      const ok = found === c.shouldFind;
      console.log(`${ok ? "✅" : "❌"} ${c.name} — findings: ${JSON.stringify(result.findings)}`);
      if (ok) pass++; else fail++;
    }
    console.log(`\nlayout-check-probe prove-regression: ${pass} passed, ${fail} failed`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    proc.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e.message); process.exit(2); });
