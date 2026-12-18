// lib.mjs — shared helpers for the atelier scripts: argv parsing, sibling-skill resolution, CLI guard.

import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function fingerprint(edge, detail) {
	const norm = String(detail ?? "")
		.toLowerCase()
		.replace(/\b\d{4}-\d\d-\d\dt\d\d:\d\d:\d\d(?:\.\d+)?(?:z|[+-]\d\d:\d\d)/g, "<time>")
		.replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
		.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|min|minutes?|seconds?)\b/g, "<t>")
		.replace(/https?:\/\/\S+/g, "<url>")
		.replace(/\s+/g, " ")
		.trim();
	return `${edge}:${createHash("sha256").update(norm).digest("hex").slice(0, 12)}`;
}

export function parseArgs(argv) {
	const out = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) {
			out._.push(a);
			continue;
		}
		const key = a.slice(2);
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) out[key] = true;
		else {
			out[key] = next;
			i++;
		}
	}
	return out;
}

// A sibling skill's directory: an explicit env override, then the same checkout
// (skills/<category>/<name>, found relative to this script's own real path — the same checkout
// whether that is a Claude Code `~/.claude/skills/atelier` symlink into the repo, or an Amp plugin
// cache checkout (`~/.cache/amp/plugin-cache/<plugin>/checkouts/<sha>/...`), since both mirror the
// whole repo tree, not atelier alone), then the two installed-copy conventions (`~/.claude/skills`,
// `~/.agents/skills`). The script's own path is realpath-resolved first, so a symlinked install
// still finds the repo sibling. **Why:** cause 6 in the adherence fix plan — a hard-coded
// `~/.claude/skills/<name>` fallback is the one convention Amp never has, so a sibling skill's
// scripts went MODULE_NOT_FOUND there until this also tried the checkout-relative and
// `~/.agents/skills` paths every other hard-coded fallback in this codebase already uses.
export function skillDir(name, category, envVar) {
	const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
	const candidates = [
		process.env[envVar],
		join(here, "..", "..", "..", category, name),
		join(homedir(), ".claude", "skills", name),
		join(homedir(), ".agents", "skills", name),
	].filter(Boolean);
	const hit = candidates.find((d) => existsSync(join(d, "SKILL.md")));
	if (!hit) throw new Error(`cannot find the ${name} skill (set ${envVar}, tried ${candidates.join(", ")})`);
	return hit;
}

// The companion skills every atelier run can delegate to, with the category/env-var pair
// `skillDir` needs for each — one table, so `paths.mjs` (the bash-callable resolver) and
// `preflight.mjs`'s loud up-front check (rules/step0.md § Script paths) never drift apart on
// what "a companion atelier needs" means.
export const COMPANION_SKILLS = {
	aw: ["workflow", "aw", "AW_DIR"],
	ticket: ["delivery", "ticket", "TICKET_DIR"],
	"create-pr": ["delivery", "create-pr", "CREATE_PR_DIR"],
	prepare: ["delivery", "prepare", "PREPARE_DIR"],
	"review-loop": ["quality", "review-loop", "REVIEW_LOOP_DIR"],
	"aw-verify": ["testing", "aw-verify", "AW_VERIFY_DIR"],
	"ui-verify": ["testing", "ui-verify", "UI_VERIFY_DIR"],
	"deployment-verify": ["testing", "deployment-verify", "DEPLOYMENT_VERIFY_DIR"],
	intent: ["workflow", "intent", "INTENT_DIR"],
};

// Resolves every companion in `names` (default: every key of COMPANION_SKILLS) and returns the
// ones `skillDir` could not find, each with the error it raised — never throws itself, so a
// caller (preflight.mjs) can report every missing companion at once instead of stopping at the first.
export function unresolvedCompanions(names = Object.keys(COMPANION_SKILLS)) {
	const missing = [];
	for (const name of names) {
		const [cat, dirName, envVar] = COMPANION_SKILLS[name] ?? [];
		if (!cat) {
			missing.push({ name, error: `${name} is not a companion skill this wrapper knows (want one of ${Object.keys(COMPANION_SKILLS).join(", ")})` });
			continue;
		}
		try {
			skillDir(dirName, cat, envVar);
		} catch (e) {
			missing.push({ name, error: e.message });
		}
	}
	return missing;
}

