#!/usr/bin/env node
// handback.mjs — the Build stage's hand-back, `.agent/<branch>/handback.json`, whatever adapter built the PR.
// Atelier judges this file, never a specific builder: a PR, its head, the evidence each required companion left,
// and what did not run. The aw adapter converts aw's `AW RUN COMPLETE` block; every other builder (session,
// skill:<name>, command:<cmd>) writes it from the evidence it names.
//
//   node handback.mjs --write --adapter aw --aw-file <aw.txt> --pr <url> --head <sha> [--out <path>]
//   node handback.mjs --write --adapter <session|skill:x|command:x> --pr <url> --head <sha> --tier <Micro|Lite|Full>
//                     [--evidence <kind>=<ref> …] [--degraded "<item>" …] [--out <path>]
//   node handback.mjs --check --file <path> [--pr <url>] [--head <sha>] [--accept-skip a,b]
//        HANDBACK: ok — <adapter>, <tier>, evidence <kinds>
//        HANDBACK: hold — skipped: <kinds>          (exit 3: required evidence missing, not accepted by the user)
//        HANDBACK: invalid — <problem>              (exit 1)
//   node handback.mjs --self-test
//
// Exit 0 ok, 1 invalid, 3 hold, 2 usage or IO error. Stdlib only.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { companionDecision, isMain, makeTester, parseArgs, parseDegraded, requiredCompanions } from "./lib.mjs";

export const EVIDENCE_KINDS = ["review", "pr", "quality", "proof"];
// Each evidence kind stands for one companion the aw adapter already requires; the names stay aw's so a
// hand-back from either adapter reads the same in the Build record and the companions telemetry.
export const KIND_OF = { "review-loop": "review", "create-pr": "pr", "quality-pass": "quality", "aw-verify": "proof" };
const TIERS = ["Micro", "Lite", "Full"];
const SHA = /^[0-9a-f]{7,40}$/i;
const PR_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/;

// The evidence kinds a Build at this tier must carry: the companions requiredCompanions() names, as kinds.
export const requiredEvidence = (tier) => requiredCompanions({ tier }).map((c) => KIND_OF[c]);

// aw's block → hand-back. Every required companion aw did not name as skipped counts as evidence from aw.
export function fromAw(text, { pr, head }) {
	const d = parseDegraded(text);
	if (!String(text ?? "").includes("AW RUN COMPLETE")) throw new Error("no AW RUN COMPLETE block in the aw file");
	if (!d.found) throw new Error("aw's block has no Degraded: line, so it cannot say what ran");
	const tier = d.tier ?? "Full";
	const skipped = new Set(d.skipped.map((c) => KIND_OF[c]));
	const evidence = requiredEvidence(tier).filter((k) => !skipped.has(k)).map((kind) => ({ kind, ref: "aw: AW RUN COMPLETE" }));
	return { v: 1, adapter: "aw", tier, pr, head, evidence, degraded: d.items, aw: text.slice(text.lastIndexOf("AW RUN COMPLETE")).trim() };
}

export function fromSession({ adapter, pr, head, tier, evidence = [], degraded = [] }) {
	const ev = evidence.map((e) => {
		const at = e.indexOf("=");
		if (at < 1 || !e.slice(at + 1).trim()) throw new Error(`--evidence takes <kind>=<ref>, got ${JSON.stringify(e)}`);
		return { kind: e.slice(0, at).trim(), ref: e.slice(at + 1).trim() };
	});
	return { v: 1, adapter, tier, pr, head, evidence: ev, degraded };
}

