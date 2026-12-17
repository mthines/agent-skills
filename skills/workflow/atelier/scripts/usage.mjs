#!/usr/bin/env node
// usage.mjs — what a run spent: tokens per model and an estimated dollar cost, read from Amp's own usage report.
//
//   node usage.mjs --self-test       the cases of usage.test.mjs, then exit
//
// One `amp threads usage <thread> --details --start <iso> --end <iso>` call answers a time window, sub-agent
// requests included, so a stage's cost is that command run over the stage's own window. The report prices
// nothing in dollars for a subscription or key the user brings, so the dollars here are an estimate from a
// price table (atelier.defaults.yml `telemetry.pricing`), never a bill. Every function returns null instead of
// throwing: usage is telemetry, and telemetry never decides (rules/telemetry.md).

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig, loadDefaults } from "./config.mjs";
import { isMain } from "./lib.mjs";

export const USAGE_TIMEOUT_MS = 20_000;
const MICRO = 1_000_000;
const MAX_OUTPUT = 8 * 1024 * 1024;
const EXIT_GRACE_MS = 250;

const int = (s) => Number(String(s).replace(/,/g, ""));
const MS_PER_NS = 1_000_000n;

// The text of one usage report → { models: [{ model, requests, input, output }] one per model, cache_read, requests }, or null
// when the text is not a usage report. `input` counts cache reads, as the report does; `cache_read` is the
// window total from its "Input tokens" line, because the Models table does not split it per model.
export function parseUsageReport(text) {
	const s = String(text ?? "");
	if (!/^# Thread Usage\b/m.test(s)) return null;
	const inputLine = s.match(/^Input tokens: ([\d,]+)(?: \(([\d,]+) cache reads\))?/m);
	const requests = s.match(/^Requests: ([\d,]+)/m);
	if (!inputLine || !requests) return null;
	const section = s.match(/^## Models\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
	const models = [];
	for (const line of (section?.[1] ?? "").split("\n")) {
		if (!line.startsWith("|")) continue;
		const cells = line.split("|").slice(1, -1).map((c) => c.trim());
		if (cells.length < 4 || cells[0] === "Model" || /^-+:?$/.test(cells[0]) || !/^[\d,]+$/.test(cells[1])) continue;
		// Amp lists a model once per routing (Amp credits, a subscription), so one model can have several rows.
		const same = models.find((m) => m.model === cells[0]);
		if (same) { same.requests += int(cells[1]); same.input += int(cells[2]); same.output += int(cells[3]); }
		else models.push({ model: cells[0], requests: int(cells[1]), input: int(cells[2]), output: int(cells[3]) });
	}
	const total = models.reduce((n, m) => n + m.requests, 0);
	if (int(requests[1]) > 0 && (!models.length || total === 0)) return null;
	return { models, cache_read: inputLine[2] ? int(inputLine[2]) : 0, requests: int(requests[1]) };
}

// A window's tokens split per model (cache reads shared out by each model's share of input) and priced.
// `pricing` maps a model's display name, case-insensitively, to { input, output, cache_read } in USD per million
// tokens. The cost is null when any model in the window has no price: a partial sum would read as the whole.
export function estimateCost(report, pricing = {}) {
	if (!report?.models?.length) return null;
	const price = Object.fromEntries(Object.entries(pricing ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]));
	const totalInput = report.models.reduce((n, m) => n + m.input, 0);
	let cacheLeft = Math.min(report.cache_read, totalInput);
	const rows = report.models.map((m, i) => {
		const last = i === report.models.length - 1;
		const share = last ? cacheLeft : Math.min(cacheLeft, Math.round((report.cache_read * m.input) / (totalInput || 1)));
		cacheLeft -= share;
		const cache_read = Math.min(share, m.input);
		const p = price[m.model.trim().toLowerCase()];
		const usd = p ? ((m.input - cache_read) * p.input + cache_read * p.cache_read + m.output * p.output) / MICRO : null;
		return { model: m.model, requests: m.requests, input: m.input, output: m.output, cache_read, usd };
	});
	const priced = rows.every((r) => r.usd !== null);
	const usd = priced ? rows.reduce((n, r) => n + r.usd, 0) : null;
	return {
		models: rows, usd, micro_usd: usd === null ? null : Math.round(usd * MICRO),
		input: totalInput, output: rows.reduce((n, r) => n + r.output, 0), cache_read: rows.reduce((n, r) => n + r.cache_read, 0),
		requests: report.requests,
	};
}

const isoFloor = (ns) => new Date(Number(ns / MS_PER_NS)).toISOString();
const isoCeil = (ns) => new Date(Number((ns + MS_PER_NS - 1n) / MS_PER_NS)).toISOString();

// Run `bin args…`; { code, stdout } even for a failure or a timeout, never a throw and never a write to this process's stdout.
// The child leads its own process group so the timeout kills it and anything it started: a hung `amp` must not outlive the limit.
export function runCommand(bin, args, { timeout = USAGE_TIMEOUT_MS, env = process.env } = {}) {
	return new Promise((resolve) => {
		let settled = false;
		let child = null;
		let timer = null;
		const done = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		try {
			child = spawn(bin, args, { detached: true, stdio: ["ignore", "pipe", "ignore"], env, windowsHide: true });
		} catch {
			return done({ code: 1, stdout: "" });
		}
		const chunks = [];
		let size = 0;
		child.stdout.on("data", (c) => { if ((size += c.length) <= MAX_OUTPUT) chunks.push(c); });
		const finish = (code) => done({ code: typeof code === "number" ? code : 1, stdout: size > MAX_OUTPUT ? "" : Buffer.concat(chunks).toString("utf8") });
		const release = () => { try { child.stdout.destroy(); child.unref(); } catch {} };
		child.on("error", () => done({ code: 1, stdout: "" }));
		child.on("close", finish);
		// A descendant that left the group can hold the pipe open after amp exits: take what was written once amp is gone.
		child.on("exit", (code) => setTimeout(() => { finish(code); release(); }, EXIT_GRACE_MS).unref());
		timer = setTimeout(() => {
			try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
			done({ code: 1, stdout: "" });
			release();
		}, timeout);
	});
}

// One report per window, keyed like the request: `windows` is [{ key, startNs, endNs }] and the result a Map of key → report | null.
export async function readUsage({ thread, windows, exec = runCommand, bin = "amp", timeout = USAGE_TIMEOUT_MS, env = process.env }) {
	const out = new Map();
	await Promise.all(windows.map(async (w) => {
		try {
			const args = ["threads", "usage", thread, "--details", "--start", isoFloor(w.startNs), "--end", isoCeil(w.endNs)];
			const r = await exec(bin, args, { timeout, env });
			out.set(w.key, r?.code === 0 ? parseUsageReport(r.stdout) : null);
		} catch {
			out.set(w.key, null);
		}
	}));
	return out;
}

// The run's usage: { root, stages[] } of estimateCost() results (null where a window spent nothing or could not
// be read), or null when this run's harness cannot report usage. Never throws.
export async function collectUsage(run, { env = process.env, repoDir = repoRoot(), exec, pricing } = {}) {
	try {
		const f = run.facts ?? {};
		if (f.harness !== "amp" || !f.conversation || f.smoke === true || String(env.ATELIER_USAGE).toLowerCase() === "off") return null;
		const windows = [{ key: "root", startNs: run.startNs, endNs: run.endNs }];
		run.stages.forEach((s, i) => { if (s.endNs > s.startNs) windows.push({ key: `s${i}`, startNs: s.startNs, endNs: s.endNs }); });
		const timeout = Number(env.ATELIER_USAGE_TIMEOUT_MS) > 0 ? Number(env.ATELIER_USAGE_TIMEOUT_MS) : USAGE_TIMEOUT_MS;
		const reports = await readUsage({ thread: f.conversation, windows, ...(exec ? { exec } : {}), bin: env.ATELIER_AMP_BIN || "amp", env, timeout });
		if (![...reports.values()].some(Boolean)) return null;
		const table = pricing ?? (await loadPricing(repoDir));
		const price = (key) => {
			const r = reports.get(key);
			return r && r.requests > 0 ? estimateCost(r, table) : null;
		};
		return { root: price("root"), stages: run.stages.map((_, i) => price(`s${i}`)) };
	} catch {
		return null;
	}
}

// The checkout's top level, so a run finished from a subdirectory reads the repo's own atelier.yml; the cwd when git cannot say.
export function repoRoot(cwd = process.cwd()) {
	try {
		const r = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000 });
		return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : cwd;
	} catch {
		return cwd;
	}
}

// `telemetry.pricing` of the merged atelier config; the shipped prices when the repo's file is invalid, {} when nothing can be read (tokens still export, the cost is unknown).
// config.mjs is imported statically: it imports telemetry.mjs, so a dynamic import from inside telemetry.mjs's own
// top-level await would wait on a module that is waiting on it.
export async function loadPricing(repoDir) {
	try {
		return (await loadConfig(repoDir)).config.telemetry?.pricing ?? {};
	} catch {
		// One invalid key in the repo's file must not also drop the shipped prices.
		try {
			return (await loadDefaults()).telemetry?.pricing ?? {};
		} catch {
			return {};
		}
	}
}

if (isMain(import.meta.url) && process.argv.includes("--self-test")) {
	const r = spawnSync(process.execPath, [fileURLToPath(new URL("./usage.test.mjs", import.meta.url)), "--self-test"], { stdio: "inherit" });
	process.exit(r.status ?? 1);
}