// A repo-relative file glob: `**` crosses folders, `*` and `?` stay inside one; a pattern with no `/` matches at
// any depth, like .gitignore, and a trailing `/` matches the whole folder.
export function globToRegExp(glob) {
	const g = String(glob).replace(/^\.?\//, "");
	let re = "";
	for (let i = 0; i < g.length; i++) {
		const c = g[i];
		if (c === "*" && g[i + 1] === "*") {
			re += g[i + 2] === "/" ? "(?:.*/)?" : ".*";
			i += g[i + 2] === "/" ? 2 : 1;
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	const trailing = g.endsWith("/") ? ".*" : "(?:/.*)?";
	return new RegExp(`^${g.includes("/") ? "" : "(?:.*/)?"}${re}${trailing}$`);
}

// True when `metaUrl` is the module node was asked to run, through any symlink chain.
export function isMain(metaUrl) {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
	} catch {
		return false;
	}
}

export function makeTester(label) {
	let pass = 0;
	let fail = 0;
	return {
		t(name, ok, detail = "") {
			if (ok) pass++;
			else {
				fail++;
				console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
			}
		},
		done() {
			console.log(`${label} self-test: ${pass} passed, ${fail} failed`);
			return fail === 0 ? 0 : 1;
		},
	};
}

// ─────────────── Build hand-back: companions that did not run ───────────────

// Each companion atelier requires of a Build, and the words aw's `Degraded:` line uses for it.
const COMPANION_ALIASES = {
	"review-loop": /\b(review-loop|branch-reviewer|pr-reviewer|local review)\b/i,
	"create-pr": /\bcreate-pr\b/i,
	"aw-verify": /\b(aw-verify|ui-verify|aw-tester)\b/i,
};

// The companions a Build must have run: a PR opened by create-pr and proof of every intent criterion (a sealed test
// command proves itself; aw-verify proves the runtime ones). Review is not one: Ready always runs review-loop.
export function requiredCompanions() {
	return ["create-pr", "aw-verify"];
}

// Settle the companions a Build is missing. A missing create-pr on a known PR is repaired, never held:
// `create-pr --existing <pr>` rewrites that PR's body to the contract. Any other missing companion holds
// unless the user accepted it (`--accept-skip`); a hold wins over a repair.
export function settleCompanions(missing, { accept = [], pr = null } = {}) {
	const accepted = missing.filter((n) => accept.includes(n));
	const repair = pr && missing.includes("create-pr") && !accepted.includes("create-pr") ? ["create-pr"] : [];
	const open = missing.filter((n) => !accept.includes(n) && !repair.includes(n));
	if (open.length) return { decision: "hold", reason: `skipped: ${open.join(", ")}`, missing: open, accepted, repair: [] };
	if (repair.length) return { decision: "repair", reason: `repair: create-pr --existing ${pr}`, missing: [], accepted, repair };
	return { decision: "proceed", reason: accepted.length ? `accepted skip: ${accepted.join(", ")} (user)` : "", missing: [], accepted, repair: [] };
}

// aw's hand-back: the tier and the `Degraded:` items, from the block or the one-line Micro/Lite form.
// `skipped` names each required-able companion an item mentions; other items (lorekit, docs) are kept in `items`.
export function parseDegraded(text) {
	const s = String(text ?? "");
	const at = s.lastIndexOf("AW RUN COMPLETE");
	const tail = at >= 0 ? s.slice(at) : s;
	const tier = tail.match(/\b(Micro|Lite|Full)\b/)?.[1] ?? null;
	const m = tail.match(/Degraded:[ \t]*(.*?)(?:,[ \t]*Needs you:|\n|$)/);
	if (!m) return { found: false, tier, none: false, items: [], skipped: [] };
	// A list form: `- Degraded:` followed by indented bullets, up to the next `- <Field>:` line.
	const bullets = [];
	for (const line of tail.slice(m.index + m[0].length).split("\n")) {
		if (!/^[ \t]+[-*][ \t]+\S/.test(line) || /^[ \t]*-[ \t]+[A-Z][\w ]*:/.test(line)) break;
		bullets.push(line.replace(/^[ \t]+[-*][ \t]+/, "").trim());
	}
	const value = [m[1].trim().replace(/^\[|\]$/g, ""), ...bullets].filter(Boolean).join("; ");
	if (/^"?none"?\.?$/i.test(value) || value === "") return { found: true, tier, none: true, items: [], skipped: [] };
	// Split on `;` and on commas outside parentheses: `review-loop skipped (budget, time), create-pr skipped`.
	const items = [];
	let depth = 0;
	let cur = "";
	for (const c of value) {
		if (c === "(") depth++;
		if (c === ")") depth = Math.max(0, depth - 1);
		if ((c === ";" || c === ",") && depth === 0) {
			if (cur.trim()) items.push(cur.trim());
			cur = "";
		} else cur += c;
	}
	if (cur.trim()) items.push(cur.trim());
	const skipped = Object.keys(COMPANION_ALIASES).filter((name) => items.some((i) => COMPANION_ALIASES[name].test(i.replace(/\(.*?\)/g, ""))));
	return { found: true, tier, none: false, items, skipped };
}

// The Build decision for companions: `hold` with `skipped: <names>` when a required one did not run and the user
// did not accept that skip; `repair` when only create-pr did not run and a PR exists (`--pr`, else `Delivered:`);
// `proceed` otherwise. No `Degraded:` line at all is a hold too: a hand-back that hides what ran proves nothing ran.
export function companionDecision(text, { accept = [], pr = null } = {}) {
	const d = parseDegraded(text);
	const required = requiredCompanions();
	if (!d.found) return { decision: "hold", reason: "skipped: unknown — no Degraded: line in aw's hand-back", missing: required, accepted: [], repair: [] };
	const url = pr ?? String(text ?? "").match(/Delivered:[ \t]*\[?(https:\/\/github\.com\/[^\s\]]+\/pull\/\d+)/)?.[1] ?? null;
	const s = settleCompanions(d.skipped.filter((n) => required.includes(n)), { accept, pr: url });
	if (s.decision === "hold") {
		// A companion the environment stopped (sign-in, a missing browser or config) is a blocked-env hold, not a decision.
		const ENV = /\b(?:sign-in|sign in|log ?in|LOGIN:|auth|credential|browser|Chromium|environments\.yml|no local port|fix-env)\b/i;
		const why = d.items.find((i) => s.missing.some((n) => i.includes(n)) && ENV.test(i))
			?? (/Needs you:[^\n]*\bfix-env\b/.test(String(text)) ? "aw asked to fix the environment" : null);
		if (why) s.reason += ` (blocked-env: ${why.slice(0, 120)})`;
	}
	return s;
}

// A script shipped with an agent (agents/<name>/scripts/<file>): an explicit env override, then this
// checkout, then the installed agent's real path (~/.claude/agents/<name>.md is a symlink into a
// checkout), then the Agent0 install. Used to share pr-reviewer's otlp.mjs instead of copying it.
export function agentScript(name, file, envVar, env = process.env) {
	const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
	const installed = (() => {
		try {
			return join(dirname(realpathSync(join(homedir(), ".claude", "agents", `${name}.md`))), name, "scripts", file);
		} catch {
			return null;
		}
	})();
	const candidates = [
		env[envVar],
		join(here, "..", "..", "..", "..", "agents", name, "scripts", file),
		installed,
		join("/tmp/workspace/agent-skills/agents", name, "scripts", file),
	].filter(Boolean);
	const hit = candidates.find((p) => existsSync(p));
	if (!hit) throw new Error(`cannot find ${name}/scripts/${file} (set ${envVar}, tried ${candidates.join(", ")})`);
	return hit;
}

// What a person must do for a hold, as one typed request (rules/terminal-contract.md § Needs you); a waiting-* or ci-red hold needs nobody: the thread resumes on CI.
export const NEEDS_YOU_TYPES = ["decide", "approve", "fix-env", "review"];
export function needsYou(kind) {
	return { "needs-decision": "decide", policy: "approve", "user-requested": "approve", "needs-review": "review", "blocked-env": "fix-env", abandoned: "decide" }[kind] ?? null;
}