// Shape problems, in reading order; [] means the file is a hand-back.
export function shapeProblems(h, { pr = null, head = null } = {}) {
	const p = [];
	if (!h || typeof h !== "object") return ["not a JSON object"];
	if (h.v !== 1) p.push(`v must be 1, got ${JSON.stringify(h.v)}`);
	if (!/^(aw|session|skill:[A-Za-z0-9._-]+|command:\S.*)$/.test(h.adapter ?? "")) p.push(`unknown adapter ${JSON.stringify(h.adapter)}`);
	if (!TIERS.includes(h.tier)) p.push(`tier must be one of ${TIERS.join("|")}, got ${JSON.stringify(h.tier)}`);
	if (!PR_URL.test(h.pr ?? "")) p.push(`pr must be a PR URL, got ${JSON.stringify(h.pr)}`);
	else if (pr && h.pr.toLowerCase() !== String(pr).toLowerCase()) p.push(`hand-back is for ${h.pr}, not ${pr}`);
	if (!SHA.test(h.head ?? "")) p.push(`head must be a 7–40 hex sha, got ${JSON.stringify(h.head)}`);
	else if (head && !(h.head.startsWith(head) || String(head).startsWith(h.head))) p.push(`hand-back is for head ${h.head.slice(0, 7)}, not the PR head ${String(head).slice(0, 7)}: the builder pushed after writing it`);
	if (!Array.isArray(h.evidence)) p.push("evidence must be a list");
	else for (const e of h.evidence) {
		if (!EVIDENCE_KINDS.includes(e?.kind)) p.push(`unknown evidence kind ${JSON.stringify(e?.kind)} (${EVIDENCE_KINDS.join("|")})`);
		if (!e?.ref || typeof e.ref !== "string") p.push(`evidence ${e?.kind} has no ref`);
	}
	if (!Array.isArray(h.degraded)) p.push("degraded must be a list");
	if (h.adapter === "aw" && !String(h.aw ?? "").includes("AW RUN COMPLETE")) p.push("an aw hand-back keeps aw's block in aw");
	return p;
}

// The companions decision over a hand-back: the aw adapter keeps companionDecision() verbatim (aw's own
// review deferral and alias rules), every other adapter needs one evidence item per required kind.
export function decide(h, { accept = [], deferredReview = false, pr = null, head = null } = {}) {
	const problems = shapeProblems(h, { pr, head });
	if (problems.length) return { decision: "invalid", reason: problems[0], missing: [], accepted: [] };
	if (h.adapter === "aw") return companionDecision(h.aw, { accept, deferredReview });
	const have = new Set(h.evidence.map((e) => e.kind));
	const companion = (kind) => Object.keys(KIND_OF).find((c) => KIND_OF[c] === kind);
	const missing = requiredEvidence(h.tier).filter((k) => !have.has(k)).map(companion);
	const accepted = missing.filter((n) => accept.includes(n));
	const open = missing.filter((n) => !accept.includes(n));
	if (open.length) return { decision: "hold", reason: `skipped: ${open.join(", ")}`, missing: open, accepted };
	return { decision: "proceed", reason: accepted.length ? `accepted skip: ${accepted.join(", ")} (user)` : "", missing: [], accepted };
}

