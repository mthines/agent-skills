#!/usr/bin/env node
// Non-secret personal onboarding record. Amp persists the same value through manage_amp,
// not an orb's home directory. This records decisions, never credentials or live readiness.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, makeTester, parseArgs } from "./lib.mjs";
import { BUILDER } from "./config.mjs";
import { detectHarness } from "./telemetry.mjs";

const choices = ["configured", "disabled", "declined", "deferred"];
const valid = (value) => choices.some((choice) => value === `v1:${choice}`);

// A plugin cache keeps one checkout per revision, so an alias to it breaks on the next update.
const MOVING = /[\\/](plugin-cache|global-plugins)[\\/]|[\\/]checkouts[\\/][0-9a-f]{40}[\\/]/;
export function aliasLine(skillDir, home = homedir()) {
	if (MOVING.test(`${skillDir}/`)) return "INIT: alias none — this copy of atelier lives in a plugin cache that moves on every update; run /atelier flow instead";
	const dir = skillDir.startsWith(`${home}/`) ? `$HOME${skillDir.slice(home.length)}` : skillDir;
	return `INIT: alias atelier='node "${dir}/scripts/atelier.mjs"' — optional; add it to your shell profile to run atelier flow, config --validate, or state by hand`;
}
const skillDir = () => process.env.CLAUDE_SKILL_DIR
	|| (existsSync(join(homedir(), ".claude/skills/atelier/SKILL.md")) ? join(homedir(), ".claude/skills/atelier") : dirname(dirname(fileURLToPath(import.meta.url))));

function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) return selfTest();
	if (a.help) {
		console.log("init.mjs --check | --complete --telemetry configured|disabled|declined|deferred [--builder aw|session|skill:<name>|command:<cmd>] | --self-test\nRecords onboarding decisions only. Amp completion prints the personal settings to persist with manage_amp.");
		return 0;
	}
	if (a.builder !== undefined && !BUILDER.test(String(a.builder))) {
		console.error("init: --builder must be aw, session, skill:<name>, or command:<cmd>");
		return 2;
	}
	if (Boolean(a.check) === Boolean(a.complete) || (a.complete && !choices.includes(a.telemetry))) {
		console.error("init: use --check, or --complete --telemetry configured|disabled|declined|deferred; see --help");
		return 2;
	}
	const amp = detectHarness() === "amp";
	const source = amp ? "personal-amp-settings" : "personal-file";
	const dir = join(homedir(), ".config/atelier");
	const path = join(dir, "init-state");
	if (a.check) {
		let value;
		try {
			value = amp ? process.env.ATELIER_INIT_STATE : readFileSync(path, "utf8").trim();
		} catch (e) {
			if (e.code !== "ENOENT") value = "invalid";
		}
		// A shell cannot read the personal Amp setting: an absent variable there is unknown, not missing.
		if (value === undefined && amp) console.log(`INIT: unknown ${source} — read ATELIER_INIT_STATE at personal scope with manage_amp`);
		else console.log(`INIT: ${value === undefined ? "missing" : valid(value) ? `done ${value.slice(3)}` : "invalid"} ${source}`);
		return 0;
	}
	const value = `v1:${a.telemetry}`;
	if (amp) {
		console.log(`INIT: persist-personal ATELIER_INIT_STATE=${value}`);
		if (a.builder) console.log(`INIT: persist-personal ATELIER_BUILDER=${a.builder}`);
		console.log(aliasLine(skillDir()));
		return 0;
	}
	const temp = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(temp, `${value}\n`, { mode: 0o600 });
		renameSync(temp, path);
	} catch {
		console.error("init: cannot save personal record; check permissions for ~/.config/atelier and rerun /atelier init");
		return 1;
	} finally {
		try {
			rmSync(temp, { force: true });
		} catch {
			console.error("init: cannot remove temporary personal record; check ~/.config/atelier for leftover .tmp files");
		}
	}
	if (a.builder) {
		// The profile holds only the builder (config.mjs personalBuilder); a repo that pins adapters.build still wins.
		try {
			writeFileSync(join(dir, "profile.yml"), `builder: ${a.builder}\n`, { mode: 0o600 });
		} catch {
			console.error("init: cannot save the builder; check permissions for ~/.config/atelier and rerun /atelier init");
			return 1;
		}
		console.log(`INIT: builder ${a.builder} personal-file`);
	}
	console.log(`INIT: done ${a.telemetry} ${source}`);
	console.log(aliasLine(skillDir()));
	return 0;
}

