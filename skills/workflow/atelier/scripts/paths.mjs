#!/usr/bin/env node
// paths.mjs — the one place a bash snippet in this skill resolves a sibling skill's directory,
// so SKILL.md and its rules/*.md never hard-code `$HOME/.claude/skills/<name>` again (cause 6 in
// the adherence fix plan: that fallback is the one convention Amp never has, since its skills live
// in a plugin-cache checkout, not under ~/.claude). Wraps lib.mjs's `skillDir`, which already knows
// the real precedence (an env override, the same checkout, ~/.claude/skills, ~/.agents/skills).
//
//   node paths.mjs <name>                 prints the resolved directory, or exits 2 naming every
//                                          path it tried (<name> must be a skill in lib.mjs's
//                                          COMPANION_SKILLS table: aw, autonomous-workflow, ticket,
//                                          create-pr, prepare, review-loop, aw-verify, ui-verify,
//                                          deployment-verify)
//   node paths.mjs --check [<name>…]      prints RESOLVED/MISSING for each (default: every companion);
//                                          exit 0 only when every one resolved — preflight.mjs's own
//                                          loud up-front check runs the same unresolvedCompanions()
//   node paths.mjs --self-test
//
// A missing companion is never a soft gap here: Step 0 fails loudly on it before any stage runs
// (rules/step0.md § Script paths), rather than discovering it mid-run as a raw MODULE_NOT_FOUND
// the way `ticket`'s hard-coded fallback used to.

import { COMPANION_SKILLS, isMain, makeTester, parseArgs, skillDir, unresolvedCompanions } from "./lib.mjs";

function selfTest() {
	const { t, done } = makeTester("paths");
	t("every COMPANION_SKILLS entry resolves from this checkout", unresolvedCompanions().length === 0,
		JSON.stringify(unresolvedCompanions()));
	t("an unknown name is reported missing, not silently skipped", unresolvedCompanions(["not-a-skill"]).length === 1);
	t("skillDir throws naming every candidate it tried for a skill that cannot exist", (() => {
		try {
			skillDir("not-a-real-skill-xyz", "workflow", "NOT_A_REAL_ENV_VAR");
			return false;
		} catch (e) {
			return /cannot find the not-a-real-skill-xyz skill/.test(e.message) && /NOT_A_REAL_ENV_VAR/.test(e.message);
		}
	})());
	return done();
}

function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(selfTest());
	if (a.check) {
		const names = a._.length ? a._ : Object.keys(COMPANION_SKILLS);
		const missing = new Set(unresolvedCompanions(names).map((m) => m.name));
		let ok = true;
		for (const name of names) {
			if (missing.has(name)) {
				ok = false;
				const err = unresolvedCompanions([name])[0]?.error ?? "";
				console.log(`MISSING ${name} — ${err}`);
			} else console.log(`RESOLVED ${name}`);
		}
		process.exit(ok ? 0 : 2);
	}
	const name = a._[0];
	if (!name) {
		console.error("paths: pass a skill name (one of " + Object.keys(COMPANION_SKILLS).join(", ") + "), or --check");
		process.exit(2);
	}
	const entry = COMPANION_SKILLS[name];
	if (!entry) {
		console.error(`paths: ${name} is not a companion skill this wrapper knows (want one of ${Object.keys(COMPANION_SKILLS).join(", ")})`);
		process.exit(2);
	}
	const [category, dirName, envVar] = entry;
	try {
		console.log(skillDir(dirName, category, envVar));
	} catch (e) {
		console.error(`paths: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
