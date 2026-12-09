#!/usr/bin/env node
// telemetry-env-snapshot.mjs — the deterministic layer for the first-run telemetry onboarding flow
// (rules/telemetry.md § First run), committed as `scripts/fixtures/telemetry-env-snapshot.golden.txt`.
//
// The visual demo (assets/telemetry-onboarding.tape, rendered by render-telemetry-tape.sh) is NOT
// byte-reproducible: VHS samples a real pty at a framerate, and its own `.txt`/`.ascii` export mixes in
// mid-keystroke frames whose exact timing depends on system load — confirmed by rendering the same tape
// three times in a row on one machine and diffing: no two runs matched, even with TypingSpeed 0ms and a
// deterministic script. A frame-sampled capture cannot be the thing CI diffs byte-for-byte.
//
// This script is the thing CI diffs instead: it drives scripts/telemetry-env.mjs directly (spawnSync,
// no pty, no sampling), so its stdout and the files it writes are fully determined by the script's own
// logic — the same guarantee the self-tests already rely on. It exercises the exact sequence a user sees:
//   --check (missing) → --init (commented template) → cat .env → --check (present) →
//   --set --token <dummy> --dataset default → cat .env
// and normalizes away the one remaining source of run-to-run variance: the throwaway repo's own
// mkdtemp-random absolute path, replaced with the literal placeholder `<repo>` in the transcript.
//
//   node telemetry-env-snapshot.mjs [--check]   compare against the golden file; exit 1 and print a
//                                                unified-ish diff on mismatch
//   node telemetry-env-snapshot.mjs --write     regenerate the golden file from a fresh run
//   node telemetry-env-snapshot.mjs --self-test  the redaction and transcript logic itself, offline
//
// Exit: 0 match (or written), 1 mismatch, 2 error.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain, makeTester, parseArgs } from "./lib.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const TELEMETRY_ENV = join(HERE, "telemetry-env.mjs");
export const GOLDEN_FILE = join(HERE, "fixtures", "telemetry-env-snapshot.golden.txt");
const DUMMY_TOKEN = "dash0_dummy_token_12345";

// Every export-relevant key cleared: telemetry-env.mjs --check now reports `env <source>` the moment any
// of these is set (rules/telemetry.md § First run), and this host — any Amp orb with pr-reviewer's own
// PR_REVIEWER_OTLP_ENDPOINT configured — sets exactly one. Without this the demo's first "--check (missing)"
// step would read "env PR_REVIEWER_OTLP_ENDPOINT" on such a host and the golden file would never match.
const CLEARED_EXPORT_ENV = Object.fromEntries(
	["ATELIER_TELEMETRY", "ATELIER_OTLP_ENDPOINT", "ATELIER_OTLP_HEADERS", "PR_REVIEWER_TELEMETRY", "PR_REVIEWER_OTLP_ENDPOINT", "PR_REVIEWER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"].map((k) => [k, ""]),
);

function git(dir, args) {
	execFileSync("git", args, { cwd: dir, stdio: "ignore" });
}