function selfTest() {
	const { t, done } = makeTester("init");
	const tmp = mkdtempSync(join(tmpdir(), "atelier-init-"));
	const home = join(tmp, "home");
	const state = join(home, ".config/atelier/init-state");
	const run = (args, extra = {}, cwd = tmp) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], {
		cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, ATELIER_HARNESS: "claude-code", AW_ENV_FILE: "off", ...extra },
	});
	try {
		t("first local invocation needs onboarding", run(["--check"]).stdout.trim() === "INIT: missing personal-file");
		t("checking does not create a marker", !existsSync(state));
		const marked = run(["--complete", "--telemetry", "declined"]);
		t("a decline is remembered locally", marked.status === 0 && run(["--check"]).stdout.trim() === "INIT: done declined personal-file");
		t("local record is owner-only", existsSync(state) && (statSync(state).mode & 0o777) === 0o600);
		mkdirSync(join(tmp, "another-checkout"));
		t("another checkout shares the person's decision", run(["--check"], {}, join(tmp, "another-checkout")).stdout.trim() === "INIT: done declined personal-file");
		t("local Claude auto-detection uses the persistent record", run(["--check"], { ATELIER_HARNESS: undefined, CLAUDECODE: "1" }).stdout.trim() === "INIT: done declined personal-file");
		t("a local marker cannot initialize an Amp orb", run(["--check"], { ATELIER_HARNESS: "amp" }).stdout.trim() === "INIT: unknown personal-amp-settings — read ATELIER_INIT_STATE at personal scope with manage_amp");
		const before = existsSync(state) ? readFileSync(state, "utf8") : "";
		const amp = run(["--complete", "--telemetry", "configured"], { ATELIER_HARNESS: "amp" });
		t("Amp requests managed persistence instead of claiming success", amp.status === 0 && amp.stdout.split("\n")[0] === "INIT: persist-personal ATELIER_INIT_STATE=v1:configured" && !/INIT: done/.test(amp.stdout));
		t("alias: a stable install gets a $HOME alias line", aliasLine("/h/u/.claude/skills/atelier", "/h/u") === `INIT: alias atelier='node "$HOME/.claude/skills/atelier/scripts/atelier.mjs"' — optional; add it to your shell profile to run atelier flow, config --validate, or state by hand`);
		t("✗ alias: a plugin-cache checkout gets none, since it moves on every update",
			["/h/u/.cache/amp/plugin-cache/mthines-skills/checkouts/" + "a".repeat(40) + "/skills/workflow/atelier", "/h/u/.cache/amp/global-plugins/x/atelier"].every((d) => aliasLine(d, "/h/u").startsWith("INIT: alias none")));
		t("completion prints exactly one alias line", (marked.stdout.match(/^INIT: alias /gm) ?? []).length === 1, marked.stdout);
		t("Amp leaves local state untouched", existsSync(state) && readFileSync(state, "utf8") === before);
		t("orb auto-detection ignores the local file", run(["--check"], { ATELIER_HARNESS: undefined, AMP_THREAD_ID: "T-fixture" }).stdout.trim().startsWith("INIT: unknown personal-amp-settings"));
		t("Amp with no variable exits 0 so a batched shell call never aborts", run(["--check"], { ATELIER_HARNESS: "amp" }).status === 0);
		t("local Amp shares managed state with orbs", run(["--check"], { ATELIER_HARNESS: undefined, AGENT: "amp", ATELIER_INIT_STATE: "v1:disabled" }).stdout.trim() === "INIT: done disabled personal-amp-settings");
		for (const choice of ["configured", "disabled", "declined", "deferred"]) {
			t(`fresh Amp home restores ${choice} from personal settings`, run(["--check"], {
				HOME: join(tmp, "fresh-orb"), ATELIER_HARNESS: "amp", ATELIER_INIT_STATE: `v1:${choice}`,
			}).stdout.trim() === `INIT: done ${choice} personal-amp-settings`);
		}
		t("unknown record version does not suppress onboarding", run(["--check"], { ATELIER_HARNESS: "amp", ATELIER_INIT_STATE: "v2:configured" }).stdout.trim() === "INIT: invalid personal-amp-settings");
		t("a forged choice is not echoed or accepted", run(["--check"], { ATELIER_HARNESS: "amp", ATELIER_INIT_STATE: "v1:token-value" }).stdout.trim() === "INIT: invalid personal-amp-settings");
		t("unsupported completion cannot overwrite the record", run(["--complete", "--telemetry", "exported"]).status === 2 && existsSync(state) && readFileSync(state, "utf8") === before);
		t("mutually exclusive commands are rejected", run(["--check", "--complete", "--telemetry", "configured"]).status === 2);
		t("help is side-effect free", run(["--help"]).status === 0 && existsSync(state) && readFileSync(state, "utf8") === before);
		writeFileSync(state, "v1:untrusted-value\n");
		t("malformed local state cannot suppress onboarding", run(["--check"]).stdout.trim() === "INIT: invalid personal-file");
		const built = run(["--complete", "--telemetry", "disabled", "--builder", "skill:my-flow"]);
		t("init records the person's builder in the profile", built.status === 0 && readFileSync(join(home, ".config/atelier/profile.yml"), "utf8") === "builder: skill:my-flow\n");
		t("✗ an unknown builder is refused before anything is written", run(["--complete", "--telemetry", "disabled", "--builder", "cursor"]).status === 2);
		const blockedHome = join(tmp, "blocked-home");
		mkdirSync(blockedHome);
		writeFileSync(join(blockedHome, ".config"), "not a directory");
		const blocked = run(["--complete", "--telemetry", "declined"], { HOME: blockedHome });
		t("an unwritable state location reports failure without claiming completion", blocked.status === 1 && !blocked.stdout.includes("done") && blocked.stderr.includes("cannot save personal record"));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	return done();
}

if (isMain(import.meta.url)) process.exit(main());
