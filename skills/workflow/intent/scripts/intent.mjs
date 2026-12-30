#!/usr/bin/env node
// intent.mjs — reads the shared intent contract (rules/region-format.md) and decides every question about it:
//   --check [--since <sha>]      is the region well formed, still as sealed, and does it cover every task profile that applies?
//   --seal                       seal the criteria in --body-file, so a later edit fails --check
//   --publish --pr <url>         put --body-file's region into the PR description, refusing to change sealed criteria
//   --run --head <sha> [--write] [--results-out <f> [--built-with atelier]] run every sealed test command; --write records the rows in <!-- intent-report:v1 -->;
//                                 --results-out writes the results.json verify-comment.mjs --results renders
//   --affected --since <sha>     which criteria must a loop prove again (rules/re-proof.md)?
// Whether a criterion is proven is the configured verifier's job (atelier's prove.mjs judges it), never this script's.
// Input: --body-file <path> (a PR body or .agent/<branch>/intent.md) or --pr <url> (read with gh).
//   `proof: custom <name>` needs .agents/aw/verify/<name>/verify.yml (or verify/<name>.yml) in the repo (--repo-dir <path>, default the git root).
// Exit: 0 yes, 1 no, 2 usage or IO error. Stdlib only.

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROOF_METHODS = ["test", "ui", "api", "telemetry", "human", "custom"];
// `proof: custom <name>`: a witness the repo defines in .agents/aw/verify/<name>/verify.yml (aw-verify's rules/custom-verify.md).
// A name a built-in method already owns is refused, so `custom ui` can never mean the browser worker.
export const WITNESS_NAME = /^[a-z0-9][a-z0-9-]*$/;
export const RESERVED_WITNESS_NAMES = ["test", "ui", "api", "telemetry", "human", "custom"];
export const SURFACE_KINDS = ["ui", "api", "worker", "cli", "lib", "data", "telemetry", "docs", "human"];
// Files every criterion can depend on without naming them: a change here re-proves everything.
export const DEFAULT_SHARED = [
	"**/package.json",
	"**/pnpm-lock.yaml",
	"**/package-lock.json",
	"**/yarn.lock",
	"**/bun.lockb",
	"**/bun.lock",
	"**/go.sum",
	"**/Cargo.lock",
	"**/poetry.lock",
	"**/uv.lock",
	"tsconfig.json",
	"tsconfig.base.json",
	".npmrc",
	".nvmrc",
	".node-version",
	".tool-versions",
];

// A path only this machine can open. The same rule as aw-verify's verify-comment.mjs, which refuses to publish a report
// that holds one: a command caught here is fixed while it is still cheap, not after it is sealed and proven.
const B = "(?:^|[\\s(`'\"=\\[])";
const ROUTE = "(?<!\\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\\s+)";
export const LOCAL_PATH = new RegExp([
	"file:\\/\\/",
	`${B}(?:\\.{1,2}\\/)?\\.(?:agent|aw-tester|ui-verify)\\/`,
	`${B}${ROUTE}\\/(?:Users|home)\\/[^\\s)\`'"]+\\.[A-Za-z0-9]{1,5}(?=$|[\\s)\`'",.:;])`,
	`${B}${ROUTE}\\/(?:tmp|private\\/(?:tmp|var)|var\\/folders|root)\\/`,
	`${B}~\\/`,
	"(?<![A-Za-z0-9_])[A-Z]:\\\\",
].join("|"), "m");
const PORTABLE = 'call a repo file, a command on PATH, or a sibling skill through "$ATELIER_DIR" or "$DOCS_DIR"';
const holdsLocalPath = (command) => !!command && LOCAL_PATH.test(command);
// The amendments that took a judgement. Replacing a command that could never be published takes none, so it spends no budget.
// Read from the marker Bound: hashes, never from `was:`, which it does not.
const judged = (amended) => amended.filter((m) => !m.repair);

// The sibling skills a sealed command may call, so it never names where this machine installed them.
export function skillEnv(env = process.env) {
	const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
	const out = {};
	for (const [key, name, category] of [["ATELIER_DIR", "atelier", "workflow"], ["DOCS_DIR", "docs", "authoring"]]) {
		const hit = [join(here, "..", "..", "..", category, name), join(here, "..", "..", name), join(homedir(), ".claude", "skills", name), join(homedir(), ".agents", "skills", name)].find((d) => existsSync(join(d, "SKILL.md")));
		if (!env[key] && hit) out[key] = hit;
	}
	return out;
}
const shellExec = (cwd) => (command, env) => spawnSync(command, { cwd, shell: true, stdio: "ignore", env: { ...process.env, ...skillEnv(), ...env } }).status;

// Methods a running app decides: the verifier needs a stack, a browser, or telemetry for them.
export const RUNTIME_METHODS = ["ui", "api", "telemetry", "custom"];