// A throwaway repo whose .gitignore covers .agents/ — the same shape telemetry-env.mjs --init requires
// before it will write (rules/telemetry.md § First run's "refuses an un-gitignored path").
function makeRepo() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "telemetry-env-snapshot-")));
	git(dir, ["init", "-q"]);
	writeFileSync(join(dir, ".gitignore"), ".agents\n");
	git(dir, ["add", ".gitignore"]);
	git(dir, ["-c", "user.email=demo@example.com", "-c", "user.name=demo", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
	return dir;
}

function run(args, repo) {
	const r = spawnSync(process.execPath, [TELEMETRY_ENV, ...args, "--repo", repo], { encoding: "utf8", env: { ...process.env, ...CLEARED_EXPORT_ENV, AW_ENV_FILE: "off", ATELIER_HARNESS: "self-test" } });
	return (r.stdout || "").trim() + (r.stderr ? `\n${r.stderr.trim()}` : "");
}

// Every occurrence of the repo's own absolute path, replaced with a fixed placeholder: the one thing
// that differs between runs (mkdtemp's random suffix) and the only thing this function touches.
export function redact(text, repo) {
	return text.split(repo).join("<repo>");
}

export function buildTranscript(repo) {
	const lines = [];
	const step = (label, args, cmd) => {
		lines.push(`$ ${cmd}`);
		lines.push(redact(run(args, repo), repo));
		lines.push("");
	};
	step("check (missing)", ["--check"], "telemetry-env --check");
	step("init", ["--init"], "telemetry-env --init");
	lines.push("$ cat .agents/aw/.env");
	lines.push(redact(readFileSync(join(repo, ".agents", "aw", ".env"), "utf8").trimEnd(), repo));
	lines.push("");
	step("check (present)", ["--check"], "telemetry-env --check");
	step("set", ["--set", "--token", DUMMY_TOKEN, "--dataset", "default"], `telemetry-env --set --token ${DUMMY_TOKEN} --dataset default`);
	lines.push("$ cat .agents/aw/.env");
	lines.push(redact(readFileSync(join(repo, ".agents", "aw", ".env"), "utf8").trimEnd(), repo));
	return lines.join("\n").trimEnd() + "\n";
}

function freshTranscript() {
	const repo = makeRepo();
	try {
		return buildTranscript(repo);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
}

function diffLines(golden, actual) {
	const g = golden.split("\n");
	const a = actual.split("\n");
	const out = [];
	for (let i = 0; i < Math.max(g.length, a.length); i++) {
		if (g[i] !== a[i]) out.push(`line ${i + 1}:\n  golden: ${JSON.stringify(g[i] ?? "<missing>")}\n  actual: ${JSON.stringify(a[i] ?? "<missing>")}`);
	}
	return out;
}

function selfTest() {
	const { t, done } = makeTester("telemetry-env-snapshot");
	t("redact replaces every occurrence of the repo path", redact("/tmp/x/.env and /tmp/x again", "/tmp/x") === "<repo>/.env and <repo> again");
	t("redact leaves text with no match untouched", redact("nothing here", "/tmp/x") === "nothing here");

	// The actual determinism claim: two repos at two different random mkdtemp paths, run back to back,
	// must produce an IDENTICAL transcript once each repo's own path is redacted out of it.
	const repoA = makeRepo();
	const repoB = makeRepo();
	let transcriptA, transcriptB;
	try {
		transcriptA = buildTranscript(repoA);
		transcriptB = buildTranscript(repoB);
	} finally {
		rmSync(repoA, { recursive: true, force: true });
		rmSync(repoB, { recursive: true, force: true });
	}
	t("two independent runs at two different random paths produce an identical redacted transcript", transcriptA === transcriptB, diffLines(transcriptA, transcriptB).join("\n"));
	t("the transcript shows the template commented out before --set", /^#\s*ATELIER_OTLP_ENDPOINT=/m.test(transcriptA));
	t("the transcript shows both OTLP keys uncommented and filled after --set", /^ATELIER_OTLP_ENDPOINT=https:\/\/ingress\.eu-west-1\.aws\.dash0\.com$/m.test(transcriptA) && new RegExp(`^ATELIER_OTLP_HEADERS=Authorization=Bearer ${DUMMY_TOKEN},Dash0-Dataset=default$`, "m").test(transcriptA));
	t("the transcript never contains an un-redacted absolute path", !transcriptA.includes(tmpdir()));
	return done();
}

function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(selfTest());
	const actual = freshTranscript();
	if (a.write) {
		mkdirSync(join(HERE, "fixtures"), { recursive: true });
		writeFileSync(GOLDEN_FILE, actual);
		console.log(`wrote ${GOLDEN_FILE}`);
		return;
	}
	if (!existsSync(GOLDEN_FILE)) {
		console.error(`no golden file at ${GOLDEN_FILE} — run with --write first`);
		process.exitCode = 2;
		return;
	}
	const golden = readFileSync(GOLDEN_FILE, "utf8");
	if (golden === actual) {
		console.log("telemetry-env-snapshot: matches golden");
		return;
	}
	console.error("telemetry-env-snapshot: MISMATCH with golden — re-run with --write once you have checked the new output is correct, and commit the updated golden file");
	for (const d of diffLines(golden, actual)) console.error(d);
	process.exitCode = 1;
}

if (isMain(import.meta.url)) main();