function selfTest() {
	const { t, done } = makeTester("handback");
	const PR = "https://github.com/o/r/pull/7";
	const H = "abc1234";
	const block = (deg, tier = "Full") => `noise\nAW RUN COMPLETE\n- Tier: ${tier}\n- Delivered: ${PR}\n- Degraded: ${deg}\n- Needs you: nothing\n`;

	const aw = fromAw(block("none"), { pr: PR, head: H });
	t("aw adapter: a clean Full block carries all four evidence kinds", aw.evidence.map((e) => e.kind).join() === "review,pr,quality,proof", JSON.stringify(aw.evidence));
	t("aw adapter: the shape is valid and keeps aw's block", shapeProblems(aw).length === 0 && aw.aw.startsWith("AW RUN COMPLETE"));
	const awSkip = fromAw(block("review-loop skipped (context budget)"), { pr: PR, head: H });
	t("aw adapter: a skipped review-loop drops review evidence", !awSkip.evidence.some((e) => e.kind === "review"));
	t("aw adapter: decide matches companionDecision verbatim", decide(awSkip).reason === companionDecision(block("review-loop skipped (context budget)")).reason && decide(awSkip).decision === "hold");
	t("aw adapter: a user --accept-skip proceeds", decide(awSkip, { accept: ["review-loop"] }).decision === "proceed");
	t("✗ aw adapter: a bare marker is refused", (() => { try { fromAw("AW RUN COMPLETE", { pr: PR, head: H }); return false; } catch (e) { return /no Degraded/.test(e.message); } })());

	const full = fromSession({ adapter: "session", pr: PR, head: H, tier: "Full", evidence: ["review=branch-reviewer findings.jsonl", "pr=create-pr", "quality=polish", "proof=verify report"] });
	t("session adapter: full evidence proceeds", decide(full).decision === "proceed");
	const thin = fromSession({ adapter: "session", pr: PR, head: H, tier: "Full", evidence: ["pr=gh pr create"] });
	t("✗ session adapter: missing review, quality and proof holds naming each companion", decide(thin).reason === "skipped: review-loop, quality-pass, aw-verify", decide(thin).reason);
	const micro = fromSession({ adapter: "skill:my-flow", pr: PR, head: H, tier: "Micro", evidence: ["review=x", "pr=y"] });
	t("skill adapter: Micro needs only review and pr", decide(micro).decision === "proceed");
	t("✗ a hand-back for another PR is invalid", decide(full, { pr: "https://github.com/o/r/pull/8" }).decision === "invalid");
	t("✗ an unknown evidence kind is invalid", shapeProblems({ ...full, evidence: [{ kind: "vibes", ref: "x" }] }).some((p) => /unknown evidence kind/.test(p)));
	t("✗ an aw hand-back without its block is invalid", shapeProblems({ ...aw, aw: "" }).some((p) => /keeps aw's block/.test(p)));
	t("✗ a hand-back for an older head is invalid", decide(full, { head: "fff9999" }).decision === "invalid" && decide(full, { head: "abc1234def" }).decision === "proceed");
	t("✗ a bad head is invalid", shapeProblems({ ...full, head: "HEAD" }).some((p) => /head must be/.test(p)));
	t("✗ --evidence without a ref is a usage error", (() => { try { fromSession({ adapter: "session", pr: PR, head: H, tier: "Full", evidence: ["review="] }); return false; } catch { return true; } })());
	return done();
}

function main() {
	const argv = process.argv.slice(2);
	const a = parseArgs(argv);
	if (a["self-test"]) process.exit(selfTest());
	// parseArgs keeps the last value of a repeated flag; --evidence and --degraded repeat.
	const repeated = (flag) => argv.flatMap((x, i) => (x === `--${flag}` && argv[i + 1] !== undefined ? [argv[i + 1]] : []));
	try {
		if (a.write) {
			const h = a.adapter === "aw"
				? fromAw(readFileSync(a["aw-file"], "utf8"), { pr: a.pr, head: a.head })
				: fromSession({ adapter: a.adapter, pr: a.pr, head: a.head, tier: a.tier, evidence: repeated("evidence"), degraded: repeated("degraded") });
			const problems = shapeProblems(h);
			if (problems.length) throw new Error(problems.join("; "));
			const out = typeof a.out === "string" ? a.out : "handback.json";
			mkdirSync(dirname(out), { recursive: true });
			writeFileSync(out, `${JSON.stringify(h, null, 2)}\n`, "utf8");
			console.log(`HANDBACK: wrote ${out} — ${h.adapter}, ${h.tier}, evidence ${h.evidence.map((e) => e.kind).join(",") || "none"}`);
			return;
		}
		if (a.check) {
			const h = JSON.parse(readFileSync(a.file, "utf8"));
			const accept = typeof a["accept-skip"] === "string" ? a["accept-skip"].split(",").map((s) => s.trim()) : [];
			const d = decide(h, { accept, pr: typeof a.pr === "string" ? a.pr : null, head: typeof a.head === "string" ? a.head : null, deferredReview: !!a["deferred-review"] });
			if (d.decision === "invalid") {
				console.log(`HANDBACK: invalid — ${d.reason}`);
				process.exit(1);
			}
			if (d.decision === "hold") {
				console.log(`HANDBACK: hold — ${d.reason}`);
				process.exit(3);
			}
			console.log(`HANDBACK: ok — ${h.adapter}, ${h.tier}, evidence ${h.evidence.map((e) => e.kind).join(",") || "none"}${d.reason ? `; ${d.reason}` : ""}`);
			return;
		}
		throw new Error("pass --write, --check, or --self-test");
	} catch (e) {
		console.error(`handback.mjs: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) main();