const ROW = /^- (?:\[[ xX]\] )?(AC-\d+)\s+\[([a-z]+):([^\]]*)\](?:\{([^}]*)\})?\s+(.*?)\s+—\s+proof:\s*(\S+)(?:\s+([^`\s]+))?(?:\s+`([^`]+)`)?\s*$/;
const CRITERION_LIKE = /^(?:[*+]|\d+[.)])?\s*(?:\[[ xX]\]\s*)?AC-\d+\b/;
const SEAL = /^Sealed:\s*(\S*)$/i;
// Ties what the seal leaves out (the Door tier and the Amended log) to the seal, so editing the Door or deleting a log line fails --check.
const BOUND = /^Bound:\s*(\S*)$/i;
// Build's own logged correction of a sealed test row: `Amended: AC-6 <old seal>→<new seal> — <reason> | was: <old row>`,
// with ` (repair)` after the new seal when only a machine-path command was replaced.
const AMENDED = /^Amended:\s+(AC-\d+)\s+([0-9a-f]{12})→([0-9a-f]{12})(\s+\(repair\))?\s+—\s+(.+?)\s+\|\s+was:\s+(.+)$/;
const AMENDED_LINE = /^\s*Amended:/i;
// One amendment per row and two per region: a third means the criteria were wrong, not the instrument.
export const MAX_AMENDMENTS = 2;
// The door decision, made from the request before Build: it decides flag, contract, or a person's approval.
const DOOR = /^Door:\s*(two-way|one-way:(?:flag-contained|outward|irreversible))\s+—\s+\S/;
const COVERS = /^Covers ([a-z0-9-]+):\s*(.*)$/;
const OPEN = "<!-- intent:v1 -->";
const CLOSE = "<!-- /intent -->";

// A marker counts only on a line of its own, so one quoted in prose or backticks never opens a region.
const region = (body) => {
	const lines = body.split("\n").map((l) => l.trim());
	const opens = lines.flatMap((l, i) => (l === OPEN ? [i] : []));
	if (!opens.length) return { found: false };
	if (opens.length > 1) return { found: true, error: "more than one intent region" };
	const end = lines.findIndex((l, i) => i > opens[0] && l === CLOSE);
	if (end === -1) return { found: true, error: "the intent region has no closing <!-- /intent --> marker" };
	return { found: true, start: opens[0], end, lines: lines.slice(opens[0] + 1, end).filter(Boolean) };
};

// The seal covers what a criterion means: the Done line and each row without its checkbox. Prose does not count.
export function sealOf({ done, criteria }) {
	const text = [done, ...criteria.map((c) => `${c.id} [${c.kind}:${c.target}]{${c.owned.join(",")}} ${c.statement} — ${c.proof}${c.witness ? ` ${c.witness}` : ""}${c.command ? ` ${c.command}` : ""}`)].join("\n");
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function boundOf({ sealed, door, amended }) {
	return createHash("sha256").update([sealed, door ?? "", ...amended.map((m) => `${m.id} ${m.from}→${m.to}${m.repair ? " repair" : ""}`)].join("\n")).digest("hex").slice(0, 12);
}

// `states=AC-3; motion=n/a — no animation` → { states: "AC-3", motion: "n/a — no animation" }.
// A `;` splits items only before `<item>=`, so a reason may contain one.
function parseCovers(s) {
	// `Covers ui-component: n/a — copy-only label fix` waives the whole profile.
	if (/^n\/a\b/i.test(s.trim())) return { "*": s.trim() };
	const out = {};
	// `a11y,tokens,motion=n/a — <why>` names several items that share one value.
	for (const part of s.split(/;(?=\s*[a-z][a-z0-9-]*(?:\s*,\s*[a-z][a-z0-9-]*)*\s*=)/i).map((x) => x.trim()).filter(Boolean)) {
		const i = part.indexOf("=");
		const value = i > 0 ? part.slice(i + 1).trim() : "";
		for (const key of (i > 0 ? part.slice(0, i) : part).split(",").map((k) => k.trim()).filter(Boolean)) out[key] = value;
	}
	return out;
}

const list = (s) => (s ?? "").split(",").map((x) => x.trim()).filter((x) => x && x !== "none");

// Owned globs sit in braces, not parentheses: [kind:target](x) would render as a broken link on GitHub.
// Parses the intent region. Returns { done, criteria, problems }; problems are in reading order.
export function parseIntent(body) {
	const r = region(body);
	if (!r.found) return { problems: ["no intent region (<!-- intent:v1 -->)"], criteria: [] };
	if (r.error) return { problems: [r.error], criteria: [] };
	const problems = [];
	const criteria = [];
	let done = null;
	let sealed = null;
	let bound = null;
	const covers = {};
	let door = null;
	const amended = [];
	for (const line of r.lines) {
		if (/^Amended:/i.test(line)) {
			const am = line.match(AMENDED);
			if (am) amended.push({ id: am[1], from: am[2], to: am[3], repair: !!am[4], reason: am[5], was: am[6] });
			else problems.push(`unparsable Amended: line: ${line.slice(0, 80)}`);
			continue;
		}
		if (/^Door:/i.test(line)) {
			const d = line.match(DOOR);
			if (door !== null) problems.push("more than one Door: line");
			else if (!d) problems.push("Door: must be two-way or one-way:<flag-contained|outward|irreversible>, then — <why>");
			door = d?.[1] ?? "";
			continue;
		}
		const cv = line.match(COVERS);
		if (cv) {
			if (covers[cv[1]]) problems.push(`more than one Covers ${cv[1]}: line`);
			covers[cv[1]] = parseCovers(cv[2]);
			continue;
		}
		const b = line.match(BOUND);
		if (b) {
			if (bound !== null) problems.push("more than one Bound: line");
			bound = b[1];
			continue;
		}
		const s = line.match(SEAL);
		if (s) {
			if (sealed !== null) problems.push("more than one Sealed: line");
			sealed = s[1];
			continue;
		}
		if (/^Done when:/i.test(line)) {
			if (done !== null) problems.push("more than one Done when: line");
			done = line.replace(/^Done when:/i, "").trim();
			continue;
		}
		// A line that names a criterion but is not a "- " row would vanish silently; refuse it.
		if (!line.startsWith("- ")) {
			if (CRITERION_LIKE.test(line)) problems.push(`unparsable row: ${line.slice(0, 80)}`);
			continue;
		}
		const m = line.match(ROW);
		if (!m) {
			problems.push(`unparsable row: ${line.slice(0, 80)}`);
			continue;
		}
		const [, id, kind, target, owned, statement, proof, witness, command] = m;
		if (criteria.some((c) => c.id === id)) problems.push(`duplicate id ${id}`);
		if (!SURFACE_KINDS.includes(kind)) problems.push(`${id}: unknown surface kind "${kind}" (${SURFACE_KINDS.join("|")})`);
		if (!target.trim()) problems.push(`${id}: empty surface target`);
		if (!PROOF_METHODS.includes(proof)) problems.push(`${id}: unknown proof method "${proof}" (${PROOF_METHODS.join("|")})`);
		if (!statement.trim()) problems.push(`${id}: empty statement`);
		if (witness && proof !== "custom") problems.push(`${id}: only a custom proof takes a witness name`);
		if (proof === "custom") {
			if (!witness) problems.push(`${id}: a custom proof names its witness (proof: custom <name>)`);
			else if (!WITNESS_NAME.test(witness)) problems.push(`${id}: witness name "${witness}" must be lower-case letters, digits, and hyphens`);
			else if (RESERVED_WITNESS_NAMES.includes(witness)) problems.push(`${id}: "${witness}" is a built-in method, not a custom witness; write proof: ${witness}`);
		}
		if (command && proof !== "test") problems.push(`${id}: only a test proof takes a command`);
		criteria.push({ id, kind, target: target.trim(), owned: list(owned), statement, proof, ...(proof === "custom" && witness ? { witness } : {}), ...(command ? { command: command.trim() } : {}) });
	}
	if (done === null) problems.unshift("missing Done when: line");
	else if (!done) problems.unshift("empty Done when: line");
	if (!criteria.length && !problems.length) problems.push("no criteria");
	// Replacing sealed criteria requires a person's approval; the guard owns the confirmation.
	if (sealed !== null && !problems.length) {
		const now = sealOf({ done, criteria });
		if (sealed !== now) {
			// Rows appended after the seal, with every sealed row intact, only add proof: --seal may extend it.
			const k = criteria.findIndex((_, i) => i > 0 && sealOf({ done, criteria: criteria.slice(0, i) }) === sealed);
			if (k > 0) problems.push(`${criteria.slice(k).map((c) => c.id).join(",")} added after sealing; the sealed rows are intact, so --seal extends the seal`);
			else problems.push(`criteria changed after sealing (Sealed: ${sealed || "empty"}, now ${now}); a person must review and approve --seal --reseal`);
		}
	}
	// A region sealed before Bound: existed has no such line and stays valid until it logs an amendment.
	if (sealed !== null && !problems.length) {
		if (bound !== null && bound !== boundOf({ sealed, door, amended })) problems.push("the Door or the Amended log changed after sealing; a person reviews the change and reseals");
		else if (bound === null && amended.length) problems.push("the Amended log has no Bound: line; a person reviews the change and reseals");
	}
	return { done, criteria, problems, sealed, bound, covers, door, amended };
}

// The closed fold a new region sits in: a reviewer reads the criteria in the verify report, the gates read these lines.
export const FOLD_OPEN = "<details><summary>Sealed criteria (read by the merge gate)</summary>";

// Puts `region` (the full <!-- intent:v1 --> … <!-- /intent --> block) into `body`: replaces the one there, else
// appends it inside a closed FOLD_OPEN … </details> block.
export function upsertRegion(body, block) {
	const lines = String(body ?? "").split("\n");
	const trimmed = lines.map((l) => l.trim());
	const start = trimmed.indexOf(OPEN);
	const end = start === -1 ? -1 : trimmed.indexOf(CLOSE, start);
	if (start === -1 || end === -1) return `${String(body ?? "").replace(/\s*$/, "")}${body ? "\n\n" : ""}${FOLD_OPEN}\n\n${block}\n\n</details>\n`;
	return [...lines.slice(0, start), block, ...lines.slice(end + 1)].join("\n");
}

// The region exactly as written in `body`, markers included.
function regionText(body) {
	const r = region(body);
	if (!r.found || r.error) return null;
	return body.split("\n").slice(r.start, r.end + 1).join("\n").trim();
}

// An existing seal may only be extended: every sealed row intact, new rows after them. Anything else is a person's --reseal.
function seal(body, { reseal = false, root = null } = {}) {
	const intent = parseIntent(body.replace(/^\s*(?:Sealed|Bound):.*$/gim, ""));
	if (intent.problems.length) return { problem: intent.problems[0] };
	const noWitness = root ? witnessProblems(intent.criteria, root) : [];
	if (noWitness.length) return { problem: noWitness[0] };
	const old = body.split("\n").map((l) => l.trim().match(SEAL)).find(Boolean)?.[1];
	let sealedRows = 0;
	if (old && !reseal) {
		const n = intent.criteria.length;
		sealedRows = Array.from({ length: n }, (_, i) => i + 1).find((k) => sealOf({ done: intent.done, criteria: intent.criteria.slice(0, k) }) === old) ?? 0;
		if (!sealedRows) return { problem: `sealed criteria changed (Sealed: ${old}); only new rows may be added — a person must review and approve --seal --reseal` };
		// A plain --seal must not re-stamp Bound: over an edited Door or a trimmed Amended log: that resets the cap and the door limit.
		const oldBound = body.split("\n").map((l) => l.trim().match(BOUND)).find(Boolean)?.[1];
		// A sealed region with no Bound: line is a deleted one or one sealed before Bound: existed; only a person's reseal stamps it.
		if (oldBound === undefined) return { problem: "the sealed region has no Bound: line, so the Door and the Amended log are not tied to the seal; a person must review and approve --seal --reseal" };
		if (oldBound !== boundOf({ sealed: old, door: intent.door, amended: intent.amended })) return { problem: "the Door or the Amended log changed after sealing; a person must review and approve --seal --reseal" };
	}
	if (!intent.door) return { problem: "missing Door: line (two-way — <why>, or one-way:<tier> — <why>); decide it from the request before sealing" };
	const bare = intent.criteria.find((c) => c.proof === "test" && !c.command);
	if (bare) return { problem: `${bare.id}: a test proof needs its command in backticks before sealing` };
	// Rows sealed earlier are left alone, so an old region can still grow; --amend repairs them.
	const local = intent.criteria.slice(sealedRows).find((c) => holdsLocalPath(c.command));
	if (local) return { problem: `${local.id}: its command holds a path from this machine, which the report refuses to publish; ${PORTABLE}` };
	const hash = sealOf(intent);
	const lines = body.split("\n").filter((l) => !SEAL.test(l.trim()) && !BOUND.test(l.trim()));
	const at = lines.findIndex((l) => /^\s*Done when:/i.test(l));
	lines.splice(at + 1, 0, `Sealed: ${hash}`, `Bound: ${boundOf({ sealed: hash, door: intent.door, amended: intent.amended })}`);
	return { hash, body: lines.join("\n") };
}

// Build's correction of a sealed test row, after it learned something the first read of the request missed (a false
// positive in the checker, a path the repo already owns). It changes one row's command or wording, never the Done line,
// the proof method, or the row set, and logs why in the region; --check, the gate, and the reviewer read the log.
// --max-door is the riskiest door a run may amend behind (atelier's stages.build.amend): two-way by default,
// flag-contained to include a one-way door a flag contains, off for none. Outward and irreversible doors stay a person's.
// The exception is a command that holds a path from this machine: it can never be published, what it checks is unchanged,
// and the old one stays on the PR, so replacing it alone is allowed at any door and spends no amendment (off still refuses).
export const AMEND_DOORS = { off: [], "two-way": ["two-way"], "flag-contained": ["two-way", "one-way:flag-contained"] };
function amend(body, { id, command, statement, reason, maxDoor = "two-way" }) {
	const intent = parseIntent(body);
	if (intent.problems.length) return { problem: intent.problems[0] };
	if (intent.sealed === null) return { problem: "not sealed; edit the unsealed row and run --seal instead" };
	if (intent.bound === null) return { problem: "no Bound: line, so the Door and the Amended log are not tied to the seal; Needs you: decide — a person reseals this region" };
	if (!AMEND_DOORS[maxDoor]) return { problem: `--max-door ${maxDoor} is not ${Object.keys(AMEND_DOORS).join("|")}` };
	const c = intent.criteria.find((x) => x.id === id);
	const local = holdsLocalPath(c?.command);
	const reworded = typeof statement === "string" && statement.trim() !== c?.statement;
	const repair = local && !reworded;
	if (repair ? maxDoor === "off" : !AMEND_DOORS[maxDoor].includes(intent.door)) return { problem: `Door is ${intent.door}, past what this run may amend (${maxDoor}); stop with Needs you: decide — ${id} is wrong because <reason>` };
	if (!c) return { problem: `${id} is not in the region` };
	if (c.proof !== "test") return { problem: `${id} is proof: ${c.proof}; only a test row's command or wording is amended (the proof method never changes)` };
	if (typeof command !== "string" && typeof statement !== "string") return { problem: "--amend needs --command <new command> and/or --statement <new wording>" };
	// Reworded while its old command names a machine path, the change would log as a repair and escape the limits.
	if (local && reworded) return { problem: `${id} holds a path from this machine: replace its command alone first, then reword it as a second amendment` };
	if (typeof reason !== "string" || reason.trim().length < 20) return { problem: "--amend needs --reason <what the build learned, citing the file or output that shows it> (at least 20 characters)" };
	if (!repair && judged(intent.amended).some((a) => a.id === id)) return { problem: `${id} was already amended once; a second change means the criterion is wrong: Needs you: decide — ${id} is wrong because <reason>` };
	if (!repair && judged(intent.amended).length >= MAX_AMENDMENTS) return { problem: `${MAX_AMENDMENTS} amendments already logged this run; more means the criteria are wrong: Needs you: decide — <ids> are wrong because <reason>` };
	const next = { ...c, ...(typeof command === "string" ? { command: command.trim() } : {}), ...(typeof statement === "string" ? { statement: statement.trim() } : {}) };
	if (next.command === c.command && next.statement === c.statement) return { problem: `${id} is unchanged` };
	if (!next.command || /`/.test(next.command)) return { problem: "the new command must be non-empty and contain no backtick" };
	if (holdsLocalPath(next.command)) return { problem: `the new command still holds a path from this machine; ${PORTABLE}` };
	const lines = body.split("\n");
	const at = lines.findIndex((l) => ROW.test(l.trim()) && l.trim().match(ROW)[1] === id);
	const was = lines[at].trim().replace(/^- (?:\[[ xX]\] )?AC-\d+\s+/, "");
	const box = lines[at].trim().match(/^- (\[[ xX]\] )?/)[1] ?? "";
	const kt = `[${c.kind}:${c.target}]${c.owned.length ? `{${c.owned.join(",")}}` : ""}`;
	lines[at] = `- ${box}${id} ${kt} ${next.statement} — proof: test \`${next.command}\``;
	const rebuilt = lines.filter((l) => !SEAL.test(l.trim()) && !BOUND.test(l.trim())).join("\n");
	const re = parseIntent(rebuilt.replace(/^\s*Amended:.*$/gim, ""));
	if (re.problems.length) return { problem: re.problems[0] };
	const hash = sealOf(re);
	// The log keeps chronological order: earlier lines stay, the new one goes last, so --publish can unwind it newest first.
	const log = [...rebuilt.split("\n").filter((l) => AMENDED_LINE.test(l)), `Amended: ${id} ${intent.sealed}→${hash}${repair ? " (repair)" : ""} — ${reason.trim().replace(/\s+/g, " ")} | was: ${was}`];
	const out = rebuilt.split("\n").filter((l) => !AMENDED_LINE.test(l));
	const done = out.findIndex((l) => /^\s*Done when:/i.test(l));
	const bound = boundOf({ sealed: hash, door: intent.door, amended: [...intent.amended, { id, from: intent.sealed, to: hash, repair }] });
	out.splice(done + 1, 0, `Sealed: ${hash}`, `Bound: ${bound}`, ...log);
	return { hash, body: out.join("\n"), from: intent.sealed };
}

// The seals a region held before its logged amendments, newest first: each amended row goes back to its `was:` text and the
// rows are re-hashed. null when a `was:` row does not parse or a rebuilt hash is not the one the log names, so a log line
// the agent wrote by hand, with no real row behind it, proves nothing.
export function priorSeals({ done, criteria, amended }) {
	let rows = criteria;
	const seals = [];
	for (const m of [...amended].reverse()) {
		const old = parseIntent(`${OPEN}\nDone when: x\n- ${m.id} ${m.was}\n${CLOSE}`).criteria[0];
		if (!old || !rows.some((c) => c.id === m.id)) return null;
		rows = rows.map((c) => (c.id === m.id ? old : c));
		const hash = sealOf({ done, criteria: rows });
		if (hash !== m.from) return null;
		seals.push(hash);
	}
	return seals;
}

// ─────────────── The proof rows: <!-- intent-report:v1 -->, written only from a run, a person's word, or git ───────────────

export const REPORT_OPEN = "<!-- intent-report:v1 -->";
export const REPORT_CLOSE = "<!-- /intent-report -->";
const REPORT_ROW = /^- (AC-\d+) (pass|fail) @([0-9a-f]{7,40}) — (.+)$/;

// The report region's rows by id. A marker counts only on a line of its own.
export function parseReport(body) {
	const lines = String(body ?? "").split("\n").map((l) => l.trim());
	const start = lines.indexOf(REPORT_OPEN);
	if (start === -1) return { rows: new Map(), problems: [] };
	const end = lines.indexOf(REPORT_CLOSE, start);
	if (end === -1) return { rows: new Map(), problems: ["the intent-report region has no closing marker"] };
	const rows = new Map();
	const problems = [];
	for (const line of lines.slice(start + 1, end).filter(Boolean)) {
		const m = line.match(REPORT_ROW);
		if (!m) problems.push(`unparsable report row: ${line.slice(0, 80)}`);
		else if (rows.has(m[1])) problems.push(`two report rows for ${m[1]}`);
		else rows.set(m[1], { verdict: m[2], sha: m[3], evidence: m[4] });
	}
	return { rows, problems };
}

// The body with these rows set (replacing each id's row), in id order; the region opens after the intent region.
export function writeRows(body, set) {
	const { rows, problems } = parseReport(body);
	if (problems.length) throw new Error(problems[0]);
	for (const [id, r] of set) rows.set(id, r);
	const text = [...rows.entries()].sort(([a], [b]) => Number(a.slice(3)) - Number(b.slice(3))).map(([id, r]) => `- ${id} ${r.verdict} @${r.sha} — ${r.evidence}`).join("\n");
	const block = `${REPORT_OPEN}\n${text}\n${REPORT_CLOSE}`;
	const lines = body.split("\n");
	const at = lines.findIndex((l) => l.trim() === REPORT_OPEN);
	if (at !== -1) {
		const end = lines.findIndex((l, i) => i > at && l.trim() === REPORT_CLOSE);
		return [...lines.slice(0, at), block, ...lines.slice(end + 1)].join("\n");
	}
	const close = lines.findIndex((l) => l.trim() === CLOSE);
	if (close === -1) throw new Error("the body has no intent region to report on");
	return [...lines.slice(0, close + 1), "", block, ...lines.slice(close + 1)].join("\n");
}

// Runs every test criterion's own sealed command once at `head`; a non-zero exit is a fail. Returns the rows.
export function runTests({ criteria, head, only = null, exec }) {
	const set = new Map();
	for (const c of criteria) {
		if (!c.command || (only && !only.includes(c.id))) continue;
		const code = exec(c.command, { INTENT_AC: c.id, INTENT_PROOF: c.proof, INTENT_KIND: c.kind, INTENT_TARGET: c.target, INTENT_HEAD: head });
		set.set(c.id, { verdict: code === 0 ? "pass" : "fail", sha: head, evidence: `run: ${c.command} exit ${code === 0 ? 0 : 1}` });
	}
	return set;
}

// Minimal glob: ** spans directories, * and ? stay within one segment.
export function globToRegExp(glob) {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			i++;
			if (glob[i + 1] === "/") {
				i++;
				re += "(?:.*/)?";
			} else re += ".*";
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}
const matches = (file, globs) => globs.some((g) => globToRegExp(g).test(file));

// Decides which criteria to prove again after `changed` files moved, plus every criterion the last verify
// report failed (`failed`). Uncertainty widens to all.
export function affected({ criteria, changed, failed = [], shared = DEFAULT_SHARED }) {
	const all = criteria.map((c) => c.id);
	const sharedHit = changed.find((f) => matches(f, shared));
	if (sharedHit) return { ids: all, all: true, reason: `shared file ${sharedHit} changed` };
	const blind = criteria.find((c) => !c.owned.length);
	if (blind) return { ids: all, all: true, reason: `${blind.id} has no owned files` };
	const orphan = changed.find((f) => !criteria.some((c) => matches(f, c.owned)));
	if (orphan) return { ids: all, all: true, reason: `${orphan} is owned by no criterion` };
	const why = new Map();
	for (const c of criteria) {
		if (failed.includes(c.id)) why.set(c.id, "failed");
		else {
			const hit = changed.find((f) => matches(f, c.owned));
			if (hit) why.set(c.id, `${hit} changed`);
		}
	}
	const ids = all.filter((id) => why.has(id));
	return { ids, all: false, reason: ids.length ? ids.map((id) => `${id} ${why.get(id)}`).join("; ") : "no criterion's files changed" };
}

// ─────────────── Task profiles: the criteria a kind of task always needs (rules/profiles.md) ───────────────

const BUILTIN_PROFILES = join(dirname(fileURLToPath(import.meta.url)), "..", "profiles");
const PROFILE_ITEM = /^- `([a-z0-9-]+)` — (.+?) — proof: ([a-z|]+)\s*$/;

function repoRoot(cwd) {
	try {
		return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return cwd;
	}
}

// A `custom <name>` proof needs the repo's witness config: .agents/aw/verify/<name>/verify.yml, or the single file verify/<name>.yml.
export const witnessConfigPaths = (root, name) => [join(root, ".agents", "aw", "verify", name, "verify.yml"), join(root, ".agents", "aw", "verify", `${name}.yml`)];
export function witnessProblems(criteria, root) {
	return criteria.filter((c) => c.proof === "custom" && c.witness && WITNESS_NAME.test(c.witness) && !RESERVED_WITNESS_NAMES.includes(c.witness) && !witnessConfigPaths(root, c.witness).some(existsSync))
		.map((c) => `${c.id}: no custom witness "${c.witness}"; add .agents/aw/verify/${c.witness}/verify.yml (or verify/${c.witness}.yml) before using proof: custom ${c.witness}`);
}

// One profile file: frontmatter `surfaces:`, `targets:` (regexes over `<kind>:<target>`), and `applies-to:` (comma lists), then `- \`item\` — what — proof: methods` rows.
export function parseProfile(text, name) {
	const fm = text.match(/^---\n([\s\S]*?)\n---/);
	const field = (k) => list(fm?.[1].match(new RegExp(`^${k}:\\s*(.*)$`, "m"))?.[1]);
	const items = text.split("\n").map((l) => l.match(PROFILE_ITEM)).filter(Boolean).map(([, id, what, proof]) => ({ id, what, proof }));
	return { name, surfaces: field("surfaces"), targets: field("targets"), appliesTo: field("applies-to"), items };
}

// Built-in profiles first, then the repo's .agents/intent/profiles/; a repo file of a built-in's name replaces it.
export function loadProfiles(dirs) {
	const byName = new Map();
	for (const [i, dir] of dirs.entries()) {
		if (!existsSync(dir)) continue;
		for (const f of readdirSync(dir).filter((x) => x.endsWith(".md") && x !== "README.md").sort()) {
			const name = f.slice(0, -3);
			byName.set(name, { ...parseProfile(readFileSync(join(dir, f), "utf8"), name), path: join(dir, f), repo: i > 0 });
		}
	}
	return [...byName.values()];
}

// A witness's own checklist, `.agents/aw/verify/<name>/profile.md` (same item format). It applies when a criterion's proof is
// `custom <name>`, is covered as `Covers custom-<name>:`, and replaces every other profile for those criteria: the witness's
// criteria are judged by its checklist, never by the api-endpoint or ui-component profile their surface kind would trigger.
export function witnessProfiles(root, criteria) {
	const out = [];
	for (const name of new Set(criteria.filter((c) => c.proof === "custom" && c.witness).map((c) => c.witness))) {
		const path = join(root, ".agents", "aw", "verify", name, "profile.md");
		if (existsSync(path)) out.push({ ...parseProfile(readFileSync(path, "utf8"), `custom-${name}`), witness: name, path, repo: true });
	}
	return out;
}

// A witness manifest's `applies:` block, read without a YAML parser (this script is stdlib only): `paths` as a flow or block
// list, `required` as a boolean, in the block form or inline (`applies: { paths: [a/**], required: true }`). Quotes and
// brackets are tracked, so a quoted `a,b/**`, `app/[id]/**`, or ` #` inside a path is part of the path, not a delimiter.
// A quote opens only at the start of a token (after whitespace or `[{,:`), so an apostrophe inside a word is plain text.
const opensQuote = (prev) => prev === undefined || /[\s[{,:]/.test(prev);
function stripComment(line) {
	let q = null;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (q) { if (c === q) q = null; }
		else if ((c === "'" || c === '"') && opensQuote(line[i - 1])) q = c;
		else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).replace(/\s+$/, "");
	}
	return line.replace(/\s+$/, "");
}
// The items of the flow list that starts right after `[`: split on commas at bracket depth 0, end at the matching `]`.
function flowItems(text, from) {
	const items = [];
	let q = null, depth = 0, cur = "";
	for (let i = from; i < text.length; i++) {
		const c = text[i];
		if (q) { if (c === q) q = null; cur += c; continue; }
		if ((c === "'" || c === '"') && opensQuote(text[i - 1])) q = c;
		else if (c === "[") depth++;
		else if (c === "]") { if (!depth) return [...items, cur]; depth--; }
		else if (c === "," && !depth) { items.push(cur); cur = ""; continue; }
		cur += c;
	}
	return [...items, cur];
}
export function appliesOf(text) {
	const lines = String(text).replace(/\r/g, "").split("\n").map(stripComment);
	const at = lines.findIndex((l) => /^applies:/.test(l));
	if (at === -1) return { paths: [], required: false };
	const inline = lines[at].replace(/^applies:\s*/, "");
	let body = inline;
	if (!inline) {
		const block = [];
		for (const l of lines.slice(at + 1)) { if (l && !/^\s/.test(l)) break; block.push(l); }
		body = block.join("\n");
	}
	const unq = (x) => x.trim().replace(/^(["'])(.*)\1$/, "$2");
	const flow = body.match(/paths:\s*\[/);
	const paths = flow ? flowItems(body, flow.index + flow[0].length).map(unq).filter(Boolean) : [...body.matchAll(/^\s*-\s+(.+)$/gm)].map((m) => unq(m[1])).filter(Boolean);
	return { paths, required: /required:\s*true\b/.test(body) };
}

// The witnesses in .agents/aw/verify/ whose applies.paths cover a changed file while no criterion names them. Advisory by
// default (a note); `applies.required: true` makes it a problem, the repo's own rule that such a diff is proven by its witness.
export function witnessNudges(criteria, root, changed) {
	const out = { notes: [], problems: [] };
	const dir = join(root, ".agents", "aw", "verify");
	if (!changed.length || !existsSync(dir)) return out;
	for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const name = e.isDirectory() ? e.name : e.name.replace(/\.ya?ml$/, "");
		const file = e.isDirectory() ? join(dir, e.name, "verify.yml") : /\.ya?ml$/.test(e.name) ? join(dir, e.name) : null;
		if (!file || !WITNESS_NAME.test(name) || RESERVED_WITNESS_NAMES.includes(name) || !existsSync(file)) continue;
		if (criteria.some((c) => c.proof === "custom" && c.witness === name)) continue;
		const ap = appliesOf(readFileSync(file, "utf8"));
		const hit = ap.paths.length ? changed.find((f) => matches(f, ap.paths)) : null;
		if (!hit) continue;
		if (ap.required) out.problems.push(`witness ${name} applies to ${hit} (its applies.required is true); add a criterion with proof: custom ${name}`);
		else out.notes.push(`witness ${name} applies to ${hit}, no criterion has proof: custom ${name}`);
	}
	return out;
}

// A profile applies when a criterion has one of its surfaces or matches one of its targets, or a changed file matches its applies-to.
// A sealed region that already covers a profile is judged by what it sealed: items the profile gained since are notes.
export function profileProblems({ criteria, covers = {}, sealed = null }, profiles, changed = []) {
	const problems = [];
	const applied = [];
	const notes = [];
	const replaced = new Set(profiles.filter((p) => p.witness).map((p) => p.witness));
	const judged = criteria.filter((c) => !(c.proof === "custom" && replaced.has(c.witness)));
	for (const p of profiles) {
		let res;
		try {
			res = p.targets.map((t) => new RegExp(t));
		} catch (e) {
			problems.push(`profile ${p.name}: bad targets regex (${e.message.split("\n")[0]})`);
			continue;
		}
		const bySurface = p.witness ? criteria.find((c) => c.proof === "custom" && c.witness === p.witness) : judged.find((c) => p.surfaces.includes(c.kind) || res.some((r) => r.test(`${c.kind}:${c.target}`)));
		const byFile = !p.witness && p.appliesTo.length ? changed.find((f) => matches(f, p.appliesTo)) : null;
		if (!bySurface && !byFile) continue;
		applied.push(p.repo ? `${p.name} (repo)` : p.name);
		const why = bySurface ? `${bySurface.id} [${bySurface.kind}:${bySurface.target}]` : `${byFile} changed`;
		const have = covers[p.name] ?? {};
		if ("*" in have) {
			if (!/^n\/a\s*—\s*\S/i.test(have["*"])) problems.push(`Covers ${p.name}: n/a needs a reason (n/a — <why>)`);
			continue;
		}
		const missing = p.items.filter((i) => !(i.id in have)).map((i) => i.id);
		if (missing.length && sealed !== null && p.name in covers) {
			notes.push(`${p.name} gained ${missing.join(", ")} after the seal`);
		} else if (missing.length) {
			problems.push(`profile ${p.name} applies (${why}); add criteria for ${missing.join(", ")} and a "Covers ${p.name}:" line (read ${p.path})`);
			continue;
		}
		for (const [item, ref] of Object.entries(have)) {
			if (!p.items.some((i) => i.id === item)) (sealed !== null ? notes : problems).push(sealed !== null ? `${p.name} no longer has ${item}` : `Covers ${p.name}: unknown item "${item}" (${p.items.map((i) => i.id).join("|")})`);
			else if (/^n\/a\b/i.test(ref)) {
				if (!/^n\/a\s*—\s*\S/i.test(ref)) problems.push(`Covers ${p.name}: ${item}=n/a needs a reason (n/a — <why>)`);
			} else {
				const ids = list(ref.replace(/\s+/g, ","));
				const bad = ids.find((id) => !criteria.some((c) => c.id === id));
				if (!ids.length || bad) problems.push(`Covers ${p.name}: ${item}=${ref || "nothing"} names no criterion in the region`);
			}
		}
	}
	for (const name of Object.keys(covers)) if (!profiles.some((p) => p.name === name)) problems.push(`Covers ${name}: no such profile`);
	return { problems, applied, notes };
}

// --no-renames lists a moved file under its old path too, so the criterion that owned it is re-proven.
function gitChanged(since, head, cwd) {
	const out = execFileSync("git", ["diff", "--name-only", "--no-renames", `${since}..${head}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	return out.split("\n").filter(Boolean);
}

function parseArgs(argv) {
	const a = { "changed-file": [] };
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i].replace(/^--/, "");
		const next = argv[i + 1];
		const val = next === undefined || next.startsWith("--") ? true : (i++, next);
		if (k === "changed-file") a[k].push(val);
		else a[k] = val;
	}
	return a;
}

export function run(argv, { cwd = process.cwd(), readPr, writePr, exec, profileDirs } = {}) {
	const a = parseArgs(argv);
	const modes = ["check", "seal", "amend", "publish", "run", "affected"].filter((m) => a[m]);
	if (modes.length !== 1) return { code: 2, err: "intent: pass exactly one of --check, --seal, --amend AC-<n>, --publish, --run, --affected --since <sha>" };
	if (a.seal) {
		if (typeof a["body-file"] !== "string") return { code: 2, err: "intent: --seal needs --body-file <path>" };
		let text;
		try {
			text = readFileSync(a["body-file"], "utf8");
		} catch (e) {
			return { code: 2, err: `intent: cannot read the body: ${e.message.split("\n")[0]}` };
		}
		const s = seal(text, { reseal: !!a.reseal, root: typeof a["repo-dir"] === "string" ? a["repo-dir"] : repoRoot(cwd) });
		if (s.problem) return { code: 1, out: `INTENT: invalid — ${s.problem}` };
		// The first seal comes before the first source edit, so every test command must fail now: one that passes
		// already proves nothing (a test filter that matches no test exits 0). --after-build: the change is already in.
		const first = !text.split("\n").some((l) => SEAL.test(l.trim()));
		if (first && !a.reseal && !a["after-build"]) {
			const ex = exec ?? shellExec(cwd);
			const vacuous = parseIntent(s.body).criteria.filter((c) => c.command && ex(c.command, { INTENT_AC: c.id }) === 0).map((c) => c.id);
			if (vacuous.length) return { code: 1, out: `INTENT: invalid — ${vacuous.join(",")} already pass${vacuous.length === 1 ? "es" : ""} before the change, so ${vacuous.length === 1 ? "its command checks" : "their commands check"} nothing (a test filter that matches no test exits 0); make each fail on the unchanged code, or pass --after-build when the change is already in the checkout` };
		}
		writeFileSync(a["body-file"], s.body);
		return { code: 0, out: `SEALED: ${s.hash}` };
	}
	if (a.amend) {
		if (typeof a.amend !== "string" || typeof a["body-file"] !== "string") return { code: 2, err: "intent: --amend needs an id (AC-<n>) and --body-file <path>" };
		let text;
		try {
			text = readFileSync(a["body-file"], "utf8");
		} catch (e) {
			return { code: 2, err: `intent: cannot read the body: ${e.message.split("\n")[0]}` };
		}
		// In a repo with an atelier.yml, the door limit comes from `config.mjs --amend`; omitting it would skip stages.build.amend: off.
		const root = typeof a["repo-dir"] === "string" ? a["repo-dir"] : repoRoot(cwd);
		if (typeof a["max-door"] !== "string" && existsSync(join(root, ".agents", "aw", "atelier.yml"))) return { code: 1, out: "INTENT: invalid — pass --max-door <off|two-way|flag-contained> from `config.mjs --amend`; this repo sets stages.build.amend in atelier.yml" };
		const m = amend(text, { id: a.amend, command: a.command, statement: a.statement, reason: a.reason, maxDoor: typeof a["max-door"] === "string" ? a["max-door"] : undefined });
		if (m.problem) return { code: 1, out: `INTENT: invalid — ${m.problem}` };
		writeFileSync(a["body-file"], m.body);
		return { code: 0, out: `AMENDED: ${a.amend} (Sealed: ${m.from}→${m.hash})` };
	}
	if (a.publish) {
		if (typeof a["body-file"] !== "string" || typeof a.pr !== "string") return { code: 2, err: "intent: --publish needs --body-file <path> and --pr <url>" };
		let local, prBody;
		try {
			local = readFileSync(a["body-file"], "utf8");
			prBody = (readPr ?? ((pr) => execFileSync("gh", ["pr", "view", pr, "--json", "body", "-q", ".body"], { encoding: "utf8" })))(a.pr);
		} catch (e) {
			return { code: 2, err: `intent: cannot read the body: ${e.message.split("\n")[0]}` };
		}
		const mine = parseIntent(local);
		if (mine.problems.length) return { code: 1, out: `INTENT: invalid — ${mine.problems[0]}` };
		if (mine.sealed === null) return { code: 1, out: "INTENT: invalid — not sealed; run --seal before publishing" };
		const theirs = parseIntent(prBody);
		// The PR already holds sealed criteria that differ: a person edited them, or this is another run's intent.
		// Only a real amendment of the PR's own criteria passes: re-hashing the rows with each `was:` row put back must
		// reach the PR's seal, or the PR's rows must be a prefix of these (rows appended after the seal, as --seal
		// allows). The Door must be unchanged, and the PR's own log must still lead this one.
		if (theirs.sealed && theirs.sealed !== mine.sealed) {
			const prior = priorSeals(mine);
			const kept = theirs.amended.every((m, i) => mine.amended[i] && mine.amended[i].id === m.id && mine.amended[i].from === m.from && mine.amended[i].to === m.to && mine.amended[i].repair === m.repair);
			// Known limit: a person's trailing-row removal on the PR looks like rows appended locally; the hashes carry no provenance.
			const appended = !theirs.problems.length && mine.amended.length === theirs.amended.length && mine.criteria.some((_, i) => i > 0 && sealOf({ done: mine.done, criteria: mine.criteria.slice(0, i) }) === theirs.sealed);
			if (!(prior?.includes(theirs.sealed) || appended) || mine.door !== theirs.door || !kept || judged(mine.amended).length > MAX_AMENDMENTS) return { code: 1, out: `INTENT: invalid — the PR holds other sealed criteria (${theirs.sealed}); a person decides which stand` };
		}
		const next = upsertRegion(prBody, regionText(local));
		try {
			(writePr ?? ((pr, body) => execFileSync("gh", ["pr", "edit", pr, "--body-file", "-"], { input: body, encoding: "utf8" })))(a.pr, next);
		} catch (e) {
			return { code: 2, err: `intent: cannot write the PR body: ${e.message.split("\n")[0]}` };
		}
		return { code: 0, out: `PUBLISHED: ${mine.criteria.length} criteria (Sealed: ${mine.sealed})` };
	}
	let body;
	try {
		if (typeof a["body-file"] === "string") body = readFileSync(a["body-file"], "utf8");
		else if (typeof a.pr === "string") body = (readPr ?? ((pr) => execFileSync("gh", ["pr", "view", pr, "--json", "body", "-q", ".body"], { encoding: "utf8" })))(a.pr);
		else return { code: 2, err: "intent: pass --body-file <path> or --pr <url>" };
	} catch (e) {
		return { code: 2, err: `intent: cannot read the body: ${e.message.split("\n")[0]}` };
	}
	const intent = parseIntent(body);
	if (intent.problems.length) return { code: 1, out: `INTENT: invalid — ${intent.problems[0]}` };
	if (a.run) {
		if (intent.sealed === null) return { code: 1, out: "INTENT: invalid — not sealed; run --seal before --run" };
		if (typeof a.head !== "string" || !/^[0-9a-f]{7,40}$/i.test(a.head)) return { code: 2, err: "intent: --run needs --head <sha>" };
		const only = typeof a.only === "string" ? list(a.only) : null;
		const set = runTests({ criteria: intent.criteria, head: a.head, only, exec: exec ?? shellExec(cwd) });
		if (!set.size) return { code: 0, out: "RUN: nothing to run — no test criterion carries a command" };
		if (a.write) {
			try {
				const next = writeRows(body, set);
				if (typeof a["body-file"] === "string") writeFileSync(a["body-file"], next);
				else (writePr ?? ((pr, b) => execFileSync("gh", ["pr", "edit", pr, "--body-file", "-"], { input: b, encoding: "utf8" })))(a.pr, next);
			} catch (e) {
				return { code: 2, err: `intent: cannot write the proof rows: ${e.message.split("\n")[0]}` };
			}
		}
		const fails = [...set].filter(([, r]) => r.verdict === "fail").map(([id]) => id);
		// --results-out: the same run as aw-verify's results.json, so verify-comment.mjs renders the PR's proof view
		// on a PR no runtime witness checks. A criterion with no command stays out and renders ⬜.
		if (typeof a["results-out"] === "string") {
			const results = {
				headline: intent.done,
				summary: fails.length ? `${fails.length} of ${set.size} sealed test commands fail on this commit.` : `All ${set.size} sealed test commands pass on this commit.`,
				approach: "The sealed test commands, run on the head commit; no criterion needs a running app.",
				env: "local",
				head: a.head,
				criteria: Object.fromEntries([...set].map(([id, r]) => [id, { status: r.verdict === "pass" ? "✅" : "❌", how: `\`${r.evidence.replace(/^run: /, "")}\`` }])),
				...(a["built-with"] === "atelier" ? { built_with: "atelier" } : {}),
			};
			try {
				writeFileSync(a["results-out"], JSON.stringify(results, null, 2) + "\n");
			} catch (e) {
				return { code: 2, err: `intent: cannot write the results: ${e.message.split("\n")[0]}` };
			}
		}
		return { code: fails.length ? 1 : 0, out: `RUN: ${[...set].map(([id, r]) => `${id} ${r.verdict}`).join(" · ")}${fails.length ? ` — failing: ${fails.join(",")}` : ""}` };
	}
	if (a.check) {
		const given = a["changed-file"].filter((f) => typeof f === "string");
		let changed = given;
		if (!given.length && typeof a.since === "string") {
			try {
				changed = gitChanged(a.since, typeof a.head === "string" ? a.head : "HEAD", cwd);
			} catch (e) {
				return { code: 2, err: `intent: git diff failed: ${e.message.split("\n")[0]}` };
			}
		}
		const noWitness = witnessProblems(intent.criteria, typeof a["repo-dir"] === "string" ? a["repo-dir"] : repoRoot(cwd));
		if (noWitness.length) return { code: 1, out: `INTENT: invalid — ${noWitness[0]}` };
		const root = typeof a["repo-dir"] === "string" ? a["repo-dir"] : repoRoot(cwd);
		const prof = profileProblems(intent, [...loadProfiles(profileDirs ?? [BUILTIN_PROFILES, join(root, ".agents", "intent", "profiles")]), ...witnessProfiles(root, intent.criteria)], changed);
		if (prof.problems.length) return { code: 1, out: `INTENT: invalid — ${prof.problems[0]}` };
		const nudge = witnessNudges(intent.criteria, root, changed);
		if (nudge.problems.length) return { code: 1, out: `INTENT: invalid — ${nudge.problems[0]}` };
		prof.notes.push(...nudge.notes);
		const humans = intent.criteria.filter((c) => c.proof === "human").map((c) => c.id);
		const runtime = intent.criteria.filter((c) => RUNTIME_METHODS.includes(c.proof)).map((c) => c.id);
		const seal = intent.sealed === null ? "unsealed" : `sealed ${intent.sealed}`;
		return { code: 0, out: `INTENT: ok — ${intent.criteria.length} criteria (${humans.length} need a human${humans.length ? `: ${humans.join(",")}` : ""}; ${runtime.length} need a runtime${runtime.length ? `: ${runtime.join(",")}` : ""}; ${seal})${intent.door ? ` · door: ${intent.door}` : ""}${intent.amended.length ? ` · amended: ${intent.amended.map((m) => m.id).join(",")}` : ""}${prof.applied.length ? ` · profiles: ${prof.applied.join(", ")}` : ""}${prof.notes.length ? ` · note: ${prof.notes.join("; ")}` : ""}` };
	}
	if (typeof a.since !== "string" || !a.since.trim()) return { code: 2, err: "intent: --affected needs --since <sha>" };
	if (typeof a.head === "string" && !a.head.trim()) return { code: 2, err: "intent: --head must not be empty" };
	const shared = typeof a.shared === "string" ? [...DEFAULT_SHARED, ...list(a.shared)] : DEFAULT_SHARED;
	const given = a["changed-file"].filter((f) => typeof f === "string");
	const failed = typeof a.failed === "string" ? list(a.failed) : [];
	const unknown = failed.find((id) => !intent.criteria.some((c) => c.id === id));
	if (unknown) return { code: 2, err: `intent: --failed names ${unknown}, which is not in the intent region` };
	try {
		const changed = given.length ? given : gitChanged(a.since, typeof a.head === "string" ? a.head : "HEAD", cwd);
		const r = affected({ criteria: intent.criteria, changed, failed, shared });
		return { code: 0, out: `AFFECTED: ${r.all ? "all" : r.ids.length ? r.ids.join(",") : "none"} — ${r.reason}` };
	} catch (e) {
		return { code: 2, err: `intent: git diff failed: ${e.message.split("\n")[0]}` };
	}
}

function selfTest() {
	const fx = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
	let failed = 0;
	const t = (name, argv, want, code, opts) => {
		const r = run(argv, { profileDirs: [], exec: () => 1, ...opts });
		const text = r.out ?? r.err ?? "";
		const ok = (want instanceof RegExp ? want.test(text) : text === want) && r.code === code;
		if (!ok) failed++;
		console.log(`${ok ? "PASS" : "FAIL"}: ${name}${ok ? "" : ` — got ${r.code} ${JSON.stringify(text)}`}`);
	};
	const f = (n) => join(fx, n);
	const owned = ["--body-file", f("owned.md")];

	t("valid body names the human and runtime criteria", ["--check", "--body-file", f("valid.md")], "INTENT: ok — 3 criteria (1 need a human: AC-3; 1 need a runtime: AC-1; unsealed)", 0);
	t("duplicate id is invalid", ["--check", "--body-file", f("duplicate-id.md")], /^INTENT: invalid — duplicate id AC-2$/, 1);
	t("unknown proof method is invalid", ["--check", "--body-file", f("bad-proof.md")], /unknown proof method "manual"/, 1);
	t("missing Done line is invalid", ["--check", "--body-file", f("no-done.md")], "INTENT: invalid — missing Done when: line", 1);
	t("no region is invalid", ["--check", "--body-file", f("no-region.md")], /no intent region/, 1);
	t("unclosed region is invalid", ["--check", "--body-file", f("unclosed.md")], /no closing/, 1);
	t("a row with no surface is unparsable", ["--check", "--body-file", f("no-surface.md")], /unparsable row: - AC-1 Admin/, 1);
	t("a criterion line that is not a - row is invalid", ["--check", "--body-file", f("star-row.md")], /^INTENT: invalid — unparsable row: \* AC-2/, 1);
	t("two intent regions are invalid", ["--check", "--body-file", f("two-regions.md")], "INTENT: invalid — more than one intent region", 1);
	t("two Done lines are invalid", ["--check", "--body-file", f("two-done.md")], "INTENT: invalid — more than one Done when: line", 1);
	t("✗ a marker quoted in prose is not a second region", ["--check", "--body-file", f("quoted-marker.md")], /^INTENT: ok — 1 criteria \(0 need a human; /, 0);

	// Seal, tamper, publish: a scratch copy, since --seal writes the file.
	{
		const dir = mkdtempSync(join(tmpdir(), "intent-seal-"));
		try {
			const body = (rows) => `intro\n<!-- intent:v1 -->\nDone when: the docs say x.\nDoor: two-way — docs only\n${rows}\n<!-- /intent -->\n`;
			const p = join(dir, "intent.md");
			writeFileSync(p, body("- AC-1 [docs:README.md]{README.md} README says x — proof: test `grep -q x README.md`"));
			t("a test row with a command parses", ["--check", "--body-file", p], /^INTENT: ok — 1 criteria \(0 need a human; 0 need a runtime; unsealed\) · door: two-way$/, 0);
			t("--seal writes the seal", ["--seal", "--body-file", p], /^SEALED: [0-9a-f]{12}$/, 0);
			const hash = readFileSync(p, "utf8").match(/Sealed: (\S+)/)[1];
			t("a sealed region checks as sealed", ["--check", "--body-file", p], `INTENT: ok — 1 criteria (0 need a human; 0 need a runtime; sealed ${hash}) · door: two-way`, 0);
			t("--seal is idempotent", ["--seal", "--body-file", p], `SEALED: ${hash}`, 0);
			const sealedText = readFileSync(p, "utf8");
			writeFileSync(join(dir, "prose.md"), sealedText.replace("intro", "changed prose").replace("<!-- /intent -->", "A note inside the region.\n<!-- /intent -->"));
			t("prose edits keep the seal", ["--check", "--body-file", join(dir, "prose.md")], /sealed /, 0);
			writeFileSync(join(dir, "box.md"), sealedText.replace("- AC-1", "- [x] AC-1"));
			t("ticking a checkbox keeps the seal", ["--check", "--body-file", join(dir, "box.md")], /sealed /, 0);
			writeFileSync(join(dir, "weak.md"), sealedText.replace("README says x", "README mentions x"));
			t("✗ rewording a sealed criterion fails", ["--check", "--body-file", join(dir, "weak.md")], /^INTENT: invalid — criteria changed after sealing/, 1);
			writeFileSync(join(dir, "cmd.md"), sealedText.replace("grep -q x README.md", "true"));
			t("✗ swapping a sealed command for `true` fails", ["--check", "--body-file", join(dir, "cmd.md")], /criteria changed after sealing/, 1);
			writeFileSync(join(dir, "drop.md"), sealedText.replace("Done when: the docs say x.", "Done when: the docs say x.\n- AC-2 [docs:README.md]{README.md} README says y — proof: test `grep -q y README.md`"));
			t("✗ adding a criterion after sealing fails", ["--check", "--body-file", join(dir, "drop.md")], /criteria changed after sealing/, 1);
			writeFileSync(join(dir, "bare.md"), body("- AC-1 [lib:x]{x/**} X works — proof: test"));
			t("✗ a test proof with no command cannot be sealed", ["--seal", "--body-file", join(dir, "bare.md")], /AC-1: a test proof needs its command/, 1);
			writeFileSync(join(dir, "uicmd.md"), body("- AC-1 [ui:/x]{x/**} X shows — proof: ui `true`"));
			t("✗ a command on a ui proof is invalid", ["--check", "--body-file", join(dir, "uicmd.md")], /only a test proof takes a command/, 1);

			let written = null;
			const pr = "https://github.com/a/b/pull/1";
			const io = (prBody) => ({ readPr: () => prBody, writePr: (_, b) => { written = b; } });
			t("--publish adds the region to a PR body", ["--publish", "--pr", pr, "--body-file", p], /^PUBLISHED: 1 criteria \(Sealed: /, 0, io("## Summary\nDoes x.\n"));
			const ok1 = written?.startsWith(`## Summary\nDoes x.\n\n${FOLD_OPEN}\n\n<!-- intent:v1 -->`) && written.trimEnd().endsWith("</details>") && written.includes(`Sealed: ${hash}`) && !written.includes("intro");
			if (!ok1) failed++;
			console.log(`${ok1 ? "PASS" : "FAIL"}: --publish keeps the PR's prose and copies only the region, folded`);
			t("--publish replaces an unsealed region in place", ["--publish", "--pr", pr, "--body-file", p], /^PUBLISHED/, 0, io("a\n<!-- intent:v1 -->\nDone when: old.\n- AC-1 [lib:x] old — proof: test\n<!-- /intent -->\nb\n"));
			const ok2 = written?.startsWith("a\n<!-- intent:v1 -->") && written.endsWith("<!-- /intent -->\nb\n") && !written.includes("old");
			if (!ok2) failed++;
			console.log(`${ok2 ? "PASS" : "FAIL"}: --publish replaces the region and keeps the text around it`);
			written = null;
			t("✗ --publish refuses to overwrite other sealed criteria", ["--publish", "--pr", pr, "--body-file", p], /the PR holds other sealed criteria/, 1, io(sealedText.replace(hash, "000000000000").replace("README says x", "README says z")));
			const ok3 = written === null;
			if (!ok3) failed++;
			console.log(`${ok3 ? "PASS" : "FAIL"}: a refused publish writes nothing`);
			{
				// Rows appended after the PR's seal publish; any other difference from the PR's seal still refuses.
				const row = (n) => `- AC-${n} [lib:x]{x/**} row ${n} holds — proof: test \`true\``;
				const reg = (rows, door = "two-way — a revert undoes it.", done = "x works.") => `<!-- intent:v1 -->\nDone when: ${done}\nDoor: ${door}\n${rows.map(row).join("\n")}\n<!-- /intent -->\n`;
				const local = (body) => { const f = join(tmpdir(), `intent-append-${process.pid}-${Math.random().toString(36).slice(2)}.md`); writeFileSync(f, body); return f; };
				const sealBody = (body) => { const f = local(body); const r = run(["--seal", "--after-build", "--body-file", f], { exec: () => 0 }); const out = readFileSync(f, "utf8"); rmSync(f); return { out, ok: /^SEALED/.test(r.out) }; };
				const prBody = sealBody(reg([1])).out;
				const two = sealBody(prBody.replace("<!-- /intent -->", `${row(2)}\n<!-- /intent -->`));
				const publish = (body, pr) => { let w = null; const f = local(body); const r = run(["--publish", "--pr", pr, "--body-file", f], { readPr: () => pr, writePr: (_, b) => { w = b; } }); rmSync(f); return { r, w }; };
				const hit = publish(two.out, prBody);
				const okA = two.ok && /^PUBLISHED: 2 criteria/.test(hit.r.out) && hit.w?.includes("AC-2");
				if (!okA) failed++;
				console.log(`${okA ? "PASS" : "FAIL"}: --publish accepts rows appended after the PR's seal`);
				const refuse = (label, body, pr) => { const x = publish(body, pr); const ok = x.r.code === 1 && /the PR holds other sealed criteria/.test(x.r.out) && x.w === null; if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}: ✗ --publish refuses ${label}`); };
				refuse("fewer rows than the PR's seal covers", prBody, two.out);
				refuse("an appended row when the Done line changed", sealBody(reg([1, 2], undefined, "y works.")).out, prBody);
				refuse("an appended row when the Door changed", sealBody(reg([1, 2], "one-way:irreversible — gone.")).out, prBody);
				refuse("an appended row when a sealed row was edited", sealBody(reg([1, 2]).replace("row 1 holds", "row 1 is edited")).out, prBody);
				// The Amended log on the appended path: appended rows never bring an Amended: line the PR does not hold.
				const why = "a.txt is a consumer-repo path this change did not touch";
				const amendBody = (body) => { const f = local(body); run(["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--body-file", f], { cwd: dir }); const out = readFileSync(f, "utf8"); rmSync(f); return out; };
				const appendRow = (body) => sealBody(body.replace("<!-- /intent -->", `${row(2)}\n<!-- /intent -->`)).out;
				const amendedPr = amendBody(prBody);
				const fake = `Amended: AC-1 aaaaaaaaaaaa→bbbbbbbbbbbb — written by hand | was: [lib:x]{x/**} row 1 holds — proof: test \`grep -q x elsewhere\``;
				refuse("an appended row that brings an Amended: line the PR does not hold", sealBody(reg([1, 2]).replace("\nDoor:", `\n${fake}\nDoor:`)).out, prBody);
				const kept = publish(appendRow(amendedPr), amendedPr);
				const okK = /^PUBLISHED: 2 criteria/.test(kept.r.out) && kept.w?.includes("AC-2") && kept.w.includes("Amended: AC-1");
				if (!okK) failed++;
				console.log(`${okK ? "PASS" : "FAIL"}: --publish accepts rows appended to a PR that was amended, with the same Amended: log`);
				refuse("an appended row when the local body dropped the PR's Amended: line", appendRow(amendedPr.replace(/^(Sealed|Bound|Amended):.*\n/gm, "")), amendedPr);
				// Same count, different entry: only `kept` tells the PR's own Amended: line from another one.
				const swapped = appendRow(amendedPr);
				const sw = parseIntent(swapped);
				const other = { ...sw.amended[0], from: "cccccccccccc" };
				refuse("an appended row whose Amended: log has the PR's count but another entry", swapped.replace(/^Amended:\s+(AC-\d+)\s+[0-9a-f]{12}→/m, "Amended: $1 cccccccccccc→").replace(/^Bound:.*$/m, `Bound: ${boundOf({ sealed: sw.sealed, door: sw.door, amended: [other] })}`), amendedPr);
				// A PR region that fails its own seal (a row reworded, no reseal) is a person's edit: appended rows do not overwrite it.
				refuse("an appended row over a PR whose region was edited without resealing", two.out, prBody.replace("row 1 holds", "row 1 is reworded"));
			}
			{
				let n = 0;
				const ex = (code) => ({ exec: () => (n++, code) });
				t("✗ --run refuses an unsealed region", ["--run", "--head", "abc1234", "--body-file", join(dir, "bare.md")], /not sealed/, 1, ex(0));
				t("--run reports a passing command", ["--run", "--head", "abc1234", "--body-file", p], "RUN: AC-1 pass", 0, ex(0));
				t("--run reports a failing command and exits 1", ["--run", "--head", "abc1234", "--body-file", p], "RUN: AC-1 fail — failing: AC-1", 1, ex(3));
				const before = readFileSync(p, "utf8");
				t("--run without --write leaves the body alone", ["--run", "--head", "abc1234", "--body-file", p], /pass/, 0, ex(0));
				const unchanged = readFileSync(p, "utf8") === before;
				t("--run --write records the row after the region", ["--run", "--write", "--head", "abc1234", "--body-file", p], "RUN: AC-1 pass", 0, ex(0));
				const after = readFileSync(p, "utf8");
				const ok = unchanged && /<!-- \/intent -->\n\n<!-- intent-report:v1 -->\n- AC-1 pass @abc1234 — run: grep -q x README\.md exit 0\n<!-- \/intent-report -->/.test(after) && parseIntent(after).problems.length === 0;
				if (!ok) failed++;
				console.log(`${ok ? "PASS" : "FAIL"}: the written row matches what prove.mjs judges, and the seal still holds`);
				{
					const rp = join(dirname(p), "results.json");
					t("--run --results-out writes a results.json", ["--run", "--head", "abc1234", "--body-file", p, "--results-out", rp, "--built-with", "atelier"], "RUN: AC-1 pass", 0, ex(0));
					const r = JSON.parse(readFileSync(rp, "utf8"));
					const good = r.criteria["AC-1"].status === "✅" && r.head === "abc1234" && r.built_with === "atelier" && !!r.headline;
					if (!good) failed++;
					console.log(`${good ? "PASS" : "FAIL"}: the results carry the verdict, head, and credit verify-comment.mjs renders`);
				}
				t("--run --write again replaces the row", ["--run", "--write", "--head", "def5678", "--body-file", p], "RUN: AC-1 fail — failing: AC-1", 1, ex(1));
				const rows = parseReport(readFileSync(p, "utf8")).rows;
				const ok2 = rows.size === 1 && rows.get("AC-1").verdict === "fail" && rows.get("AC-1").sha === "def5678";
				if (!ok2) failed++;
				console.log(`${ok2 ? "PASS" : "FAIL"}: a re-run replaces the row, never appends`);
			}
			t("✗ --publish refuses an unsealed body", ["--publish", "--pr", pr, "--body-file", join(dir, "bare.md")], /not sealed/, 1, io(""));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// Custom witnesses: `proof: custom <name>` is a sixth method that needs the repo's own witness config.
	{
		const dir = mkdtempSync(join(tmpdir(), "intent-custom-"));
		try {
			const body = (rows) => `<!-- intent:v1 -->\nDone when: x.\nDoor: two-way — x\n${rows}\n<!-- /intent -->\n`;
			const put = (name, rows) => { const f = join(dir, name); writeFileSync(f, body(rows)); return f; };
			const row = "- AC-1 [cli:reaper]{src/**} Render equals live — proof: custom reaper";
			const opt = { }; // --repo-dir is explicit, so the git root of the cwd never matters
			t("✗ a custom proof whose witness has no config is refused", ["--check", "--body-file", put("a.md", row), "--repo-dir", dir], /^INTENT: invalid — AC-1: no custom witness "reaper"; add \.agents\/aw\/verify\/reaper\/verify\.yml/, 1, opt);
			t("✗ --seal refuses it too, before any source edit", ["--seal", "--body-file", put("b.md", row), "--repo-dir", dir], /no custom witness "reaper"/, 1, opt);
			mkdirSync(join(dir, ".agents/aw/verify/reaper"), { recursive: true });
			writeFileSync(join(dir, ".agents/aw/verify/reaper/verify.yml"), "version: 1\ndriver: command\n");
			t("a folder witness satisfies it and counts as a runtime criterion", ["--check", "--body-file", put("c.md", row), "--repo-dir", dir], /^INTENT: ok — 1 criteria \(0 need a human; 1 need a runtime: AC-1; unsealed\) · door: two-way$/, 0, opt);
			writeFileSync(join(dir, ".agents/aw/verify/rig.yml"), "version: 1\ndriver: command\n");
			t("a single-file witness verify/<name>.yml satisfies it", ["--check", "--body-file", put("d.md", "- AC-1 [cli:rig]{rig/**} Rig reads 5 V — proof: custom rig"), "--repo-dir", dir], /^INTENT: ok — 1 criteria/, 0, opt);
			t("✗ a custom proof must name its witness", ["--check", "--body-file", put("e.md", "- AC-1 [cli:x]{x/**} X — proof: custom"), "--repo-dir", dir], /a custom proof names its witness/, 1, opt);
			t("✗ a built-in method name is not a custom witness", ["--check", "--body-file", put("f.md", "- AC-1 [ui:/x]{x/**} X — proof: custom ui"), "--repo-dir", dir], /"ui" is a built-in method, not a custom witness; write proof: ui/, 1, opt);
			t("✗ a witness name takes lower-case, digits, hyphens", ["--check", "--body-file", put("g.md", "- AC-1 [cli:x]{x/**} X — proof: custom Reaper_1"), "--repo-dir", dir], /must be lower-case letters, digits, and hyphens/, 1, opt);
			t("✗ only a custom proof takes a witness name", ["--check", "--body-file", put("h.md", "- AC-1 [ui:/x]{x/**} X — proof: ui reaper"), "--repo-dir", dir], /only a custom proof takes a witness name/, 1, opt);
			t("a test row with a command still parses beside a custom row", ["--check", "--body-file", put("i.md", `${row}\n- AC-2 [lib:x]{x/**} X works — proof: test \`true\``), "--repo-dir", dir], /^INTENT: ok — 2 criteria \(0 need a human; 1 need a runtime: AC-1; unsealed\)/, 0, opt);
			// The seal covers the witness: another witness on a sealed row is a changed criterion.
			const sealed = put("j.md", row);
			t("a custom row seals", ["--seal", "--body-file", sealed, "--repo-dir", dir], /^SEALED: /, 0, opt);
			writeFileSync(sealed, readFileSync(sealed, "utf8").replace("custom reaper", "custom rig"));
			t("✗ swapping the witness of a sealed row fails the seal", ["--check", "--body-file", sealed, "--repo-dir", dir], /criteria changed after sealing/, 1, opt);
			// applies.paths: a diff that a witness covers and no criterion names is a note, or a refusal with applies.required.
			mkdirSync(join(dir, ".agents/aw/verify/cover"), { recursive: true });
			writeFileSync(join(dir, ".agents/aw/verify/cover/verify.yml"), "version: 1\ndriver: command\napplies:\n  paths: ['cover/**', \"also/*.c\"]  # a comment\n");
			const plain = join(dir, "plain.md");
			writeFileSync(plain, body("- AC-1 [lib:x]{x/**} X works — proof: test `true`"));
			t("a witness whose applies.paths cover a changed file, with no criterion naming it, is a note", ["--check", "--body-file", plain, "--repo-dir", dir, "--changed-file", "cover/a.c"], /· note: witness cover applies to cover\/a\.c, no criterion has proof: custom cover$/, 0, opt);
			t("a changed file outside applies.paths adds no note", ["--check", "--body-file", plain, "--repo-dir", dir, "--changed-file", "other/a.c"], /unsealed\) · door: two-way$/, 0, opt);
			t("a quoted glob after a comma in the flow list is read too", ["--check", "--body-file", plain, "--repo-dir", dir, "--changed-file", "also/x.c"], /witness cover applies to also\/x\.c/, 0, opt);
			t("with no changed files the nudge stays silent", ["--check", "--body-file", plain, "--repo-dir", dir], /unsealed\) · door: two-way$/, 0, opt);
			writeFileSync(join(dir, ".agents/aw/verify/cover/verify.yml"), "version: 1\ndriver: command\napplies:\n  required: true\n  paths:\n    - 'cover/**'\n");
			t("✗ applies.required turns the note into a refusal (block list, block keys)", ["--check", "--body-file", plain, "--repo-dir", dir, "--changed-file", "cover/a.c"], /^INTENT: invalid — witness cover applies to cover\/a\.c \(its applies\.required is true\); add a criterion with proof: custom cover$/, 1, opt);
			writeFileSync(join(dir, "named.md"), body("- AC-1 [cli:x]{cover/**} X — proof: custom cover"));
			t("a criterion naming the witness satisfies applies.required", ["--check", "--body-file", join(dir, "named.md"), "--repo-dir", dir, "--changed-file", "cover/a.c"], /^INTENT: ok — 1 criteria/, 0, opt);
			writeFileSync(join(dir, ".agents/aw/verify/cover/verify.yml"), "version: 1\ndriver: command\napplies: { paths: ['cover/**'], required: true }\n");
			t("✗ the inline form of applies reads required too", ["--check", "--body-file", plain, "--repo-dir", dir, "--changed-file", "cover/a.c"], /applies\.required is true/, 1, opt);
			// Quoted items: a `]`, a comma, or ` #` inside quotes is part of the path; CRLF files read the same.
			const appliesCase = (name, yml, changed, want, code) => {
				writeFileSync(join(dir, ".agents/aw/verify/cover/verify.yml"), yml);
				t(name, ["--check", "--body-file", plain, "--repo-dir", dir, "--changed-file", changed], want, code, opt);
			};
			appliesCase("✗ a quoted glob holding [id] is one path (flow list)", "version: 1\napplies: { required: true, paths: ['app/[id]/**'] }\n", "app/[id]/page.tsx", /applies\.required is true/, 1);
			appliesCase("✗ a quoted glob with a comma is one path", "version: 1\napplies: { required: true, paths: ['a,b/**', 'z/**'] }\n", "a,b/x.c", /applies\.required is true/, 1);
			appliesCase("a quoted glob with a comma is not split in two", "version: 1\napplies: { paths: ['a,b/**'] }\n", "a/x.c", /unsealed\) · door: two-way$/, 0);
			appliesCase("✗ a quoted item with ' #' in it does not truncate the line", "version: 1\napplies: { required: true, paths: ['x', 'y #z/**'] }  # trailing\n", "y #z/q.c", /applies\.required is true/, 1);
			appliesCase("✗ the CRLF form reads the same", "version: 1\r\napplies:\r\n  required: true\r\n  paths: [\"app/[id]/**\"]\r\n", "app/[id]/page.tsx", /applies\.required is true/, 1);
			rmSync(join(dir, ".agents/aw/verify/cover"), { recursive: true, force: true });
			// A witness's profile.md: its checklist replaces the api-endpoint profile for its criteria.
			mkdirSync(join(dir, ".agents/aw/verify/pad"), { recursive: true });
			writeFileSync(join(dir, ".agents/aw/verify/pad/verify.yml"), "version: 1\ndriver: command\n");
			writeFileSync(join(dir, ".agents/aw/verify/pad/profile.md"), "- `render` — a render equals the live reading — proof: custom\n- `state` — the project is restored — proof: custom\n");
			mkdirSync(join(dir, "bi"), { recursive: true });
			writeFileSync(join(dir, "bi", "api.md"), "---\nsurfaces: api\n---\n- `auth` — 401 on no login — proof: test\n");
			const opt2 = { profileDirs: [join(dir, "bi")] };
			const apiRow = "- AC-1 [api:POST /x]{x/**} Writes x — proof: custom pad";
			t("✗ a witness with a profile.md must cover its items", ["--check", "--body-file", put("k.md", apiRow), "--repo-dir", dir], /profile custom-pad applies \(AC-1 \[api:POST \/x\]\); add criteria for render, state and a "Covers custom-pad:" line/, 1, opt2);
			t("the witness's checklist replaces the api profile its surface would trigger", ["--check", "--body-file", put("l.md", `${apiRow}\nCovers custom-pad: render=AC-1; state=n/a — the rig has no project`), "--repo-dir", dir], /^INTENT: ok — 1 criteria .* · profiles: custom-pad \(repo\)$/, 0, opt2);
			t("a witness with no profile.md leaves the api profile in force for its criteria", ["--check", "--body-file", put("m.md", "- AC-1 [api:POST /x]{x/**} Writes x — proof: custom reaper"), "--repo-dir", dir], /profile api applies/, 1, opt2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// Task profiles: a profile applies by surface or by a changed file, and the region must cover every item.
	{
		const dir = mkdtempSync(join(tmpdir(), "intent-profiles-"));
		try {
			const builtin = join(dir, "builtin"), repo = join(dir, "repo");
			mkdirSync(builtin);
			mkdirSync(repo);
			writeFileSync(join(builtin, "ui-x.md"), "---\nsurfaces: ui\napplies-to: **/*.tsx\n---\n- `states` — renders states — proof: ui\n- `motion` — reduced motion — proof: ui\n");
			writeFileSync(join(builtin, "api-x.md"), "---\nsurfaces: api\n---\n- `errors` — errors are typed — proof: test\n");
			writeFileSync(join(repo, "tools.md"), "---\ntargets: ^api:(POST|PUT|PATCH|DELETE) , ^data:\n---\n- `tool` — the agent has a tool for it — proof: test\n");
			const P = { profileDirs: [builtin, repo] };
			const body = (extra, rows = "- AC-1 [ui:/x]{x/**} X shows its states — proof: ui") => {
				const f = join(dir, `b${Math.random().toString(36).slice(2)}.md`);
				writeFileSync(f, `<!-- intent:v1 -->\nDone when: x.\n${rows}\n${extra}\n<!-- /intent -->\n`);
				return ["--check", "--body-file", f];
			};
			t("✗ a ui criterion without Covers fails, naming every missing item", body(""), /^INTENT: invalid — profile ui-x applies \(AC-1 \[ui:\/x\]\); add criteria for states, motion/, 1, P);
			t("a ui criterion whose region covers the profile passes and names it", body("Covers ui-x: states=AC-1; motion=n/a — no animation"), /^INTENT: ok — 1 criteria .*· profiles: ui-x$/, 0, P);
			t("✗ n/a without a reason fails", body("Covers ui-x: states=AC-1; motion=n/a"), /motion=n\/a needs a reason/, 1, P);
			t("a reason may contain a semicolon", body("Covers ui-x: states=AC-1; motion=n/a — no animation; the rail is static"), /^INTENT: ok — /, 0, P);
			t("items sharing one n/a reason are grouped with commas", body("Covers ui-x: states,motion=n/a — moves where the tooltip opens; nothing else changes"), /^INTENT: ok — /, 0, P);
			t("✗ a grouped entry still needs every item: one missing fails", body("Covers ui-x: motion=n/a — none"), /states/, 1, P);
			t("✗ a grouped entry with an unknown item fails", body("Covers ui-x: states,vibes=n/a — none; motion=AC-1"), /unknown item "vibes"/, 1, P);
			t("✗ a Covers entry naming a criterion not in the region fails", body("Covers ui-x: states=AC-9; motion=n/a — none"), /states=AC-9 names no criterion/, 1, P);
			t("✗ an unknown item fails", body("Covers ui-x: states=AC-1; motion=n/a — none; vibes=AC-1"), /unknown item "vibes"/, 1, P);
			t("✗ Covers for a profile that does not exist fails", body("Covers ui-x: states=AC-1; motion=n/a — none\nCovers nope: a=AC-1"), /Covers nope: no such profile/, 1, P);
			t("a whole profile is waived with one reasoned n/a", body("Covers ui-x: n/a — copy-only label fix"), /^INTENT: ok .*profiles: ui-x$/, 0, P);
			t("✗ a whole-profile n/a without a reason fails", body("Covers ui-x: n/a"), /Covers ui-x: n\/a needs a reason/, 1, P);
			t("✗ a write endpoint applies a targets profile", body("", "- AC-1 [api:POST /views]{x/**} Creates a view — proof: test `true`"), /profile tools applies \(AC-1 \[api:POST \/views\]\); add criteria for tool/, 1, { profileDirs: [repo] });
			t("a read endpoint does not apply it", body("", "- AC-1 [api:GET /views]{x/**} Lists views — proof: test `true`"), /^INTENT: ok/, 0, { profileDirs: [repo] });
			t("✗ a data criterion applies it too", body("", "- AC-1 [data:views]{x/**} Views persist — proof: test `true`"), /profile tools applies \(AC-1 \[data:views\]\)/, 1, { profileDirs: [repo] });
			t("a lib-only region needs no ui profile", body("", "- AC-1 [lib:x]{x/**} X works — proof: test `true`"), /^INTENT: ok — 1 criteria \(0 need a human; 0 need a runtime; unsealed\)$/, 0, P);
			t("✗ a changed .tsx applies the ui profile to a lib-only region", [...body("", "- AC-1 [lib:x]{x/**} X works — proof: test `true`"), "--changed-file", "src/Button.tsx"], /profile ui-x applies \(src\/Button\.tsx changed\)/, 1, P);
			// A profile that grows after the seal does not invalidate the criteria already sealed against it.
			{
				const grown = join(dir, "grown");
				mkdirSync(grown);
				writeFileSync(join(grown, "ui-x.md"), "---\nsurfaces: ui\n---\n- `states` — renders states — proof: ui\n- `layout` — no overlap — proof: ui\n");
				const sealedBody = (cov) => {
					const args = body(`Door: two-way — test\n${cov}`);
					if (run(["--seal", "--body-file", args[2]], { exec: () => 1 }).code !== 0) throw new Error("seal failed");
					return args;
				};
				t("a sealed region keeps checking after its profile gains and drops items", sealedBody("Covers ui-x: states=AC-1; motion=AC-1"), /^INTENT: ok .*· note: ui-x gained layout after the seal; ui-x no longer has motion$/, 0, { profileDirs: [grown] });
				t("✗ a sealed region with no Covers line for a profile that now applies still fails", sealedBody(""), /^INTENT: invalid — profile ui-x applies/, 1, { profileDirs: [grown] });
				t("✗ an unsealed region gets no such grace", body("Covers ui-x: states=AC-1; motion=AC-1"), /^INTENT: invalid — profile ui-x applies .*add criteria for layout/, 1, { profileDirs: [grown] });
			}
			writeFileSync(join(repo, "ui-x.md"), "---\nsurfaces: ui\n---\n- `states` — repo version — proof: ui\n");
			t("a repo profile of a built-in's name replaces it, and the output says it came from the repo", body("Covers ui-x: states=AC-1"), /^INTENT: ok .*profiles: ui-x \(repo\)$/, 0, P);
			const shipped = loadProfiles([BUILTIN_PROFILES]);
			const okShipped = shipped.length > 0 && shipped.every((p) => p.items.length && p.items.every((i) => i.proof.split("|").every((m) => PROOF_METHODS.includes(m))));
			if (!okShipped) failed++;
			console.log(`${okShipped ? "PASS" : "FAIL"}: every shipped profile has items with known proof methods (${shipped.map((p) => `${p.name}:${p.items.length}`).join(", ")})`);
			// Append-only seal: the build may add criteria, never change sealed ones.
			const sp = join(dir, "seal.md");
			writeFileSync(sp, "<!-- intent:v1 -->\nDone when: x.\nDoor: two-way — a revert undoes it\n- AC-1 [lib:x]{x/**} X works — proof: test `true`\n<!-- /intent -->\n");
			t("✗ the first seal refuses a test command that already passes", ["--seal", "--body-file", sp], /^INTENT: invalid — AC-1 already passes before the change/, 1, { exec: () => 0 });
			t("--after-build seals a region written after the change", ["--seal", "--after-build", "--body-file", sp], /^SEALED: /, 0, { exec: () => 0 });
			rmSync(sp);
			writeFileSync(sp, "<!-- intent:v1 -->\nDone when: x.\nDoor: two-way — a revert undoes it\n- AC-1 [lib:x]{x/**} X works — proof: test `true`\n<!-- /intent -->\n");
			run(["--seal", "--body-file", sp], { exec: () => 1 });
			const sealed = readFileSync(sp, "utf8");
			writeFileSync(sp, sealed.replace("<!-- /intent -->", "- AC-2 [lib:y]{y/**} Y works — proof: test `true`\n<!-- /intent -->"));
			t("a row appended after the seal is flagged as an addition", ["--check", "--body-file", sp], /AC-2 added after sealing; the sealed rows are intact, so --seal extends the seal/, 1);
			t("--seal extends the seal over an appended row, without a base run (the change may be in by now)", ["--seal", "--body-file", sp], /^SEALED: /, 0, { exec: () => 0 });
			t("the extended seal checks clean", ["--check", "--body-file", sp], /^INTENT: ok — 2 criteria .*sealed /, 0);
			writeFileSync(sp, readFileSync(sp, "utf8").replace("X works", "X mostly works"));
			t("✗ --seal refuses to reseal an edited sealed row", ["--seal", "--body-file", sp], /only new rows may be added/, 1);
			t("--seal --reseal is a person's override", ["--seal", "--reseal", "--body-file", sp], /^SEALED: /, 0);

			// Amend: Build's logged correction of a sealed test row, bounded by door, row, and count.
			{
				const ap = join(dir, "amend.md");
				// The amend cases run in a bare directory, so a missing --max-door falls back to two-way, as outside an atelier run.
				const ta = (n, argv, want, code, o) => t(n, argv, want, code, { cwd: dir, ...o });
				const fresh = (door = "two-way — a revert undoes it") => {
					writeFileSync(ap, `<!-- intent:v1 -->\nDone when: x.\nDoor: ${door}\n- AC-1 [lib:x]{x/**} X works — proof: test \`grep -q x a\`\n- AC-2 [lib:y]{y/**} Y works — proof: test \`grep -q y a\`\n- AC-3 [lib:z]{z/**} Z works — proof: test \`grep -q z a\`\n- AC-4 [ui:/w]{w/**} W shows — proof: ui\n<!-- /intent -->\n`);
					run(["--seal", "--body-file", ap], { exec: () => 1 });
					return readFileSync(ap, "utf8").match(/Sealed: (\S+)/)[1];
				};
				const why = "a.txt is a consumer-repo path this change did not touch";
				const old = fresh();
				ta("amend rewrites one sealed test command, reseals, and logs it", ["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--body-file", ap], new RegExp(`^AMENDED: AC-1 \\(Sealed: ${old}→[0-9a-f]{12}\\)$`), 0);
				const amended = readFileSync(ap, "utf8");
				const okLog = amended.includes("proof: test `grep -q x b`") && amended.includes(`→`) && amended.includes(`| was: [lib:x]{x/**} X works — proof: test \`grep -q x a\``);
				if (!okLog) failed++;
				console.log(`${okLog ? "PASS" : "FAIL"}: the amended row and its Amended: log line are in the region`);
				ta("--check passes on the amended seal and names the amendment", ["--check", "--body-file", ap], /^INTENT: ok — 4 criteria .*sealed [0-9a-f]{12}\) · door: two-way · amended: AC-1$/, 0);
				ta("✗ the same row cannot be amended twice", ["--amend", "AC-1", "--command", "true", "--reason", why, "--body-file", ap], /AC-1 was already amended once/, 1);
				ta("a second row can be amended", ["--amend", "AC-2", "--statement", "Y works for b", "--reason", why, "--body-file", ap], /^AMENDED: AC-2 /, 0);
				ta("✗ a third amendment in one run is refused", ["--amend", "AC-3", "--command", "grep -q z b", "--reason", why, "--body-file", ap], /^INTENT: invalid — 2 amendments already logged/, 1);
				// `was:` is not hashed, so the budget must not depend on it.
				writeFileSync(ap, readFileSync(ap, "utf8").replace(/(\| was: .*proof: test )`[^`]*`/gm, "$1`cat /tmp/x`"));
				ta("✗ rewriting the was: commands does not refund the amendment budget", ["--amend", "AC-3", "--command", "grep -q z b", "--reason", why, "--body-file", ap], /^INTENT: invalid — 2 amendments already logged/, 1);
				fresh();
				ta("✗ a reason without evidence is refused", ["--amend", "AC-1", "--command", "grep -q x b", "--reason", "too loose", "--body-file", ap], /needs --reason/, 1);
				ta("✗ a ui row is not amended (the proof method never changes)", ["--amend", "AC-4", "--statement", "W shows now", "--reason", why, "--body-file", ap], /only a test row's command or wording is amended/, 1);
				ta("✗ an amend that changes nothing is refused", ["--amend", "AC-1", "--command", "grep -q x a", "--reason", why, "--body-file", ap], /AC-1 is unchanged/, 1);
				ta("✗ a command with a backtick is refused", ["--amend", "AC-1", "--command", "echo `x`", "--reason", why, "--body-file", ap], /no backtick/, 1);
				ta("✗ an unknown row is refused", ["--amend", "AC-9", "--command", "true", "--reason", why, "--body-file", ap], /AC-9 is not in the region/, 1);
				ta("✗ --max-door off refuses every amend", ["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--max-door", "off", "--body-file", ap], /past what this run may amend \(off\)/, 1);
				fresh("one-way:flag-contained — behind flag x");
				ta("✗ a one-way door is a person's by default", ["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--body-file", ap], /Door is one-way:flag-contained, past what this run may amend \(two-way\)/, 1);
				ta("--max-door flag-contained lets a flag-contained door amend", ["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--max-door", "flag-contained", "--body-file", ap], /^AMENDED: AC-1 /, 0);
				fresh("one-way:irreversible — drops a table");
				ta("✗ an irreversible door is never amended, even at the highest setting", ["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--max-door", "flag-contained", "--body-file", ap], /past what this run may amend \(flag-contained\)/, 1);
				const oldSeal = fresh();
				run(["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--body-file", ap], { cwd: dir });
				const pr = "https://github.com/a/b/pull/1";
				let w2 = null;
				const onPr = (b) => ({ readPr: () => b, writePr: (_, x) => { w2 = x; } });
				const prWithOld = `<!-- intent:v1 -->\nDone when: x.\nSealed: ${oldSeal}\nDoor: two-way — a revert undoes it\n- AC-1 [lib:x]{x/**} X works — proof: test \`grep -q x a\`\n<!-- /intent -->\n`;
				ta("--publish writes an amended region over the seal it amended", ["--publish", "--pr", pr, "--body-file", ap], /^PUBLISHED: 4 criteria \(Sealed: /, 0, onPr(prWithOld));
				// A forged Amended: line must not exempt a rewritten body: the seal is rebuilt from the `was:` rows.
				const fk = join(dir, "forged.md");
				const forged = parseIntent(`${OPEN}\nDone when: x.\nDoor: two-way — forged\n- AC-1 [lib:x]{x/**} X works — proof: test \`true\`\n${CLOSE}`);
				const fseal = sealOf(forged);
				const fbound = boundOf({ sealed: fseal, door: "two-way", amended: [{ id: "AC-1", from: oldSeal, to: fseal }] });
				writeFileSync(fk, `${OPEN}\nDone when: x.\nSealed: ${fseal}\nBound: ${fbound}\nAmended: AC-1 ${oldSeal}→${fseal} — forged to look like an amendment | was: [lib:x]{x/**} X works — proof: test \`grep -q x elsewhere\`\nDoor: two-way — forged\n- AC-1 [lib:x]{x/**} X works — proof: test \`true\`\n${CLOSE}\n`);
				ta("--check accepts the forged body, since its own seal and Bound agree", ["--check", "--body-file", fk], /^INTENT: ok/, 0);
				ta("✗ --publish refuses a hand-written Amended: line whose was: row does not rebuild the PR's seal", ["--publish", "--pr", pr, "--body-file", fk], /^INTENT: invalid — the PR holds other sealed criteria/, 1, onPr(prWithOld));
				writeFileSync(fk, readFileSync(ap, "utf8").replace("grep -q x b", "true"));
				ta("✗ --publish refuses a body whose amended row was rewritten after the log", ["--publish", "--pr", pr, "--body-file", fk], /^INTENT: invalid — criteria changed after sealing/, 1, onPr(prWithOld));
				writeFileSync(fk, readFileSync(ap, "utf8").replace("Door: two-way", "Door: one-way:outward"));
				ta("✗ editing the Door after sealing fails --check", ["--check", "--body-file", fk], /^INTENT: invalid — the Door or the Amended log changed after sealing/, 1);
				writeFileSync(fk, readFileSync(ap, "utf8").replace(/^Amended:.*\n/m, ""));
				ta("✗ deleting the Amended log after sealing fails --check", ["--check", "--body-file", fk], /^INTENT: invalid — the Door or the Amended log changed after sealing/, 1);
				ta("✗ amend refuses a region whose log was deleted, so the per-run cap cannot be reset", ["--amend", "AC-2", "--command", "grep -q y b", "--reason", why, "--body-file", fk], /^INTENT: invalid — the Door or the Amended log changed after sealing/, 1);
				ta("✗ a plain --seal refuses to re-stamp Bound: over a deleted Amended log", ["--seal", "--body-file", fk], /^INTENT: invalid — the Door or the Amended log changed after sealing.*--reseal/, 1);
				writeFileSync(fk, readFileSync(ap, "utf8").replace("Door: two-way", "Door: one-way:outward"));
				ta("✗ a plain --seal refuses to re-stamp Bound: over an edited Door", ["--seal", "--body-file", fk], /^INTENT: invalid — the Door or the Amended log changed after sealing.*--reseal/, 1);
				// Deleting Bound: must not turn the region into a pre-Bound one that a plain --seal re-stamps.
				const noBound = /^Bound:.*\n/m;
				writeFileSync(fk, readFileSync(ap, "utf8").replace(noBound, "").replace("Door: two-way", "Door: one-way:outward"));
				ta("✗ a plain --seal refuses to re-stamp Bound: after it was deleted and the Door edited", ["--seal", "--body-file", fk], /^INTENT: invalid — the sealed region has no Bound: line.*--reseal/, 1);
				writeFileSync(fk, readFileSync(ap, "utf8").replace(noBound, "").replace(/^Amended:.*\n/m, ""));
				ta("✗ a plain --seal refuses to re-stamp Bound: after both Bound: and the Amended log were deleted", ["--seal", "--body-file", fk], /^INTENT: invalid — the sealed region has no Bound: line.*--reseal/, 1);
				ta("--seal with the person's override re-stamps Bound: over it", ["--seal", "--reseal", "--body-file", fk], /^SEALED: /, 0);
				writeFileSync(fk, readFileSync(ap, "utf8"));
				ta("a plain --seal still accepts a region whose Door and Amended log match Bound:", ["--seal", "--body-file", fk], /^SEALED: /, 0);
				// The atelier limit holds only if --max-door is passed whenever the repo configures one.
				mkdirSync(join(dir, ".agents", "aw"), { recursive: true });
				writeFileSync(join(dir, ".agents", "aw", "atelier.yml"), "stages:\n  build:\n    amend: off\n");
				fresh();
				ta("✗ --amend without --max-door is refused where atelier.yml exists", ["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--body-file", ap], /^INTENT: invalid — pass --max-door/, 1);
				ta("--amend with --max-door passes where atelier.yml exists", ["--amend", "AC-1", "--command", "grep -q x b", "--reason", why, "--max-door", "two-way", "--body-file", ap], /^AMENDED: AC-1 /, 0);
				ta("✗ --publish still refuses a PR holding some other seal", ["--publish", "--pr", pr, "--body-file", ap], /the PR holds other sealed criteria/, 1, onPr(prWithOld.replace(oldSeal, "000000000000")));
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// A command that names this machine: refused when sealed or amended in, and replaced without a person when already sealed.
	{
		const dir = mkdtempSync(join(tmpdir(), "intent-local-"));
		try {
			const file = join(dir, "i.md");
			const home = "node /home/someone/.cache/skills/drift.mjs";
			const why = "the report refuses the sealed command, which names a path on this machine";
			const row = (n, command) => `- AC-${n} [lib:x]{x/**} X${n} works — proof: test \`${command}\``;
			const region = (rows, head = "Door: two-way — a revert undoes it") => `${OPEN}\nDone when: x.\n${head}\n${rows.join("\n")}\n${CLOSE}\n`;
			const unsealed = (command) => (writeFileSync(file, region([row(1, command)])), ["--seal", "--body-file", file]);
			// A region as an older seal wrote it, which --seal can no longer produce.
			const legacy = (commands, door = "one-way:irreversible — drops a table") => {
				const rows = commands.map((c, i) => row(i + 1, c));
				const sealed = sealOf(parseIntent(region(rows, `Door: ${door}`)));
				const text = region(rows, `Sealed: ${sealed}\nBound: ${boundOf({ sealed, door: door.split(" ")[0], amended: [] })}\nDoor: ${door}`);
				writeFileSync(file, text);
				return { text, sealed };
			};
			const ta = (n, argv, want, code, opts) => t(n, argv, want, code, { cwd: dir, ...opts });
			const amend = (id, ...extra) => ["--amend", id, "--command", "grep -q x b", "--reason", why, "--body-file", file, ...extra];
			const quiet = (argv) => run(argv, { cwd: dir });

			ta("local path: --seal refuses a command under a home directory", unsealed(home), /^INTENT: invalid — AC-1: its command holds a path from this machine/, 1);
			ta("local path: --seal refuses a draft under .agent/", unsealed("node x.mjs --draft .agent/feat/rollback.md"), /^INTENT: invalid — AC-1: its command holds a path/, 1);
			ta("local path: a portable command seals", unsealed('node "$DOCS_DIR/scripts/drift.mjs" && test -d "$HOME"'), /^SEALED: /, 0);
			const { text } = legacy([home]);
			writeFileSync(file, text.replace(CLOSE, `${row(2, "true")}\n${CLOSE}`));
			ta("local path: a row sealed earlier still allows a new row", ["--seal", "--body-file", file], /^SEALED: /, 0);
			writeFileSync(file, text.replace(CLOSE, `${row(2, "cat /tmp/out.txt")}\n${CLOSE}`));
			ta("an appended row with a machine path is refused", ["--seal", "--body-file", file], /^INTENT: invalid — AC-2: its command holds a path/, 1);
			legacy(["true"], "two-way — a revert undoes it");
			ta("a regex escape after a capital letter is not a Windows path", unsealed('grep -qE "DRIFT:\\s+ok" out.txt'), /^SEALED: /, 0);
			ta("a Windows path is still refused", unsealed("node C:\\Users\\me\\x.js"), /its command holds a path/, 1);
			legacy(["true"], "two-way — a revert undoes it");
			ta("local path: --amend refuses a new command that holds one", ["--amend", "AC-1", "--command", home, "--reason", why, "--body-file", file], /the new command still holds a path from this machine/, 1);

			legacy([home, home, home]);
			ta("repair: a machine path is replaced at an irreversible door", amend("AC-1"), /^AMENDED: AC-1 /, 0);
			quiet(amend("AC-2"));
			ta("repair: a third replacement is not capped", amend("AC-3"), /^AMENDED: AC-3 /, 0);
			legacy([home], "two-way — a revert undoes it");
			quiet(amend("AC-1"));
			ta("repair: the repaired row still has its one judged amendment", ["--amend", "AC-1", "--statement", "X1 works for b", "--reason", why, "--body-file", file], /^AMENDED: AC-1 /, 0);
			legacy([home]);
			ta("repair: a changed statement is not a repair", amend("AC-1", "--statement", "X1 mostly works"), /Door is one-way:irreversible, past what this run may amend/, 1);
			legacy([home], "two-way — a revert undoes it");
			ta("✗ a machine-path row is not reworded while its command is replaced, which would escape the limits", amend("AC-1", "--statement", "X1 mostly works"), /replace its command alone first/, 1);
			legacy([home]);
			ta("repair: --max-door off still refuses", amend("AC-1", "--max-door", "off"), /past what this run may amend \(off\)/, 1);
			legacy([home]);
			quiet(amend("AC-1"));
			writeFileSync(file, readFileSync(file, "utf8").replace(" (repair)", ""));
			ta("✗ dropping the (repair) marker from a log line fails --check", ["--check", "--body-file", file], /the Door or the Amended log changed after sealing/, 1);
			const before = legacy([home]).text;
			quiet(amend("AC-1"));
			ta("repair: --publish writes the repaired region over the old seal", ["--publish", "--pr", "https://github.com/a/b/pull/1", "--body-file", file], /^PUBLISHED: 1 criteria/, 0, { readPr: () => before, writePr: () => {} });

			writeFileSync(file, region([row(1, 'test -f "$ATELIER_DIR/scripts/atelier.mjs" && test -f "$DOCS_DIR/scripts/drift.mjs"')]));
			quiet(["--seal", "--after-build", "--body-file", file]);
			ta("a test command gets ATELIER_DIR and DOCS_DIR", ["--run", "--head", "a1b2c3d", "--body-file", file], /AC-1 pass/, 0, { exec: undefined });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	{
		const dir = mkdtempSync(join(tmpdir(), "intent-door-"));
		try {
			const d = (door) => {
				const f = join(dir, `${Math.random().toString(36).slice(2)}.md`);
				writeFileSync(f, `<!-- intent:v1 -->\nDone when: x.\n${door}\n- AC-1 [lib:x]{x/**} X works — proof: test \`true\`\n<!-- /intent -->\n`);
				return f;
			};
			t("✗ --seal refuses a region with no Door line", ["--seal", "--body-file", d("")], /missing Door: line/, 1);
			t("a one-way door with a tier seals and --check names it", ["--seal", "--body-file", d("Door: one-way:irreversible — drops the views table")], /^SEALED: /, 0);
			t("--check prints the door", ["--check", "--body-file", d("Door: one-way:outward — sends email")], /· door: one-way:outward$/, 0);
			t("✗ a door with no reason is invalid", ["--check", "--body-file", d("Door: two-way")], /Door: must be two-way or one-way/, 1);
			t("✗ an unknown tier is invalid", ["--check", "--body-file", d("Door: one-way:maybe — x")], /Door: must be/, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	t("an empty --since is a usage error", ["--affected", "--since", "", ...owned], /needs --since/, 2);
	t("unowned changed file widens to all", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "docs/unrelated.md"], "AFFECTED: all — docs/unrelated.md is owned by no criterion", 0);
	t("lockfile change widens to all", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "pnpm-lock.yaml"], "AFFECTED: all — shared file pnpm-lock.yaml changed", 0);
	t("nested package.json widens to all", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/package.json"], /^AFFECTED: all — shared file apps\/api\/package\.json/, 0);
	t("--shared adds a glob", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/sso/enable.ts", "--shared", "apps/api/**"], /^AFFECTED: all — shared/, 0);
	t("an owned change lists only its criterion", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/sso/enable.ts"], "AFFECTED: AC-2 — AC-2 apps/api/sso/enable.ts changed", 0);
	t("--failed adds a criterion whose files did not change", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/sso/enable.ts", "--failed", "AC-3"], "AFFECTED: AC-2,AC-3 — AC-2 apps/api/sso/enable.ts changed; AC-3 failed", 0);
	t("--failed naming an unknown id is a usage error", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/api/sso/enable.ts", "--failed", "AC-9"], /AC-9, which is not in the intent region/, 2);
	t("one file owned by two criteria re-proves both", ["--affected", "--since", "aaaaaaa", ...owned, "--changed-file", "apps/web/settings/sso/copy.ts"], /^AFFECTED: AC-1,AC-4 — /, 0);
	t("a criterion with no owned files widens to all", ["--affected", "--since", "aaaaaaa", "--body-file", f("valid.md"), "--changed-file", "apps/api/sso/enable.ts"], /^AFFECTED: all — AC-\d has no owned files$/, 0);
	{
		const r = affected({ criteria: parseIntent(readFileSync(f("owned.md"), "utf8")).criteria, changed: [] });
		const ok = !r.all && r.ids.length === 0 && r.reason === "no criterion's files changed";
		if (!ok) failed++;
		console.log(`${ok ? "PASS" : "FAIL"}: no change and no failure re-proves nothing`);
	}
	t("no mode is a usage error", ["--body-file", f("valid.md")], /exactly one/, 2);
	t("--proven is gone: the verify report decides proof", ["--proven", "--head", "aaaaaaa", ...owned], /exactly one/, 2);
	t("unreadable body is an IO error", ["--check", "--body-file", f("missing.md")], /cannot read the body/, 2);
	t("--pr reads through gh", ["--check", "--pr", "https://github.com/a/b/pull/1"], /^INTENT: ok — 3/, 0, { readPr: () => readFileSync(f("valid.md"), "utf8") });

	// Changed files from git: a real repository, with signing off (inherited config breaks commits).
	const dir = mkdtempSync(join(tmpdir(), "intent-"));
	try {
		const g = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
		g("init", "-q");
		writeFileSync(join(dir, "a.txt"), "1");
		execFileSync("mkdir", ["-p", join(dir, "apps/web/settings/sso")]);
		writeFileSync(join(dir, "apps/web/settings/sso/Toggle.tsx"), "x");
		g("add", ".");
		g("commit", "-qm", "base");
		const base = g("rev-parse", "HEAD");
		execFileSync("mkdir", ["-p", join(dir, "apps/api/sso")]);
		writeFileSync(join(dir, "apps/api/sso/enable.ts"), "x");
		g("add", ".");
		g("commit", "-qm", "change");
		const head = g("rev-parse", "HEAD");
		t("git diff supplies the changed files", ["--affected", "--since", base, "--head", head, ...owned], "AFFECTED: AC-2 — AC-2 apps/api/sso/enable.ts changed", 0, { cwd: dir });
		// The file moves into another criterion's folder: without --no-renames only the new path is listed,
		// so AC-1, which owned the old path, would not be proven again.
		const moveBody = join(dir, "move.md");
		writeFileSync(moveBody, `<!-- intent:v1 -->\nDone when: x.\n- AC-1 [ui:/a]{apps/web/**} A — proof: ui\n- AC-2 [lib:b]{lib/**} B — proof: test\n<!-- /intent -->\n`);
		execFileSync("mkdir", ["-p", join(dir, "lib")]);
		g("mv", "apps/web/settings/sso/Toggle.tsx", "lib/Toggle.tsx");
		g("commit", "-qm", "move");
		const moved = g("rev-parse", "HEAD");
		t("a moved file re-proves the criterion that owned its old path", ["--affected", "--since", head, "--head", moved, "--body-file", moveBody], "AFFECTED: AC-1,AC-2 — AC-1 apps/web/settings/sso/Toggle.tsx changed; AC-2 lib/Toggle.tsx changed", 0, { cwd: dir });
		t("a bad sha is a git error", ["--affected", "--since", "deadbeef", ...owned], /git diff failed/, 2, { cwd: dir });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	console.log(failed ? `${failed} failed` : "intent self-test: all passed");
	return failed ? 1 : 0;
}

// Compare real paths: the skill is usually run through a ~/.claude/skills symlink.
const isMain = () => {
	try {
		return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
	} catch {
		return false;
	}
};
if (isMain()) {
	if (process.argv.includes("--self-test")) process.exit(selfTest());
	const r = run(process.argv.slice(2));
	if (r.out) console.log(r.out);
	if (r.err) console.error(r.err);
	process.exit(r.code);
}
