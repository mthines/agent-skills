#!/usr/bin/env node
// state.mjs — atelier's stage machine, stored in one sticky PR comment (rules/state.md).
//
// The comment starts with `<!-- atelier:v1 -->`, shows the status card (card.mjs) and a readable summary,
// and carries the machine state on one hidden line `<!-- atelier:v1:state {json} -->`.
//
//   node state.mjs --init   --pr <url>                        prints the placeholder comment body (no stage recorded yet):
//                                                              upsert this right after the PR opens, before Build's checklist,
//                                                              so the comment never goes up for the first time late (adherence
//                                                              fix plan § 4)
//   node state.mjs --next   --head <sha> [--body-file <f>] [--retry]
//                                                          prints the stage to run: build|ready|merge|stop, or `escalated`
//                                                          when the same hold was recorded twice on --head (it does not run a
//                                                          third time); --retry, the user's word only, returns the stage again
//   node state.mjs --record --stage <s> --decision <d> --head <sha> [--reason <r>] [--pr <n>] [--body-file <f>]
//                  [--kind <kind>]                         a `hold` names what it waits on (HOLD_KINDS; rules/state.md § Hold
//                                                          kinds); a reason that is a script's own line decides the kind itself,
//                                                          and any other hold without --kind is refused (exit 2)
//                  --stage merge --decision ask            the gate and the approval passed and the repo or the run asked to
//                                                          stop before the merge (approval-wait.mjs printed `APPROVAL_WAIT: ask`)
//                  --stage deliver records Deliver's result for the comment only; --next never reads it
//                  [--ci-file <f>] [--preflight <line>]    prints the re-rendered comment body; Ready `proceed`
//                                                          needs --ci-file: prepare's ci-ran.mjs output, green at --head,
//                  [--threads-file <f>]                    and --threads-file: prepare's threads.mjs output, clear at --head;
//                                                          --preflight stores preflight.mjs's `PREFLIGHT:` line once;
//                  [--aw-file <f>]                          Build `proceed` needs this: `aw`'s own hand-back (the text holding
//                                                          `AW RUN COMPLETE`), proof the stage was actually delegated with
//                                                          `Skill("aw", …)`; refused without it (exit 2) — a change implemented
//                                                          directly and then hand-recorded `proceed` is not a completed Build
//                                                          (SKILL.md § After Build returns, § Hard rules)
//                  [--handback-file <f>]                    or handback.mjs's handback.json, from the builder adapters.build
//                                                          names (config.mjs --adapters); a hand-back from another
//                                                          builder is refused. Also taken by --companions and --checkpoint.
//                                                          Ready `proceed` live-checks the PR's own verify report — never a flag,
//                                                          never a file the caller passes: with --pr (required, not --backfill),
//                                                          this script itself fetches the PR body and comments (gh) and runs the
//                                                          same proof check merge-gate.mjs's gate() runs, refusing (exit 2) until
//                                                          `verify-comment.mjs --pr <pr> --check --proven` would print "report
//                                                          complete" — skipped only when the repo never configured aw-verify
//                                                          (no `.agents/aw/environments.yml`, unless `merge.yml` sets
//                                                          `stage_requirements.proof: always`), the same read Build's own gate
//                                                          and merge-gate.mjs use (rules/merge-gate.md § Proof)
//                  [--memory "lessons_used=2"]   memory counts for the run's trace
// --next, --companions, and --record also mark the run's telemetry (telemetry.mjs): the stage that opens,
// the companions check, and the decision; a decision that ends the run exports it. Telemetry writes go
// to the ledger and stderr only, never to stdout, and never change the exit code.
// A --pr on --next or --companions (a URL, or a number resolved against the run's repo) sets the run's PR facts.
//   node state.mjs --companions --aw-file <f> [--accept-skip a,b]
//                                                          prints `COMPANIONS: proceed|hold — <reason>` for aw's hand-back
//   node state.mjs --checkpoint --pr <url> --step <companions|sentinel|early-gate> --head <sha> [--aw-file <f> | --handback-file <f>] [--result "<line>"]
//                                                          marks one after-Build checklist step done (companions stores the hand-back it got)
//   node state.mjs --resume-step --pr <url> --head <sha> [--aw-out <f>] [--handback-out <f>]   (each restores only its own kind)
//                                                          prints `RESUME: none|companions|sentinel|early-gate|record`, the first
//                                                          step not done (sentinel and early-gate count only on --head); --aw-out
//                                                          writes the stored hand-back. Checkpoints live beside the telemetry ledger.
//   --record … --backfill                                  marks the entry `backfilled`: written after the fact, shown as
//                                                          "reconstructed after the fact", never read by the merge gate as
//                                                          a live Ready record, and kept out of the run's telemetry
//   --record … --no-ci                                     Ready `proceed` on ci-ran's "no checks reported" in a repo with no
//                                                          CI workflow (preflight.mjs repoHasCi on cwd or --repo-dir); refused otherwise
//   node state.mjs --human-verified --by "<who>" --head <sha> [--note "<what you checked>"] [--body-file <f>]
//                                                          records that a person looked at this change directly (never an
//                                                          agent, a bot approval, or an inferred "nobody objected"): prints
//                                                          the re-rendered comment with the signal stored at the top level
//                                                          of the state, so merge-gate.mjs can read it off the PR
//                  --human-verified --clear                 removes a recorded signal (the diff moved on, or it was a mistake)
//                                                          (rules/flag-policy.md § Human-verified)
//   node state.mjs --parse  [--body-file <f>]               prints the state JSON, or null
//   node state.mjs --needs-you --kind <hold kind>   prints `NEEDS_YOU: decide|approve|fix-env|review|none`
//   node state.mjs --fetch  --pr <url|n>                    prints the existing comment body via gh (empty when none)
//   node state.mjs --upsert --pr <url|n> --body-file <f>    edits the sticky comment in place, or creates it (gh)
// --fetch/--upsert take owner/repo from a PR URL; with a bare number they use cwd's `origin`,
// so run them from the target repo's checkout or pass the URL.
//   node state.mjs --self-test
// --body-file defaults to stdin; an empty body or a missing file means no state yet.
// Exit: 0 ok, 2 error.

import { requireReviewedSnapshot } from "./ready-reviews.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { gateJsonFrom, loadLayered, readRepoConfig, resolveAdapters } from "./config.mjs";
import { ENDINGS, STAGE_TITLE, altText, cardKey, isHandoff, outcomeOf, outcomes, verdict } from "./card.mjs";
import { decide as handbackDecision, shapeProblems } from "./handback.mjs";
import { companionDecision, fingerprint, isMain, makeTester, NEEDS_YOU_TYPES, needsYou, parseArgs, parseDegraded, requiredCompanions } from "./lib.mjs";
import { diffStats, gate, isNoCiEvidence, proofCheck, proofRequired, repoSurface, userVisible } from "./merge-gate.mjs";
import { repoHasCi, repoMatchesPr } from "./preflight.mjs";
import { journalPath, markBuilt, markHandedIn, provenance as journalProvenance, readJournal } from "./journal.mjs";
import { markCheckpoint, markCompanions, markDecision, markEscalated, markFriction, markNext, markWake, parseMemory, resolveRunDir } from "./telemetry.mjs";
import { reconcileManualChecks } from "../../../testing/aw-verify/scripts/manual-checks.mjs";

export const MARKER = "<!-- atelier:v1 -->";
const STATE_RE = /<!-- atelier:v1:state (\{.*?\}) -->/s;
export const STAGES = ["build", "ready", "merge"];
// Deliver is recorded for the comment only: the stage machine (`next`) stops at the merge.
export const RECORDABLE = [...STAGES, "deliver"];
// The pre-rendered cards (render-cards.mjs). Pinned to main so an old comment keeps resolving.
export const ASSET_BASE = "https://raw.githubusercontent.com/mthines/agent-skills/main/skills/workflow/atelier/assets";
export const DECISIONS = ["proceed", "skipped", "refuse", "hold", "failed", "ask"];
const DONE = new Set(["proceed", "skipped"]);

// Every hold says what it waits on (rules/state.md § Hold kinds): one closed list for the record, the comment,
// and telemetry, so "CI is still running" never reads like "a person has to decide".
export const HOLD_KINDS = ["waiting-ci", "ci-red", "waiting-approval", "waiting-pipeline", "waiting-check", "policy", "needs-review", "needs-decision", "blocked-env", "user-requested", "abandoned"];
const KIND_INFO = {
	"waiting-ci": { what: "CI is still running", then: "Nothing to fix. Re-run once CI has finished:" },
	"ci-red": { what: "CI was red when atelier last read it, a snapshot of one commit and not a verdict on the change", then: "Fix CI or re-run its failed jobs; this thread resumes itself once CI finishes. Or re-run:" },
	"waiting-approval": { what: "an approval check is still running", then: "Nothing to fix. Re-run once the approval check has finished:" },
	"waiting-pipeline": { what: "a pipeline, a fix, or a rollout is still running", then: "Nothing to fix. Re-run once it has finished:" },
	"waiting-check": { what: "a repo check (atelier.yml checks:) is waiting", then: "Nothing to fix. Re-run once the check can decide:" },
	policy: { what: "a repo policy stops the run", then: "Wait until the policy lifts, or have its owner lift it, then re-run:" },
	"needs-review": { what: "a person has to review", then: "Review it, then re-run:" },
	"needs-decision": { what: "a person has to decide", then: "Decide, then re-run:" },
	"blocked-env": { what: "the environment blocks the run", then: "Fix the environment, then re-run:" },
	"user-requested": { what: "you asked for it", then: "When you are ready, re-run:" },
	// Written by atelier-guard when a session kept stopping with this stage unrun (plugins/atelier-guard § Stage runner).
	abandoned: { what: "the session stopped before this stage finished", then: "Resume the run:" },
};
export { NEEDS_YOU_TYPES, needsYou };
// A red CI line from ci-ran.mjs, ci-wait.mjs, the merge gate, or a stopped `ready.ci-red` loop (atelier.mjs next).
const CI_RED = /^(?:(?:CI_WAIT|CI): red|MERGE_GATE: refuse — CI:? red|NEEDS_YOU: decide — loop ready\.ci-red stopped)\b/;
// A hold that waits on a machine, or on the user's own word, is expected to repeat; every other kind escalates.
const NEVER_ESCALATES = new Set(["waiting-ci", "ci-red", "waiting-approval", "waiting-pipeline", "waiting-check", "user-requested"]);
/** How many times the same hold is recorded on one head before `--next` stops returning its stage. */
export const ESCALATE_AT = 2;
// A reason that is a script's own line, or one of the fixed prefixes the stage rules name, already says what the
// run waits on, so the caller never has to pick the kind for it (and cannot pick a different one).
const KIND_BY_REASON = [
	[/^(?:CI_WAIT|CI): pending\b/, "waiting-ci"],
	[/^abandoned:/, "abandoned"],
	// CI changes on its own (a re-run, a fix pushed by someone else), so red CI is a snapshot the run waits on.
	[CI_RED, "ci-red"],
	[/^CI not run: draft\b/, "user-requested"],
	[/^(?:CI_WAIT: not-run|CI: not-run|CI not run)\b/, "blocked-env"],
	[/^APPROVAL_WAIT: pending\b/, "waiting-approval"],
	[/^APPROVAL_WAIT: manual\b/, "needs-review"],
	[/^APPROVAL_WAIT: moved\b/, "needs-decision"],
	[/^MERGE_GATE: refuse — CI pending\b/, "waiting-ci"],
	[/^MERGE_GATE: refuse — CI not run\b/, "blocked-env"],
	[/^MERGE_GATE: refuse — a one-way change needs a person's approval\b/, "policy"],
	[/^MERGE_GATE: refuse\b/, "needs-decision"],
	[/^(?:PIPELINE: none|no pipeline run for)\b/, "needs-decision"],
	[/^revert needs a human\b/, "needs-decision"],
	[/^PIPELINE: (?:pending|cancelled)\b/, "waiting-pipeline"],
	[/^DEPLOY_STATUS: waiting\b/, "waiting-pipeline"],
	// A rollout parked at a `hold_after` step waits for a person's approve or override, not for a machine.
	[/^(?:VERIFY: hold — )?verifying — .*\bIN PROGRESS \(hold\)/, "needs-decision"],
	[/^(?:VERIFY: hold — )?verifying\b/, "waiting-pipeline"],
	[/^VERIFY: hold\b/, "needs-decision"],
	[/^(?:fix|revert) PR \S/, "waiting-pipeline"],
	[/^THREADS: open\b/, "needs-review"],
	[/^review:/, "needs-review"],
	[/^(?:COMPANIONS: hold — )?skipped:[^(]*\(blocked-env:/, "blocked-env"],
	[/^(?:COMPANIONS: hold — )?skipped:/, "needs-decision"],
	[/^intake:/, "needs-decision"],
	[/^EXTERNAL_REVIEW: pending\b/, "waiting-check"],
	[/^CHECKS: hold\b/, "waiting-check"],
	[/^CHECKS: human\b/, "needs-decision"],
	[/^proof: sign-in\b/, "blocked-env"],
	[/^PROOF: human\b/, "needs-review"],
	[/^PROOF: (?:incomplete|fail)\b/, "needs-decision"],
];

export function holdKindFromReason(reason) {
	const r = String(reason ?? "").trim();
	return KIND_BY_REASON.find(([re]) => re.test(r))?.[1] ?? null;
}

export function parse(body) {
	if (!body || !body.startsWith(MARKER)) return null;
	const m = body.match(STATE_RE);
	if (!m) return null;
	try {
		const s = JSON.parse(m[1]);
		return s?.v === 1 && s.stages ? s : null;
	} catch {
		return null;
	}
}

// Is a Ready `proceed` backed by CI that ran green on `head`? The evidence is ci-ran.mjs's JSON
// (prepare/scripts), stored on the entry; a proceed recorded without it (a legacy comment, a hand edit) is not.
// Two shas name the same commit when one is a prefix of the other (a 7-char short sha against a full one).
export const sameSha = (a, b) => !!a && !!b && (a === b || (Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a))));

// Review threads: threads.mjs's JSON, clear on the entry's head. Open threads mean prepare's
// implement-suggestion --resolve-all left work, or a reviewer posted after it ran.
export function threadsEvidenceOk(entry, head) {
	const th = entry?.threads;
	if (!th || th.state !== "clear" || !th.head) return false;
	return sameSha(th.head, entry.sha) && (!head || sameSha(th.head, head));
}

export function readyEvidenceOk(entry, head) {
	if (!threadsEvidenceOk(entry, head)) return false;
	const ci = entry?.ci;
	if (!ci || !ci.head) return false;
	// No CI in the repo: `--record --no-ci` stored ci-ran's "no checks reported" after checking the repo has no CI workflow.
	const green = ci.state === "green" && ci.ran === true;
	const noCi = ci.no_ci === true && isNoCiEvidence(ci);
	if (!green && !noCi) return false;
	return sameSha(ci.head, entry.sha) && (!head || sameSha(ci.head, head));
}

// Ready `proceed` is proof that the PR's own verify report holds, not a summary of tests the session ran in
// its own context (dash0hq/dash0#31402: the five AC's a session wrote itself never reached the PR, and Ready
// was recorded from CI+threads evidence alone — neither check asks whether the report a human reads on the
// PR exists at all). `not_required` records the same config read Build's completion already carries
// (merge-gate.mjs's proofRequired): a repo that never set aw-verify up is never asked for proof it has no
// way to give, so its Ready entries read `not_required` and this check passes them unconditionally.
export function proofEvidenceOk(entry, head) {
	const p = entry?.proof;
	if (!p) return false;
	if (p.state === "not_required") return true;
	if (p.state !== "complete" || !p.head) return false;
	return sameSha(p.head, entry.sha) && (!head || sameSha(p.head, head));
}

// The first stage that has not completed. Ready counts as done only with green CI, clear threads, and a
// complete (or not-required) verify report on the current head.
function firstOpen(state, head) {
	const st = state.stages;
	if (state.observedMerge) return "stop";
	if (st.merge && DONE.has(st.merge.decision)) return "stop";
	for (const stage of STAGES) {
		const e = st[stage];
		if (!e || !DONE.has(e.decision)) return stage;
		if (stage === "ready" && head && e.sha && !sameSha(e.sha, head)) return "ready";
		if (stage === "ready" && !readyEvidenceOk(e, head)) return "ready";
		if (stage === "ready" && !proofEvidenceOk(e, head)) return "ready";
	}
	return "stop";
}

// Has `stage`'s hold run out of tries on `head`? The same blocker recorded ESCALATE_AT times on the same head, with
// nothing in between that moved: running it again cannot end differently, so a person is the next step. A hold
// written before kinds existed carries none and never escalates.
export function escalated(state, stage, head) {
	const e = state?.stages?.[stage];
	if (!e || e.decision !== "hold" || !HOLD_KINDS.includes(e.kind) || NEVER_ESCALATES.has(e.kind)) return false;
	return (e.repeat ?? 1) >= ESCALATE_AT && sameSha(e.sha, head);
}

// `escalated` instead of the stage when its hold ran out of tries on this head; `retry` is the user's own word
// that the cause is gone (--retry), never the agent's.
export function next(state, head, { retry = false } = {}) {
	if (!state) return "build";
	const stage = firstOpen(state, head);
	return !retry && escalated(state, stage, head) ? "escalated" : stage;
}

// Build `proceed` is proof that `aw` ran, never a hand-authored record of work done directly: aw's own
// hand-back always carries this marker. A bare substring test alone is not that proof: it accepts a file
// holding only the marker with none of aw's real terminal-contract fields (Tier/Delivered/Degraded/Needs
// you), and it never checks that the hand-back names the same PR the caller is recording against — a
// well-formed block copied from an unrelated run would pass just as well. `parseDegraded` already parses
// the real shape (its own `found` flag is false for a bare marker with no `Degraded:` field), so this reuses
// it instead of restating a second regex; the PR check reuses this file's own `repoSlug`/`prNumber`, the
// same comparison `--pr`/`--fetch` already use for a bare number vs. a full URL.
export const AW_HANDBACK_MARKER = "AW RUN COMPLETE";
// The builder this run is configured with: the repo's adapters.build, else the person's builder (config.mjs).
async function configuredBuilder(repoDir) {
	const { config, provenance } = await loadLayered(repoDir);
	return resolveAdapters(config, { provenance }).build.value;
}
// The hand-back's own named PR: the multi-line form's `- Delivered: <url>` line, or the collapsed
// one-line Micro/Lite form's `PR <url>,`. Null when neither names an actual PR reference (a bare
// marker, already caught by the shape check below; or `aw`'s own documented `Delivered:` contract —
// `[PR URL | branch | artifact paths | nothing]` — naming a branch or artifact path instead of a PR,
// which samePr()'s repoSlug/prNumber would otherwise silently fall back to this checkout's own origin
// for, accepting a hand-back that never actually named this or any PR).
const PR_REF = /(?:\/pull\/\d+(?:\/\S*)?|^#?\d+$)/;
function handbackPr(text) {
	const found = text.match(/Delivered:\s*(\S+)/)?.[1] ?? text.match(/\bPR\s+(\S+?),/)?.[1] ?? null;
	return found && PR_REF.test(found) ? found : null;
}
function samePr(a, b) {
	try {
		return repoSlug(a).toLowerCase() === repoSlug(b).toLowerCase() && prNumber(a) === prNumber(b);
	} catch {
		return false;
	}
}
export function isAwHandback(text, pr = null) {
	if (typeof text !== "string" || !text.includes(AW_HANDBACK_MARKER)) return { ok: false, reason: "no AW RUN COMPLETE marker" };
	if (!parseDegraded(text).found) return { ok: false, reason: `no Degraded: field — not aw's real terminal-contract shape, only the bare "${AW_HANDBACK_MARKER}" text` };
	if (pr) {
		const named = handbackPr(text);
		if (!named) return { ok: false, reason: "no Delivered:/PR <url> field naming which PR this hand-back is for" };
		if (!samePr(named, pr)) return { ok: false, reason: `hand-back is for ${named}, not the PR being recorded (${pr})` };
	}
	return { ok: true, reason: null };
}

export const USER_SUPPLIED_SUFFIX = "(created after run start — user-supplied)";
const USER_SUPPLIED_FLAG = "**Flag:** ⚠️ Build skipped on a PR created after this run's journal started and handed in via `/atelier <pr-url>` — user-supplied code; aw's sentinel and early gate did not run on it.";

// aw's sealed criteria for a branch, in any listed worktree (cwd first): `.agent/<branch>/intent.md`. Pure — the
// caller passes `git worktree list --porcelain` text and an exists check — so a test drives it offline.
export function findAwPlan(porcelain, branch, exists = existsSync, cwd = null) {
	if (!branch) return null;
	const roots = [cwd, ...String(porcelain || "").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9).trim())].filter(Boolean);
	for (const root of roots) {
		const plan = join(root, ".agent", branch, "intent.md");
		if (exists(plan)) return plan;
	}
	return null;
}

export function record(state, { stage, decision, head, reason = "", pr = null, ci = null, threads = null, proof = null, preflight = null, earlyGate = null, noCi = false, backfill = false, aw = null, provenance = null, awPlan = null, kind = null, handback = null, buildAdapter = "aw", fromSession = false, journal = null, at = new Date().toISOString() }) {
	if (!RECORDABLE.includes(stage)) throw new Error(`unknown stage ${stage} (want ${RECORDABLE.join("|")})`);
	if (!DECISIONS.includes(decision)) throw new Error(`unknown decision ${decision} (want ${DECISIONS.join("|")})`);
	if (fromSession) {
		if (stage !== "build" || decision !== "skipped" || backfill || !pr || !head) throw new Error("--from-session records only Build skipped with --pr and --head; it never waives a later stage");
		const resuming = state?.pr === pr && state.stages?.build?.flag === "from-session";
		if ((!journal?.fromSession && !resuming) || (state?.pr && state.pr !== pr) || (journal?.handedIn && journal.handedIn !== pr) || journal?.builtPrs?.includes(pr)) throw new Error("session adoption needs preflight --from-session or this PR's recorded adoption and cannot adopt another PR or a PR this run built");
		if (state?.stages?.build && state.stages.build.flag !== "from-session") throw new Error("session adoption cannot overwrite an existing Build result; resume /atelier <pr-url>");
		reason = `adopted from session${reason ? `; ${reason}` : ""}`;
	}
	// Every recorded pair has a pre-rendered card (card.mjs ENDINGS); any other would link a missing image.
	if (!ENDINGS[stage].includes(outcomeOf(decision))) throw new Error(`${stage} cannot be ${decision} (want ${DECISIONS.filter((d) => ENDINGS[stage].includes(outcomeOf(d))).join("|")})`);
	if (stage === "deliver" && state?.stages?.merge?.decision !== "proceed") throw new Error("deliver needs a merge recorded proceed first");
	if (stage === "build" && !backfill) {
		if (earlyGate || (decision === "failed" && /^proof:/.test(reason)) || (decision === "refuse" && /^MERGE_GATE:/.test(reason))) {
			if (!earlyGate || earlyGate.early_gate?.pr !== pr || !head || !sameSha(earlyGate.early_gate?.head, head)) {
				throw Object.assign(new Error("Record a Build gate stop from the final merge-gate.mjs --pr <pr-url> --early output for this PR and exact head using --gate-file. Resume Build on a pass."), { frictionCode: "evidence_mismatch" });
			}
			if (earlyGate.decision !== "refuse") throw Object.assign(new Error("The early gate passed. Continue the Build checklist."), { frictionCode: "gate_passed" });
			if (decision === "failed" && earlyGate.refused_by === "proof" && Array.isArray(earlyGate.proof) && typeof earlyGate.proof[0] === "string" && earlyGate.proof[0].trim()) {
				reason = `proof: ${earlyGate.proof[0]}`;
			} else if (decision === "refuse" && ["contract", "rollback"].includes(earlyGate.refused_by) && earlyGate.reason) {
				reason = `MERGE_GATE: refuse — ${earlyGate.reason}`;
			} else throw Object.assign(new Error("Follow the current early gate's refused_by result: repair proof or contract through AW before recording a repeated refusal."), { frictionCode: "wrong_category" });
		}
	}
	// Closes the "existing PR" loophole (adherence fix plan § 3, cause 3): skipping Build with reason
	// "existing PR" bypasses aw's hand-back check entirely, and with it every after-Build step. `provenance`
	// is this run's own journal.mjs verdict (main() computes it, never guessed here) for the exact PR this
	// record names. BUILT_BY_THIS_RUN and CREATED_DURING_RUN refuse: the PR did not predate this run and is
	// not the one it was handed. HANDED_IN_AFTER_START (created after startedAt, but the PR preflight --pr
	// recorded as handed in) records, flagged user-supplied (references/design.md § Existing PRs). UNKNOWN
	// and NOT_THIS_RUN pass unflagged. `awPlan` is aw's brief for the PR's branch, found on disk by main():
	// on a PR created after the run started it means a session died inside Build, so either refuses.
	const existingPrSkip = stage === "build" && decision === "skipped" && !backfill && !fromSession && /existing pr/i.test(reason);
	if (existingPrSkip && awPlan && (provenance === "HANDED_IN_AFTER_START" || provenance === "CREATED_DURING_RUN")) {
		throw new Error(`Build cannot be skipped as "existing PR": aw left a brief for this branch at ${awPlan}, so this PR came out of aw's Build, finished or not. Run Skill("aw", "continue --defer-review-to-ready") once in that worktree (Ready runs the review): with the PR open it resumes at the first unfinished step (none, when aw already finished) and prints its AW RUN COMPLETE block; record Build proceed from that hand-back (rules/build.md § After Build returns step 1), never a skip.`);
	}
	if (existingPrSkip && provenance === "BUILT_BY_THIS_RUN") {
		throw new Error(`Build cannot be skipped as "existing PR": this run's own journal shows it built this exact PR — that is a completed Build, not a pre-existing one. Record Build proceed from aw's own hand-back (--aw-file), never skipped.`);
	}
	if (existingPrSkip && provenance === "CREATED_DURING_RUN") {
		throw new Error(`Build cannot be skipped as "existing PR": this run's own journal shows this PR was created after this run started — that is a completed Build, not a pre-existing one. Record Build proceed from aw's own hand-back (--aw-file), never skipped. No hand-back → end the run with this line under Needs you: "Needs you: if you opened <pr> yourself, run /atelier <pr-url> to hand it in". That is for the human; never re-run it on your own.`);
	}
	const userSupplied = existingPrSkip && provenance === "HANDED_IN_AFTER_START";
	if (userSupplied && !reason.includes(USER_SUPPLIED_SUFFIX)) reason = `${reason} ${USER_SUPPLIED_SUFFIX}`;
	// Records can't be skipped or done after the fact (adherence fix plan § 4): Ready needs Build done first,
	// Merge needs Ready done first — never from this run's own memory of having run the earlier stage, only
	// from what the comment itself already shows. `--backfill` is exempt: it exists exactly for writing a
	// stage the run did but never recorded, so by definition the earlier stage may not be in the comment either.
	if (!backfill && STAGES.includes(stage) && stage !== "build") {
		const prevStage = STAGES[STAGES.indexOf(stage) - 1];
		const prev = state?.stages?.[prevStage];
		if (!prev || !DONE.has(prev.decision)) {
			throw new Error(`cannot record ${stage} ${decision}: ${prevStage} has not been recorded done on this comment yet (got ${prev ? prev.decision : "nothing"}) — run node state.mjs --next first and do the stage it names, or --record --backfill if ${stage} already ran and only the record was skipped`);
		}
	}
	// A Build the session implemented by hand (reading the diff itself, editing files, running tests) and then
	// recorded proceed is not a completed Build: the stage is "delegate to aw", so proceed needs aw's own
	// hand-back text, matching its real shape and naming this exact PR — never a summary of what was done
	// directly (the dash0hq/dash0#31309 failure), and never a well-formed block copied from another run.
	// A hand-back file (handback.mjs) is the same proof for any adapter, but only from the builder this repo
	// configured: a session hand-back in a repo whose builder is aw is still a Build aw never ran.
	if (stage === "build" && decision === "proceed" && !backfill && handback) {
		const problems = shapeProblems(handback, { pr });
		if (problems.length) throw new Error(`Build proceed needs a valid hand-back for this exact PR: ${problems[0]} (handback.mjs --check --file <f> --pr <url>)`);
		if (handback.adapter !== buildAdapter) throw new Error(`Build proceed: the hand-back came from ${handback.adapter}, but this repo builds with ${buildAdapter} (config.mjs --adapters). Run Build through ${buildAdapter}, or change adapters.build in .agents/aw/atelier.yml.`);
		if (handback.adapter === "aw") aw = handback.aw;
	}
	if (stage === "build" && decision === "proceed" && !backfill && !(handback && handback.adapter !== "aw")) {
		const handback = isAwHandback(aw, pr);
		if (!handback.ok) {
			throw new Error(`Build proceed needs aw's own hand-back (--aw-file <path to its "${AW_HANDBACK_MARKER}" block>) for this exact PR: ${handback.reason}. Build delegates to Skill("aw", …) and records what aw returned, never a summary of work done directly. No block because aw stopped early? Resume it once with Skill("aw", "continue") in the branch's worktree and pass the block it prints; still no block → record Build failed. Implemented by hand? Run it through aw. Never record proceed without the block.`);
		}
	}
	// A hold names what it waits on, from the closed list: the reason's own script line decides it, else --kind.
	let holdKind = null;
	if (decision === "hold") {
		const inferred = holdKindFromReason(reason);
		const list = HOLD_KINDS.map((k) => `${k} (${KIND_INFO[k].what})`).join(", ");
		if (kind && !HOLD_KINDS.includes(kind)) throw new Error(`unknown hold kind "${kind}": a hold names one of ${list}`);
		if (kind && inferred && kind !== inferred) throw new Error(`hold kind "${kind}" contradicts the reason, which is a ${inferred} hold ("${String(reason).slice(0, 60)}"): drop --kind, or correct the reason. The kinds: ${list}`);
		holdKind = kind || inferred;
		if (!holdKind) throw new Error(`a hold needs a kind (--kind <kind>): the reason is not a script's own line, so say what the run waits on, one of ${list}. Nothing fits? Then the stage did not hold: record failed (it needs a fix) or refuse (the gate said no).`);
	} else if (kind) throw new Error(`--kind is for a hold; ${decision} takes none`);
	// Red CI is a snapshot of one commit that changes without atelier, never the stage's own failure or refusal.
	if ((decision === "failed" || decision === "refuse") && CI_RED.test(String(reason).trim())) {
		throw new Error(`red CI is not a ${decision} ${stage}: CI changes on its own, so record --decision hold with the same reason (kind ci-red) and subscribe this thread to CI on the head (rules/ready.md § Wake on CI instead of polling)`);
	}
	// The same hold again on the same head: counted, so `--next` can stop a third run (escalated()).
	const prior = state?.stages?.[stage];
	const repeated = holdKind && prior?.decision === "hold" && prior.kind === holdKind && sameSha(prior.sha, head)
		&& fingerprint(holdKind, prior.reason) === fingerprint(holdKind, reason);
	const repeat = repeated ? (prior.repeat ?? 1) + 1 : 1;
	const s = state ? structuredClone(state) : { v: 1, pr: null, stages: {} };
	if (!repeated || state.stage !== stage) delete s.wait;
	if (pr) s.pr = pr;
	if (preflight) s.preflight = preflight;
	const entry = { decision, at, sha: head || null, reason, ...(holdKind ? { kind: holdKind } : {}), ...(repeat > 1 ? { repeat } : {}), ...(backfill ? { backfilled: true } : {}), ...(userSupplied ? { flag: "user-supplied" } : {}) };
	if (fromSession || (stage === "build" && decision === "hold" && prior?.flag === "from-session")) entry.flag = "from-session";
	if (stage === "build" && decision === "proceed" && handback) entry.adapter = handback.adapter;
	if (ci) entry.ci = { state: ci.state, ran: ci.ran, head: ci.head, basis: ci.basis, ran_checks: (ci.ran_checks || []).slice(0, 5), reason: ci.reason, ...(noCi && isNoCiEvidence(ci) ? { no_ci: true } : {}) };
	if (threads) entry.threads = { state: threads.state, head: threads.head, count: threads.count ?? 0, reason: threads.reason };
	if (proof) entry.proof = { state: proof.required === false ? "not_required" : proof.problems?.length ? "incomplete" : "complete", head: proof.head ?? head ?? null, problems: (proof.problems || []).slice(0, 5) };
	// Open review threads are unfinished review: Ready `proceed` needs threads.mjs evidence that is clear on this head.
	if (stage === "ready" && decision === "proceed" && !threadsEvidenceOk(entry, head)) {
		const got = threads ? `THREADS: ${threads.state} at ${String(threads.head || "?").slice(0, 7)} — ${threads.reason}` : "no --threads-file";
		throw new Error(`Ready proceed needs THREADS: clear at ${String(head || "?").slice(0, 7)} (prepare's threads.mjs --pr <url> --head <sha> > threads.json; --threads-file threads.json): rerun Ready (review-loop → implement-suggestion --resolve-all), or record hold with Needs you: for a thread a human must answer; got ${got}`);
	}
	// Skipped CI proves nothing: Ready `proceed` is written only with ci-ran.mjs evidence that is green on this head.
	if (stage === "ready" && decision === "proceed" && !readyEvidenceOk(entry, head)) {
		const got = ci ? `CI: ${ci.state} at ${String(ci.head || "?").slice(0, 7)} — ${ci.reason}` : "no --ci-file";
		throw new Error(`Ready proceed needs green CI evidence at ${String(head || "?").slice(0, 7)} (prepare's ci-ran.mjs --pr <url> > ci.json; --ci-file ci.json), or --no-ci with "no checks reported" in a repo with no CI workflow; got ${got}`);
	}
	// A session's own test run is not the PR's verify report: Ready `proceed` is written only once state.mjs
	// has itself fetched the PR body and comments and run the same proof check merge-gate.mjs runs at Merge —
	// never from a flag the caller could pass or skip (dash0hq/dash0#31402: Ready was recorded from CI+threads
	// alone, and the PR sat with no published acceptance criteria and no aw-verify report until a human asked
	// why). A repo that never configured aw-verify (proofRequired() false) is exempt, same as Build's own rule.
	if (stage === "ready" && decision === "proceed" && !proofEvidenceOk(entry, head)) {
		const got = entry.proof ? `proof: ${entry.proof.state} at ${String(entry.proof.head || "?").slice(0, 7)}${entry.proof.problems?.length ? ` — ${entry.proof.problems[0]}` : ""}` : "no proof check ran";
		throw new Error(`Ready proceed needs the PR's verify report complete at ${String(head || "?").slice(0, 7)}: run atelier prove --run <pr> and, for a criterion that needs a running app, /aw-verify run <local|preview> <pr>, until \`verify-comment.mjs --pr <pr> --check --proven\` prints "report complete", then record again; got ${got}`);
	}
	s.stages[stage] = entry;
	// An earlier stage recorded again means something moved since a later stage held: that hold's count starts over.
	for (const later of RECORDABLE.slice(RECORDABLE.indexOf(stage) + 1)) if (s.stages[later]?.decision === "hold") s.stages[later].repeat = 0;
	s.stage = stage;
	s.refusal = decision === "refuse" ? reason : null;
	return s;
}

// The human-verified signal (rules/flag-policy.md § Human-verified): a person's explicit word that they
// looked at this change directly, so the merge gate's flag requirement does not apply. Stored at the top
// level of the state, like `preflight`, since it is not a stage outcome and outlives any one of them —
// recorded or cleared on its own, outside the stage machine `--record` drives.
export function recordHumanVerified(state, { by, head, note = "", at = new Date().toISOString() } = {}) {
	if (!by || !String(by).trim()) throw new Error("--human-verified needs --by \"<who verified this>\"");
	if (!head) throw new Error("--human-verified needs --head <sha>");
	const s = state ? structuredClone(state) : { v: 1, pr: null, stages: {} };
	s.human_verified = { by: String(by).trim(), sha: head, note: String(note || "").trim(), at };
	return s;
}

export function clearHumanVerified(state) {
	if (!state?.human_verified) throw new Error("no human-verified signal recorded on this PR to clear");
	const s = structuredClone(state);
	delete s.human_verified;
	return s;
}

export function recordRiskApproval(state, { by, head, pr, source, note, at = new Date().toISOString() } = {}) {
	for (const [key, value] of Object.entries({ by, head, pr, source, note })) {
		if (typeof value !== "string" || !value.trim()) throw new Error(`--approve-risk needs --${key}`);
	}
	if (!/^[a-f0-9]{40}$/.test(head)) throw new Error("--approve-risk needs the full commit SHA");
	if (state?.pr && state.pr !== pr) throw new Error("--approve-risk PR differs from the state PR");
	const s = state ? structuredClone(state) : { v: 1, pr, stages: {} };
	s.risk_approval = { by: by.trim(), sha: head, pr, source: source.trim(), note: note.trim(), at };
	if (s.stages.merge?.decision === "hold" && s.stages.merge.kind === "policy" && s.stages.merge.sha === head) s.stages.merge.repeat = 0;
	return s;
}

const ICON = { proceed: "✅", skipped: "⏭️", hold: "⏸️", failed: "❌", refuse: "⛔", ask: "✋" };
const WORD = { proceed: "done", skipped: "skipped", hold: "held", failed: "failed", refuse: "refused", ask: "waiting for your go" };
const STOPPED = new Set(["hold", "failed", "refuse"]);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const oneLine = (x) => String(x ?? "").replace(/\s*\n\s*/g, " ").trim();
const cell = (x) => oneLine(x).replace(/\|/g, "\\|");
const title = (stage) => STAGE_TITLE[stage] ?? stage[0].toUpperCase() + stage.slice(1);

// GitHub's <relative-time> shows a live "2 minutes ago"; the text inside is the fallback, built from
// UTC getters so the output is deterministic.
function when(iso) {
	const d = new Date(iso);
	if (!iso || Number.isNaN(d.getTime())) return "";
	const h = d.getUTCHours();
	const shown = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")}${h < 12 ? "am" : "pm"}`;
	return `<relative-time datetime="${d.toISOString()}">${shown}</relative-time>`;
}

// Where the footer's "Atelier" points: the skill's human guide.
export const README_URL = "https://github.com/mthines/agent-skills/blob/main/skills/workflow/atelier/README.md";

// GitHub alert type per outcome: red for a stop that failed or refused, amber for a hold.
const ALERT = { failed: "CAUTION", refuse: "CAUTION", hold: "WARNING" };
const STOP_WORD = { hold: "held", failed: "failed", refuse: "refused" };
const sentence = (x) => {
	const t = oneLine(x).replace(/[.;\s]+$/, "");
	return t && `${t}.`;
};
// A recorded reason holds one clause per problem, separated by `; ` (rules/state.md § Reasons).
// A script's machine line (`APPROVAL_WAIT: …`, `PIPELINE: …`) is one result whose parts also join on `; `: keep it whole.
const problems = (reason) => {
	const r = oneLine(reason);
	return (/^[A-Z][A-Z_]+: /.test(r) ? [r] : r.split(/;\s+/)).map(sentence).filter(Boolean);
};
// The command the reader copies: the PR's own URL when the state has it, so nothing needs filling in.
const rerun = ({ pr }) => {
	const ref = String(pr ?? "");
	if (/^https:\/\//.test(ref)) return `/atelier ${ref}`;
	return `/atelier ${ref ? `#${ref.replace(/^#/, "")}` : "<this PR>"}`;
};
const command = (state, flag = "") => ["```text", `${rerun(state)}${flag ? ` ${flag}` : ""}`, "```"];

// What already passed on the head the run stopped at, read off Verify's own evidence, so a reader sees at once
// whether the stop is about the change working or about something else. Evidence for another head is not named.
function passedLine(state, e) {
	const r = state.stages.ready;
	if (!["ready", "merge"].includes(state.stage) || !e?.sha || !r) return null;
	const here = (h) => sameSha(h, e.sha);
	// A check the repo does not have (no CI, no proof set up) is never named as passed, and never counts as open.
	const ci = r.ci && here(r.ci.head) ? (r.ci.no_ci === true ? "none" : r.ci.state === "green" && r.ci.ran === true ? "passed" : "open") : "open";
	const threads = r.threads?.state === "clear" && here(r.threads.head) ? "passed" : "open";
	const proof = r.proof?.state === "not_required" ? "none" : r.proof?.state === "complete" && here(r.proof.head) ? "passed" : "open";
	const passed = [ci === "passed" && "CI", threads === "passed" && "review threads", proof === "passed" && "proof"].filter(Boolean);
	if (!passed.length) return null;
	// A policy hold with nothing else open: the change is shown to work.
	const policy = e.decision === "hold" && e.kind === "policy";
	const only = policy && ![ci, threads, proof].includes("open") ? " Only a policy threshold is open." : "";
	return `Passed at \`${e.sha.slice(0, 7)}\`: ${passed.join(", ")}.${only}`;
}

// The block under the card, only when a human must act: one GitHub alert whose type is the stop,
// a bold line saying what to do, one problem per line, and the re-run command on its own line.
// A run that is moving on or done shows no box: the card already says so, and Run details holds the rest.
function actionBlock(state) {
	const e = state.stages[state.stage];
	if (!e) return null;
	const quote = (alert, body) => [`> [!${alert}]`, ...body.map((l) => (l ? `> ${l}` : ">"))].join("\n");
	const passed = passedLine(state, e);
	// Not a stop: the gate and the approval passed, and the repo or the run asked for a person's go before the merge.
	if (e.decision === "ask") return quote("NOTE", ["**Ready to merge, waiting for your go.**", "", `${passed ? `${passed} ` : ""}The merge gate passed.`, "", "To merge:", "", ...command(state, "--merge")]);
	if (!STOPPED.has(e.decision)) return null;
	const head = `${title(state.stage)} ${STOP_WORD[e.decision]}`;
	const list = problems(e.reason || state.refusal);
	const info = e.decision === "hold" ? KIND_INFO[e.kind] : null;
	// `--next` walks Build, Ready, and Merge only, so a Deliver hold never escalates and never says it did.
	const esc = STAGES.includes(state.stage) && escalated(state, state.stage, e.sha);
	// Red CI is read once at one commit: say which and when, and point at the checks that are live now.
	const checks = /^https:\/\//.test(String(state.pr ?? "")) ? `[the live checks](${String(state.pr).replace(/\/+$/, "")}/checks)` : "the PR's live checks";
	const ciSnapshot = e.decision === "hold" && e.kind === "ci-red" && e.sha && `CI was red at \`${e.sha.slice(0, 7)}\` when atelier read it (${when(e.at)}); ${checks} show what it is now.`;
	const context = [
		info && `\`${e.kind}\` hold: ${info.what}.`,
		ciSnapshot,
		passed,
		esc && `Held ${e.repeat} times on \`${e.sha.slice(0, 7)}\`, so atelier will not run this stage again by itself.`,
	].filter(Boolean).join(" ");
	const then = esc ? "Push a fix (a new commit resumes the run), or, once the cause is gone, re-run with `--retry`:" : info?.then ?? "Then re-run:";
	const cmd = command(state, esc ? "--retry" : "");
	if (isHandoff(e)) return quote("NOTE", [
		`**${title(state.stage)} needs your input.**`, "",
		...list.map((p) => `- [ ] Confirm the next step: ${p}`), "",
		...(context ? [context, ""] : []),
		"This pauses automation. It does not establish that the code is broken or that the merge gate has passed.",
		"Checkboxes record manual follow-up only; approval and verification still use their existing checks.", "",
		then, "", ...cmd,
	]);
	const body = list.length > 1
		? [`**${head}: ${info ? `${list.length} things are open.` : `fix ${list.length} things, then re-run.`}**`, "", ...list.map((p, i) => `${i + 1}. ${p}`), "", ...(context ? [context, ""] : []), ...(info || esc ? [then, ""] : []), ...cmd]
		: [`**${head}${list.length ? `: ${list[0].slice(0, -1)}` : ""}.**`, "", ...(context ? [context, ""] : []), then, "", ...cmd];
	return quote(ALERT[e.decision], body);
}

// One line for Run details on a run that is not stopped: what happens next, or that it is done.
function statusLine(state) {
	const e = state.stages[state.stage];
	if (e && (STOPPED.has(e.decision) || e.decision === "ask")) return null;
	const d = state.stages.deliver;
	if (d) return d.decision === "skipped"
		? `**Done:** merged; Deliver skipped${d.reason ? ` (${cell(d.reason)})` : ""}.`
		: "**Done:** merged, and `main`'s pipeline is green for the merge commit.";
	const NEXT = {
		stop: "Deliver checks `main`'s pipeline for the merge commit.",
		ready: "Verify gets CI green, re-reviews new commits, resolves review threads, and proves every criterion.",
		merge: "Merge runs the merge gate, then squash-merges.",
		build: "Build & review finishes the PR.",
	};
	return `**Next:** ${NEXT[next(state, null)] ?? NEXT.build} Atelier carries on by itself.`;
}

/** The sticky comment: a title line, the status card, the action when one is needed, a footer, and the run details. `assetBase` repoints the images (the gallery). */
export function render(state, { assetBase = ASSET_BASE } = {}) {
	const o = outcomes(state);
	const key = cardKey(o);
	const last = state.stages[state.stage];
	const latest = RECORDABLE.map((s) => state.stages[s]?.at).filter(Boolean).sort().at(-1);
	const preflight = state.preflight ? oneLine(state.preflight).replace(/^PREFLIGHT:\s*/, "").replace(/`/g, "'") : null;
	const rows = RECORDABLE.map((stage) => {
		const e = state.stages[stage];
		if (!e) return `| ⚪ | ${title(stage)} | not reached | | | |`;
		return `| ${ICON[e.decision]} | ${title(stage)} | ${WORD[e.decision]}${e.kind ? ` · \`${cell(e.kind)}\`` : ""}${e.repeat > 1 ? ` ×${e.repeat}` : ""} | ${e.sha ? `\`${e.sha.slice(0, 7)}\`` : ""} | ${when(e.at)} | ${e.backfilled ? "_reconstructed after the fact_ · " : ""}${cell(e.reason)} |`;
	});
	const ci = state.stages.ready?.ci;
	const ciLine = ci && `**CI at \`${String(ci.head || "").slice(0, 7)}\`:** ${ci.state === "green" ? "🟢" : ci.no_ci ? "⚪ no CI in this repo —" : "🔴"} ${cell(ci.reason)}${ci.ran_checks?.length ? ` (${ci.ran_checks.map((c) => `\`${cell(c)}\``).join(", ")})` : ""}`;
	const th = state.stages.ready?.threads;
	const threadsLine = th && `**Review threads at \`${String(th.head || "").slice(0, 7)}\`:** ${th.state === "clear" ? "🟢" : "🔴"} ${cell(th.reason)}`;
	const pf = state.stages.ready?.proof;
	const proofLine =
		pf &&
		`**Proof at \`${String(pf.head || "").slice(0, 7)}\`:** ${
			pf.state === "complete"
				? "🟢 report complete"
				: pf.state === "not_required"
					? "⚪ not required (not configured for this repo)"
					: `🔴 ${cell(pf.problems?.[0] || "incomplete")}`
		}`;
	const hv = state.human_verified;
	const hvLine = hv && `**Human-verified at \`${String(hv.sha || "").slice(0, 7)}\`:** 🟢 by ${cell(hv.by)}${hv.note ? ` — ${cell(hv.note)}` : ""} (${when(hv.at)})`;
	const risk = state.risk_approval;
	const riskLine = risk && `**Risk accepted at \`${String(risk.sha || "").slice(0, 7)}\`:** by ${cell(risk.by)}: ${cell(risk.note)} (source: ${cell(risk.source)}; ${when(risk.at)})`;
	const v = verdict(o);
	const meta = [last?.sha && `head <code>${last.sha.slice(0, 7)}</code>`, latest && `updated ${when(latest)}`].filter(Boolean);
	const observed = state.observedMerge;
	const action = observed ? null : actionBlock(state);
	const status = observed ? null : statusLine(state);
	const lines = [
		MARKER,
		...(observed ? [`**Atelier · GitHub merged \`${observed.slice(0, 7)}\`.** No Atelier merge pass recorded. Earlier decisions are historical.`] : [
		`<img src="${assetBase}/mascot/${v.mood}.png" width="20" height="20" alt=""> **<a href="${README_URL}">Atelier</a>** · ${v.title}`,
		"",
		`<picture><source media="(prefers-color-scheme: dark)" srcset="${assetBase}/cards/${key}-dark.png"><img src="${assetBase}/cards/${key}-light.png" width="700" alt="${altText(o)}"></picture>`,
		]),
		"",
		...(action ? [action, ""] : []),
		...(meta.length ? [`<sub>${meta.join(" · ")}</sub>`, ""] : []),
		...(state.stages.build?.flag === "user-supplied" ? [USER_SUPPLIED_FLAG, ""] : []),
		"<details>",
		"<summary>Run details</summary>",
		"",
		"| | Stage | Outcome | Head | When | Why |",
		"| :-: | --- | --- | --- | --- | --- |",
		...rows,
		"",
		...(status ? [status, ""] : []),
		...(ciLine ? [ciLine] : []),
		...(threadsLine ? [threadsLine] : []),
		...(proofLine ? [proofLine] : []),
		...(hvLine ? [hvLine] : []),
		...(riskLine ? [riskLine] : []),
		...(preflight ? [`**Preflight:** \`${preflight}\``] : []),
		...(ciLine || threadsLine || proofLine || hvLine || preflight ? [""] : []),
		...(observed ? [] : [`Re-run \`${rerun(state)}\` to resume at the first incomplete stage.`]),
		"",
		"</details>",
		"",
		// `>` is escaped so no reason can close the HTML comment early; JSON.parse restores it.
		`<!-- atelier:v1:state ${JSON.stringify(state).replace(/>/g, "\\u003e")} -->`,
	];
	return lines.join("\n");
}

// The after-Build checklist (SKILL.md § After Build returns), checkpointed per PR so a resumed run starts at the
// first step not done. companions judges aw's hand-back, so it holds across heads; sentinel and early-gate judge a head.
export const CHECKLIST = ["companions", "sentinel", "early-gate"];
const HEAD_BOUND = new Set(["sentinel", "early-gate"]);

export function checklistPath(pr, runDir = resolveRunDir()) {
	const m = String(pr ?? "").match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/);
	if (!m) throw new Error(`--pr needs a PR URL for the checklist, got ${pr}`);
	return join(runDir, "checklist", `${m[1]}-${m[2]}-${m[3]}.json`.toLowerCase());
}

export function readChecklist(path) {
	try {
		const c = JSON.parse(readFileSync(path, "utf8"));
		return c && typeof c.steps === "object" ? c : null;
	} catch {
		return null;
	}
}

// The companions step keeps the hand-back it judged under its own kind (`aw` text or a `handback` JSON string), so a
// resume restores aw's block to aw.txt and a builder's handback.json to its own file, never one into the other.
export function checkpoint(list, { step, head, aw = null, handback = null, result = null, at = new Date().toISOString() }) {
	if (!CHECKLIST.includes(step)) throw new Error(`unknown step ${step} (want ${CHECKLIST.join("|")})`);
	if (!head) throw new Error("--checkpoint needs --head");
	const prior = list?.steps?.companions ?? {};
	if (step === "companions" && !aw && !handback && !prior.aw && !prior.handback) throw new Error("--step companions needs --aw-file (aw's block) or --handback-file (handback.json)");
	// A sentinel checkpoint is only as good as the run it names: a failing or missing RUN: line is a failed Build, never a done step.
	if (step === "sentinel" && !/^RUN: (?!.*failing:)/.test(result ?? "")) throw new Error(`--step sentinel needs --result "<the RUN: line intent.mjs --run printed>" with no failing: (got ${result ? `"${result.slice(0, 80)}"` : "none"}); a failing run records Build failed, reason = that line`);
	const kept = aw || handback ? { ...(aw ? { aw } : {}), ...(handback ? { handback } : {}) } : { ...(prior.aw ? { aw: prior.aw } : {}), ...(prior.handback ? { handback: prior.handback } : {}) };
	const c = list ? structuredClone(list) : { v: 1, steps: {} };
	c.steps[step] = { head, at, ...(result ? { result } : {}), ...(step === "companions" ? kept : {}) };
	return c;
}

export function resumeStep(list, head) {
	if (!list || !Object.keys(list.steps).length) return "none";
	for (const step of CHECKLIST) {
		const e = list.steps[step];
		if (!e) return step;
		if (HEAD_BOUND.has(step) && head && !sameSha(e.head, head)) return step;
	}
	return "record";
}

function readBody(a) {
	// A missing file is no state yet: a run from a request has no comment to read.
	if (a["body-file"]) return existsSync(a["body-file"]) ? readFileSync(a["body-file"], "utf8") : "";
	if (process.stdin.isTTY) return "";
	try {
		return readFileSync(0, "utf8");
	} catch {
		return "";
	}
}

// owner/repo of a remote URL: the last two path segments, split on both `/` and `:`.
export function slugFromRemote(url) {
	return url.trim().replace(/\.git$/, "").split(/[/:]/).slice(-2).join("/");
}

// A PR URL names its repo; only a bare number falls back to cwd's origin, which may be another checkout.
export function repoSlug(pr, originUrl = () => execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" })) {
	const m = String(pr ?? "").match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/\d+/);
	return m ? `${m[1]}/${m[2]}` : slugFromRemote(originUrl());
}

export function prNumber(pr) {
	const m = String(pr).match(/\/pull\/(\d+)/) || String(pr).match(/(\d+)\s*$/);
	if (!m) throw new Error(`cannot read a PR number from ${pr}`);
	return m[1];
}

const ghRun = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

// The PR's author, for `atelier.pr.author`: best effort, empty on any failure (no `pr`, no `gh`, a deleted
// account) so a telemetry attribute never blocks the stage it rides on (rules/telemetry.md § Schema).
export function prAuthor(pr, run = ghRun) {
	try {
		if (!pr) return null;
		return run(["pr", "view", String(pr), "--json", "author", "-q", ".author.login // empty"]).trim() || null;
	} catch {
		return null;
	}
}

export function commitAuthor(pr, sha, run = ghRun) {
	try {
		if (!pr || !/^[a-f0-9]{7,40}$/i.test(sha)) return null;
		return run(["api", `repos/${repoSlug(pr)}/commits/${sha}`, "--jq", ".author.login // empty"]).trim() || null;
	} catch {
		return null;
	}
}

function authors(pr, head) {
	if (process.env.ATELIER_TELEMETRY?.toLowerCase() === "off") return {};
	return { author: prAuthor(pr), head, contributor: commitAuthor(pr, head) };
}

// Only this user's comment: another author's marked comment must not steer --next, and could not be edited anyway.
function findComment(pr) {
	// GraphQL `viewer`, not REST `/user`: `/user` is 401 under a GitHub App token (github-access.md).
	const me = execFileSync("gh", ["api", "graphql", "-f", "query={viewer{login}}", "--jq", ".data.viewer.login"], { encoding: "utf8" }).trim();
	const out = execFileSync(
		"gh",
		[
			"api",
			`repos/${repoSlug(pr)}/issues/${prNumber(pr)}/comments`,
			"--paginate",
			"--jq",
			`.[] | select(.user.login == "${me}" and (.body | startswith("${MARKER}"))) | {id, body}`,
		],
		{ encoding: "utf8" },
	);
	const first = out.split("\n").find((l) => l.trim());
	return first ? JSON.parse(first) : null;
}

export function refreshComment(existing, incoming, options = {}) {
	const state = parse(incoming);
	return reconcileManualChecks(existing, incoming, { head: state?.stages?.[state.stage]?.sha ?? null, ...options });
}

function withPublisherLock(pr, publish) {
	const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
	const key = createHash("sha256").update(`${repoSlug(pr).toLowerCase()}#${Number(prNumber(pr))}`).digest("hex");
	const lock = join(common, `atelier-${key}.lock`);
	try {
		mkdirSync(lock);
	} catch (error) {
		if (error.code === "EEXIST") throw new Error(`publisher busy (${lock}); fetch again before retrying`);
		throw error;
	}
	try {
		return publish();
	} finally {
		rmdirSync(lock);
	}
}

function upsert(pr, bodyFile, expected = null) {
	const c = findComment(pr);
	if (expected && c?.body !== expected) throw new Error("state moved during wake; fetch again");
	const path = c ? `repos/${repoSlug(pr)}/issues/comments/${c.id}` : `repos/${repoSlug(pr)}/issues/${prNumber(pr)}/comments`;
	const head = execFileSync("gh", ["api", `repos/${repoSlug(pr)}/pulls/${prNumber(pr)}`, "--jq", ".head.sha"], { encoding: "utf8" }).trim();
	const incoming = readFileSync(bodyFile, "utf8");
	const wait = parse(incoming)?.wait;
	if (wait && wait.head !== head) throw new Error("wait head moved; fetch again");
	const body = refreshComment(c?.body || "", incoming, { head });
	execFileSync("gh", ["api", "-X", c ? "PATCH" : "POST", path, "--input", "-"], { input: JSON.stringify({ body }), stdio: ["pipe", "ignore", "inherit"] });
	console.log(c ? `updated comment ${c.id}` : "created comment");
}

// Use live facts, not the event payload: subscriptions may deliver duplicates or old events.
export function reconcileWake(state, live, { owner, watch, now = Date.now(), evidence } = {}) {
	if (!state?.pr || !samePr(state.pr, live.url) || !owner || typeof owner !== "string") throw new Error("wake needs the matching PR and owner thread");
	const unchanged = (action) => ({ action, state });
	if (state.observedMerge || state.stages.merge?.decision === "proceed") return unchanged("stop");
	const { wait } = state;
	// The sticky comment can be public. Never publish a private thread identifier.
	const ownerKey = createHash("sha256").update(owner).digest("hex");
	if (wait && wait.owner !== ownerKey) return unchanged("ignore");
	if (live.state === "MERGED") {
		if (!/^[a-f0-9]{40}$/.test(live.mergeCommit?.oid)) throw new Error("missing GitHub merge commit");
		const updated = { ...state, observedMerge: live.mergeCommit.oid };
		delete updated.wait;
		return { action: "merged", state: updated };
	}
	if (live.state !== "OPEN") return unchanged("stop");
	const entry = state.stages[state.stage];
	if (entry?.decision !== "hold" || entry.kind === "user-requested" || state.stage === "deliver") return unchanged("ignore");
	if (!sameSha(entry.sha, live.headRefOid) || (wait && wait.head !== live.headRefOid)) return unchanged("superseded");
	const event = wait?.event ?? watch;
	if (!event) return unchanged("ignore");
	if (!["ci", "review", "queue", "proof"].includes(event)) throw new Error("watch ci, review, queue or proof");
	const manualReview = state.stage === "merge" && entry.kind === "needs-review";
	const personApproved = !!live.latestReviews?.nodes.some((r) => r.state === "APPROVED" && r.author?.__typename === "User" && r.commit?.oid === live.headRefOid);
	const approvalReady = live.reviewDecision == null ? personApproved : live.reviewDecision === "APPROVED" && (!manualReview || personApproved);
	const facts = {
		ci: live.statusCheckRollup,
		review: entry.kind === "waiting-approval" || manualReview
			? approvalReady
			: [live.reviewDecision, live.latestReviews, live.reviewThreads],
		queue: live.mergeQueueEntry,
		proof: evidence,
	}[event];
	if (event === "proof" && !/^[a-f0-9]{64}$/.test(facts)) throw new Error("proof needs --evidence <sha256 of probe result>");
	const digest = createHash("sha256").update(JSON.stringify(facts ?? null)).digest("hex");
	const save = (action, fields) => ({ action, state: { ...state, wait: { ...wait, ...fields } } });
	if (!wait) return save("watch", { owner: ownerKey, event, head: live.headRefOid, deadline: now + 30 * 60_000, digest });
	if (wait.rechecked) return unchanged("wait");
	if (digest !== wait.digest && !(event === "ci" && facts?.state === "PENDING")) return save("recheck", { rechecked: true, digest });
	if (now >= wait.deadline && !wait.fallback) return save("fallback", { fallback: true });
	return unchanged("wait");
}

export function wakeSnapshot(pr, run = ghRun) {
	const [owner, repo] = repoSlug(pr).split("/");
	const query = `query($owner:String!, $repo:String!, $number:Int!) {
		repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
			url state headRefOid mergeCommit { oid } mergeQueueEntry { id } reviewDecision
			latestReviews(last:100) { nodes { id state author { __typename } commit { oid } } }
			reviewThreads(last:100) { nodes { id isResolved } }
			commits(last:1) { nodes { commit { oid statusCheckRollup { state contexts(first:100) { nodes {
				...on CheckRun { id name status conclusion } ...on StatusContext { id context state }
			} } } } } }
		} }
	}`;
	const live = JSON.parse(run(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${prNumber(pr)}`])).data.repository.pullRequest;
	const commit = live.commits.nodes[0].commit;
	if (commit.oid !== live.headRefOid) throw new Error("inconsistent head; fetch again");
	return { ...live, statusCheckRollup: commit.statusCheckRollup };
}

function selfTest() {
	const { t, done } = makeTester("state");
	t("a human approval wakes a manual Merge hold even when a bot already satisfied GitHub", (() => {
		const pr = "https://github.com/acme/ui/pull/42", oid = "a".repeat(40);
		const held = { pr, stage: "merge", stages: { merge: { decision: "hold", kind: "needs-review", sha: oid } } };
		const live = { url: pr, state: "OPEN", headRefOid: oid, reviewDecision: "APPROVED" };
		const approval = (__typename) => ({ state: "APPROVED", author: { __typename }, commit: { oid } });
		const waiting = reconcileWake(held, { ...live, latestReviews: { nodes: [approval("Bot")] } }, { owner: "thread", watch: "review" });
		return reconcileWake(waiting.state, { ...live, latestReviews: { nodes: [approval("Bot"), approval("User")] } }, { owner: "thread" }).action === "recheck";
	})());
	const AW_OK = "AW RUN COMPLETE\n- Tier: Full\n- Delivered: https://x/pull/7\n- Degraded: none\n- Needs you: nothing";
	t("no state starts at build", next(null, "a1") === "build");
	t("every hold kind maps to one NEEDS_YOU type, or none for a wait", HOLD_KINDS.every((k) => (k.startsWith("waiting-") || k === "ci-red" ? needsYou(k) === null : NEEDS_YOU_TYPES.includes(needsYou(k)))));
	t("blocked-env always asks to fix the environment, whatever the reason says", needsYou("blocked-env", "missing secret DASH0_TOKEN") === "fix-env" && needsYou("blocked-env", "GITHUB_TOKEN not set") === "fix-env");
	t("a policy hold asks for approval, a review hold for a review", needsYou("policy") === "approve" && needsYou("needs-review") === "review" && needsYou("needs-decision") === "decide");
	t("a body without the marker has no state", parse("hello") === null);
	t("a marker with a bad version has no state", parse(`${MARKER}\n<!-- atelier:v1:state {"v":2,"stages":{}} -->`) === null);
	t("render(empty stages) is the --init placeholder: Build pending, no action box, 'Starting' headline", (() => {
		const body = render({ v: 1, pr: null, stages: {} });
		return /Starting/.test(body) && !/\[!WARNING\]/.test(body) && body.includes(MARKER);
	})());
	// § 4: a stage can't be recorded before the one before it is done on this very comment — not from the
	// run's own memory of having run it, only from what the comment already shows (adherence fix plan).
	t("✗ Ready cannot be recorded on a comment with no Build entry yet", (() => { try { record(null, { stage: "ready", decision: "hold", head: "a1" }); return false; } catch (e) { return /build has not been recorded done/.test(e.message); } })());
	t("✗ Ready cannot be recorded while Build is only hold (not done)", (() => { const s = record(null, { stage: "build", decision: "hold", head: "a1", reason: "x", kind: "needs-decision" }); try { record(s, { stage: "ready", decision: "hold", head: "a1" }); return false; } catch (e) { return /build has not been recorded done/.test(e.message); } })());
	t("✓ Ready records once Build is proceed", (() => { const s = record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_OK }); return record(s, { stage: "ready", decision: "hold", head: "a1", reason: "x", kind: "needs-decision" }).stages.ready.decision === "hold"; })());
	t("✓ Ready records once Build is skipped (existing PR)", (() => { const s = record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR" }); return record(s, { stage: "ready", decision: "hold", head: "a1", reason: "x", kind: "needs-decision" }).stages.ready.decision === "hold"; })());
	t("✗ Merge cannot be recorded before Ready is done", (() => { const s = record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_OK }); try { record(s, { stage: "merge", decision: "hold", head: "a1" }); return false; } catch (e) { return /ready has not been recorded done/.test(e.message); } })());
	t("✓ --backfill is exempt from the ordering check (it exists for exactly this gap)", (() => record(null, { stage: "ready", decision: "hold", head: "a1", reason: "reconstructed", kind: "needs-decision", backfill: true }).stages.ready.decision === "hold")());
	// § 3: the "existing PR" skip loophole — a PR this very run built cannot honestly be recorded as having
	// pre-existed it, nor can one created after the journal started unless it was handed in; a handed-in one
	// records, flagged user-supplied.
	t("✗ Build skipped \"existing PR\" is refused when the PR was created during this run and not handed in", (() => { try { record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "CREATED_DURING_RUN" }); return false; } catch (e) { return /this PR was created after this run started/.test(e.message) && /Needs you: if you opened <pr> yourself, run \/atelier <pr-url> to hand it in/.test(e.message) && /never re-run it on your own/.test(e.message); } })());
	t("✗ Build skipped \"existing PR\" is refused when this run's journal says it built this exact PR", (() => { try { record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "BUILT_BY_THIS_RUN" }); return false; } catch (e) { return /this run's own journal shows it built this exact PR/.test(e.message); } })());
	t("✗ Build skipped \"existing PR\" on HANDED_IN_AFTER_START with aw's brief on disk is refused toward aw continue", (() => { try { record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "HANDED_IN_AFTER_START", awPlan: "/w/.agent/feat/intent.md" }); return false; } catch (e) { return /aw left a brief for this branch at \/w\/\.agent\/feat\/intent\.md/.test(e.message) && /Skill\("aw", "continue --defer-review-to-ready"\)/.test(e.message); } })());
	t("✓ findAwPlan finds .agent/<branch>/intent.md in a listed worktree and returns null otherwise", findAwPlan("worktree /a\nHEAD x\n\nworktree /b\n", "feat", (p) => p === join("/b", ".agent", "feat", "intent.md")) === join("/b", ".agent", "feat", "intent.md") && findAwPlan("worktree /a\n", "feat", () => false) === null && findAwPlan("worktree /a\n", null, () => true) === null);
	t("✓ Build skipped \"existing PR\" on HANDED_IN_AFTER_START records, flagged user-supplied, with the reason suffix", (() => { const b = record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "HANDED_IN_AFTER_START" }).stages.build; return b.decision === "skipped" && b.flag === "user-supplied" && b.reason === `existing PR ${USER_SUPPLIED_SUFFIX}`; })());
	t("✓ the user-supplied suffix is never doubled on a re-record", record(null, { stage: "build", decision: "skipped", head: "a1", reason: `existing PR ${USER_SUPPLIED_SUFFIX}`, provenance: "HANDED_IN_AFTER_START" }).stages.build.reason === `existing PR ${USER_SUPPLIED_SUFFIX}`);
	t("✓ a flagged Build renders the Flag: line in the sticky comment, an unflagged one does not", render(record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "HANDED_IN_AFTER_START" })).includes(USER_SUPPLIED_FLAG) && !render(record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "NOT_THIS_RUN" })).includes("**Flag:**"));
	t("✓ the flag survives a render → parse round trip", parse(render(record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "HANDED_IN_AFTER_START" }))).stages.build.flag === "user-supplied");
	t("✓ Build skipped \"existing PR\" proceeds on NOT_THIS_RUN (an honest pre-existing PR)", record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "NOT_THIS_RUN" }).stages.build.decision === "skipped");
	t("✓ Build skipped \"existing PR\" proceeds on UNKNOWN (no journal to check against — fails open, never blocks forever)", record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "UNKNOWN" }).stages.build.decision === "skipped");
	t("✓ Build skipped \"existing PR\" proceeds with no provenance passed at all (a caller that never checked)", record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR" }).stages.build.decision === "skipped");
	t("✓ the provenance check only fires for the exact 'existing PR' skip reason, not any other Build skip", record(null, { stage: "build", decision: "skipped", head: "a1", reason: "some other reason", provenance: "BUILT_BY_THIS_RUN" }).stages.build.decision === "skipped");
	t("✓ --backfill is exempt from the provenance check too (reconstructing a merge that already happened)", record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance: "BUILT_BY_THIS_RUN", backfill: true }).stages.build.decision === "skipped");
	const throws = (f) => { try { f(); return false; } catch { return true; } };
	const adoption = { stage: "build", decision: "skipped", head: "a1", pr: "https://github.com/acme/ui/pull/42", fromSession: true, journal: { fromSession: true, builtPrs: [] } };
	const adopted = record(null, adoption);
	t("session adoption records its source and survives the comment round trip", parse(render(adopted)).stages.build.flag === "from-session" && adopted.stages.build.reason === "adopted from session");
	t("session adoption requires explicit preflight authorization and a PR/head", [{ journal: null }, { journal: { builtPrs: [] } }, { pr: null }, { head: null }, { decision: "proceed" }, { backfill: true }].every((change) => throws(() => record(null, { ...adoption, ...change }))));
	t("session adoption cannot switch PRs or relabel work this run built", [{ handedIn: "https://github.com/acme/ui/pull/43" }, { builtPrs: [adoption.pr] }].every((change) => throws(() => record(null, { ...adoption, journal: { ...adoption.journal, ...change } }))));
	t("adoption cannot overwrite a completed builder's result", throws(() => record({ v: 1, stages: { build: { decision: "proceed" } } }, adoption)));
	t("adoption still requires Ready's CI, thread, and proof evidence", throws(() => record(adopted, { stage: "ready", decision: "proceed", head: "a1", pr: adoption.pr })));
	const adoptionHold = parse(render(record(adopted, { stage: "build", decision: "hold", head: "a1", reason: "intake: door unclear" })));
	t("an Intake hold retains session provenance and resumes adoption without a builder", adoptionHold.stages.build.flag === "from-session" && record(adoptionHold, adoption).stages.build.decision === "skipped");
	t("published adoption resumes in a fresh checkout without the old journal", record(adoptionHold, { ...adoption, journal: null }).stages.build.flag === "from-session");
	t("a published adoption cannot be reused for a different PR", throws(() => record(adoptionHold, { ...adoption, pr: "https://github.com/acme/ui/pull/43" })));
	const gateStop = { stage: "build", decision: "failed", head: "abc1234", pr: "https://github.com/acme/ui/pull/42", reason: "proof: review defect; contract for a 258-line UI change; suite waived for continuation" };
	const proofGate = { early_gate: { head: gateStop.head, pr: gateStop.pr }, decision: "refuse", refused_by: "proof", proof: ["no intent region"] };
	t("Build cannot manufacture a proof failure from review notes", throws(() => record(null, gateStop)));
	t("Build records only the live gate problem", record(null, { ...gateStop, earlyGate: proofGate }).stages.build.reason === "proof: no intent region");
	t("a passing gate, other head, other PR or contract refusal cannot become a proof failure", [{ decision: "pass" }, { early_gate: { ...proofGate.early_gate, head: "old" } }, { early_gate: { ...proofGate.early_gate, pr: "different" } }, { refused_by: "contract" }].every((change) => throws(() => record(null, { ...gateStop, earlyGate: { ...proofGate, ...change } }))));
	t("a repeated contract refusal records the gate's reason", record(null, { ...gateStop, decision: "refuse", earlyGate: { ...proofGate, refused_by: "contract", reason: "missing contract" } }).stages.build.reason === "MERGE_GATE: refuse — missing contract");
	t("✗ Build proceed with no aw hand-back is refused (implemented directly, recorded by hand)", (() => { try { record(null, { stage: "build", decision: "proceed", head: "a1" }); return false; } catch (e) { return /aw's own hand-back/.test(e.message) && /--aw-file/.test(e.message); } })());
	t("✗ Build proceed with unrelated text is still refused — the marker, not just any file, proves aw ran", (() => { try { record(null, { stage: "build", decision: "proceed", head: "a1", aw: "did the work myself, tests pass" }); return false; } catch { return true; } })());
	t("✓ Build proceed with aw's real hand-back records", record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_OK }).stages.build.decision === "proceed");
	{
		const P = "https://github.com/o/r/pull/7";
		const sess = { v: 1, adapter: "session", pr: P, head: "abc1234", evidence: [{ kind: "review", ref: "x" }, { kind: "pr", ref: "y" }, { kind: "proof", ref: "w" }], degraded: [] };
		const rec = (o) => record(null, { stage: "build", decision: "proceed", head: "abc1234", pr: P, ...o });
		t("✓ a session hand-back records Build proceed in a session repo, storing the adapter", rec({ handback: sess, buildAdapter: "session" }).stages.build.adapter === "session");
		t("✗ a session hand-back in an aw repo is refused (a hand-built PR is not an aw Build)", (() => { try { rec({ handback: sess, buildAdapter: "aw" }); return false; } catch (e) { return /builds with aw/.test(e.message); } })());
		t("✗ a hand-back for another PR is refused", (() => { try { rec({ handback: { ...sess, pr: "https://github.com/o/r/pull/8" }, buildAdapter: "session" }); return false; } catch (e) { return /not https/.test(e.message); } })());
		const awHb = { v: 1, adapter: "aw", pr: P, head: "abc1234", evidence: [], degraded: [], aw: AW_OK.replace("https://x/pull/7", P) };
		t("✓ an aw hand-back file records like --aw-file", rec({ handback: awHb }).stages.build.decision === "proceed");
		t("✗ an aw hand-back whose block names another PR is still refused", (() => { try { rec({ handback: { ...awHb, aw: AW_OK } }); return false; } catch (e) { return /hand-back is for/.test(e.message); } })());
	}
	t("✓ a backfilled Build proceed needs no aw file (a merge that already happened)", record(null, { stage: "build", decision: "proceed", head: "a1", reason: "ran", backfill: true }).stages.build.decision === "proceed");
	let s = record(null, { stage: "build", decision: "proceed", head: "a1", pr: "https://x/pull/7", at: "2026-01-01T00:00:00Z", aw: AW_OK });
	let body = render(s);
	t("render starts with the marker", body.startsWith(MARKER));
	t("render → parse round-trips", JSON.stringify(parse(body)) === JSON.stringify(s));
	t("after build, ready is next", next(parse(body), "a1") === "ready");
	s = record(s, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR" });
	t("a skipped build counts as done", next(s, "a1") === "ready");
	const bf = record(null, { stage: "build", decision: "proceed", head: "a1", reason: "ran", backfill: true });
	t("a backfilled entry is marked and rendered as reconstructed", bf.stages.build.backfilled === true && render(bf).includes("reconstructed after the fact") && !JSON.stringify(s).includes("backfilled"));
	s = record(s, { stage: "ready", decision: "failed", head: "a1", reason: "CI red" });
	t("a failed ready runs ready again", next(s, "a1") === "ready");
	const green = (head) => ({ state: "green", ran: true, head, basis: "actions", ran_checks: ["test"], reason: "1 GitHub Actions check run ran and passed" });
	const clear = (head) => ({ state: "clear", head, count: 0, reason: `every review thread resolved at ${head.slice(0, 7)} (2)` });
	const openTh = (head) => ({ state: "open", head, count: 1, reason: `1 unresolved at ${head.slice(0, 7)}: cursor card.tsx:45` });
	let threwNoCi = "";
	try {
		record(s, { stage: "ready", decision: "proceed", head: "a1", threads: clear("a1") });
	} catch (e) {
		threwNoCi = e.message;
	}
	t("Ready proceed without CI evidence is refused", /needs green CI evidence/.test(threwNoCi), threwNoCi);
	let threwSkipped = "";
	try {
		record(s, { stage: "ready", decision: "proceed", head: "a1", ci: { state: "not-run", ran: false, head: "a1", reason: "every required check skipped (4)" }, threads: clear("a1") });
	} catch (e) {
		threwSkipped = e.message;
	}
	t("Ready proceed on skipped CI is refused", /CI: not-run/.test(threwSkipped), threwSkipped);
	let threwOther = false;
	try {
		record(s, { stage: "ready", decision: "proceed", head: "a1", ci: green("z9"), threads: clear("a1") });
	} catch {
		threwOther = true;
	}
	t("Ready proceed with evidence from another head is refused", threwOther);
	const threadsErr = (opts) => { try { record(s, { stage: "ready", decision: "proceed", head: "a1", ci: green("a1"), ...opts }); return ""; } catch (e) { return e.message; } };
	t("✗ Ready proceed with green CI and no threads evidence is refused", /needs THREADS: clear/.test(threadsErr({})) && /no --threads-file/.test(threadsErr({})), threadsErr({}));
	t("✗ Ready proceed with open threads is refused, naming them and the fix", /THREADS: open at a1 — 1 unresolved/.test(threadsErr({ threads: openTh("a1") })) && /implement-suggestion --resolve-all/.test(threadsErr({ threads: openTh("a1") })));
	t("✗ Ready proceed with clear threads from another head is refused", /needs THREADS: clear/.test(threadsErr({ threads: clear("z9") })));
	t("✓ Ready hold with open threads records, so the run can stop and say Needs you:", record(s, { stage: "ready", decision: "hold", head: "a1", reason: "1 thread needs a human", kind: "needs-review", ci: green("a1"), threads: openTh("a1") }).stages.ready.threads.state === "open");
	s = record(s, { stage: "ready", decision: "proceed", head: "a1", ci: green("a1"), threads: clear("a1"), proof: { required: false } });
	t("the threads evidence round-trips and shows in Run details", parse(render(s)).stages.ready.threads.state === "clear" && render(s).includes("**Review threads at `a1`:** 🟢"));
	t("the proof evidence round-trips and shows in Run details, not just gates --next", parse(render(s)).stages.ready.proof.state === "not_required" && render(s).includes("**Proof at `a1`:** ⚪ not required"));
	const noThreads = structuredClone(s);
	delete noThreads.stages.ready.threads;
	t("a Ready proceed recorded before threads evidence existed re-runs ready", next(noThreads, "a1") === "ready");
	const openNow = structuredClone(s);
	openNow.stages.ready.threads = openTh("a1");
	t("a Ready proceed whose threads evidence is open re-runs ready", next(openNow, "a1") === "ready");
	t("after ready on the same head, merge is next", next(s, "a1") === "merge");
	t("the CI evidence round-trips through the comment", parse(render(s)).stages.ready.ci.state === "green" && next(parse(render(s)), "a1") === "merge");
	t("a moved head re-runs ready", next(s, "b2") === "ready");
	const full = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
	const short = record(s, { stage: "ready", decision: "proceed", head: full.slice(0, 7), ci: green(full), threads: clear(full), proof: { required: false } });
	t("a short --head with full-sha evidence records, and --next matches either form", next(short, full) === "merge" && next(short, full.slice(0, 7)) === "merge");
	const legacy = structuredClone(s);
	delete legacy.stages.ready.ci;
	t("a legacy Ready proceed without evidence re-runs ready", next(legacy, "a1") === "ready");
	const forged = structuredClone(s);
	forged.stages.ready.ci = { state: "not-run", ran: false, head: "a1" };
	t("a Ready proceed whose evidence is not green re-runs ready", next(forged, "a1") === "ready");
	const tampered = structuredClone(s);
	tampered.stages.ready.ci.head = "b2";
	t("evidence from a head other than the entry's re-runs ready", next(tampered, "b2") === "ready");
	const heldBody = render(record(s, { stage: "ready", decision: "hold", head: "a1", reason: "CI not run: draft" }));
	t("a user-requested hold is an informational handoff with a manual task", heldBody.includes("> [!NOTE]\n> **Verify needs your input.**") && heldBody.includes("> - [ ] Confirm the next step: CI not run: draft.") && heldBody.includes("> When you are ready, re-run:"));
	const twoBody = render(record({ ...s, pr: "https://github.com/a/b/pull/7" }, { stage: "ready", decision: "failed", head: "a1", reason: "merge gate could not run: GraphQL 403; review-loop cap-reached, last fixes unreviewed" }));
	t("a failure with two problems is a red alert with a count and one problem per line", twoBody.includes("> [!CAUTION]\n> **Verify failed: fix 2 things, then re-run.**") && twoBody.includes("> 1. merge gate could not run: GraphQL 403.\n> 2. review-loop cap-reached, last fixes unreviewed."));
	t("the re-run command is its own fenced line with the PR's URL", twoBody.includes("> ```text\n> /atelier https://github.com/a/b/pull/7\n> ```") && !twoBody.includes("<this PR>"));
	const machine = render(record(s, { stage: "ready", decision: "hold", head: "a1", reason: "CI_WAIT: pending — l1 still running; typecheck queued" }));
	t("a script's machine line stays one problem, never a fix list", machine.includes("**Verify held: CI_WAIT: pending — l1 still running; typecheck queued.**") && !machine.includes("fix 2 things"));
	t("a refusal is a red alert", render(record(s, { stage: "merge", decision: "refuse", head: "a1", reason: "no flag contract" })).includes("> [!CAUTION]\n> **Merge refused: no flag contract.**"));
	t("a human handoff shows the calm input card, never the amber held one", /cards\/[a-z]+-input-pending-pending-light\.png/.test(heldBody) && !/cards\/[a-z-]*-hold-/.test(heldBody), heldBody.match(/cards\/\S+?-light\.png/)?.[0]);
	t("the title line names the human handoff", heldBody.includes(`<img src="${ASSET_BASE}/mascot/ready.png" width="20" height="20" alt=""> **<a href="${README_URL}">Atelier</a>** · Verify needs your input`));
	t("a machine hold keeps the card at its design width, 700", machine.includes('width="700"'));
	t("a failure names its reason under the card", render(record(s, { stage: "ready", decision: "failed", head: "a1", reason: "CI red" })).includes("**Verify failed: CI red.**"));
	t("a proceed shows no box; Run details names the next stage", !render(s).includes("> [!") && render(s).includes("**Next:** Merge runs the merge gate"));
	t("the title links Atelier to the skill's README and names the next step", render(s).includes(`**<a href="${README_URL}">Atelier</a>** · Verified, merge next`));
	t("the footer carries only the head and the time", /<sub>head <code>a1<\/code> · updated /.test(render(s)));
	t("times render as GitHub relative-time", render(s).includes('<relative-time datetime="'));
	t("the asset base can be pointed elsewhere", render(s, { assetBase: "../assets" }).includes('srcset="../assets/cards/'));
	s = record(s, { stage: "merge", decision: "refuse", head: "a1", reason: "user-visible diff | no flag" });
	t("a refused merge resumes at merge", next(s, "a1") === "merge");
	t("a refusal is surfaced", s.refusal === "user-visible diff | no flag");
	body = render(s);
	t("a pipe in a reason is escaped in the table", body.includes("user-visible diff \\| no flag"));
	t("a refused merge round-trips", parse(body).stages.merge.decision === "refuse");
	s = record(s, { stage: "merge", decision: "proceed", head: "a1", reason: "merged abc" });
	t("a merged PR stops", next(s, "c3") === "stop" && s.refusal === null);
	t("a merge with no Deliver yet says Deliver runs next", render(s).includes("**Next:** Deliver checks"));
	const delivered = record(s, { stage: "deliver", decision: "proceed", head: "m1", reason: "main green" });
	t("Deliver records for the comment and --next still stops", next(delivered, "c3") === "stop" && render(delivered).includes("/skipped-done-done-done-dark.png") && render(delivered).includes("**Done:** merged") && !render(delivered).includes("> [!"));
	t("a red Deliver asks for the human", render(record(s, { stage: "deliver", decision: "failed", head: "m1", reason: "reverted: revert PR #9" })).includes("**Deliver failed: reverted: revert PR #9.**"));
	let threw = false;
	try {
		record(s, { stage: "deploy", decision: "proceed" });
	} catch {
		threw = true;
	}
	t("an unknown stage is rejected", threw);
	t("a pair with no card is rejected", throws(() => record(null, { stage: "ready", decision: "skipped", head: "a1" })) && !throws(() => record(null, { stage: "build", decision: "refuse", head: "a1" })));
	t("Deliver before a merge is rejected", throws(() => record(record(null, { stage: "merge", decision: "refuse", head: "a1" }), { stage: "deliver", decision: "skipped", head: "a1" })));
	t("a reason holding '-->' cannot end the state line early", parse(render(record(null, { stage: "build", decision: "failed", reason: "a} --> b" }))).stages.build.reason === "a} --> b");
	const origin = () => "git@github.com:other/checkout.git";
	t("a PR URL's owner/repo wins over cwd origin", repoSlug("https://github.com/acme/web/pull/41", origin) === "acme/web");
	t("a PR URL with a trailing path still names its repo", repoSlug("https://github.com/acme/web/pull/41/files", origin) === "acme/web" && prNumber("https://github.com/acme/web/pull/41/files") === "41");
	t("a bare number falls back to cwd origin", repoSlug("41", origin) === "other/checkout" && repoSlug("#41", origin) === "other/checkout");
	t("an https origin parses too", repoSlug(41, () => "https://github.com/a/b.git\n") === "a/b");
	const p = record(null, { stage: "build", decision: "proceed", head: "a1", preflight: "PREFLIGHT: limited — 1 gap (flag-provider)", aw: AW_OK });
	const pBody = render(record(p, { stage: "ready", decision: "hold", head: "a1", reason: "x", kind: "needs-decision" }));
	t("a limited preflight shows only in Run details and survives later records", !pBody.split("<details>")[0].includes("preflight") && pBody.includes("**Preflight:** `limited — 1 gap (flag-provider)`"));
	t("a state without preflight renders no preflight line", !render(s).includes("Preflight:"));
	// Companions: what aw's `Degraded:` line says did not run.
	const block = (deg, tier = "Full") => `AW RUN COMPLETE\n- Tier: ${tier}\n- Delivered: https://github.com/a/b/pull/1\n- Degraded: ${deg}\n- Needs you: nothing`;
	t("✗ Degraded: none → proceed", companionDecision(block("none")).decision === "proceed");
	t("a skipped review-loop proceeds, because Ready always runs it", companionDecision(block("review-loop skipped (context budget)")).decision === "proceed");
	const repair = companionDecision(block("create-pr skipped (opened with gh)"));
	t("✓ a skipped create-pr with a PR is repaired on that PR", repair.decision === "repair" && repair.reason === "repair: create-pr --existing https://github.com/a/b/pull/1" && repair.repair.join() === "create-pr", JSON.stringify(repair));
	t("an explicit --pr names the PR to repair", companionDecision(block("create-pr skipped"), { pr: "https://github.com/a/b/pull/9" }).reason.endsWith("/pull/9"));
	const noPr = companionDecision("AW RUN COMPLETE\n- Delivered: nothing\n- Degraded: create-pr skipped\n- Needs you: nothing");
	t("✗ a skipped create-pr with no PR still holds", noPr.decision === "hold" && noPr.reason === "skipped: create-pr", JSON.stringify(noPr));
	t("a hold wins over a repair", companionDecision(block("create-pr skipped, aw-verify skipped (no stack)")).decision === "hold");
	const many = parseDegraded(block("create-pr skipped (opened with gh, to save context); /fit and /ux skipped, lorekit unreachable"));
	t("several skips split on ; and commas outside parentheses", many.skipped.join() === "create-pr" && many.items.length === 3, JSON.stringify(many));
	t("a non-companion degradation does not hold", companionDecision(block("lorekit unreachable — lessons skipped")).decision === "proceed");
	t("the one-line Micro form parses", companionDecision("AW RUN COMPLETE — Micro, PR https://x/pull/2, Degraded: none, Needs you: nothing").decision === "proceed");
	t("a skipped quality pass no longer holds", companionDecision(block("fit skipped")).decision === "proceed");
	t("✓ a block with no Tier line still holds a skipped proof", companionDecision("AW RUN COMPLETE\n- Delivered: https://x/pull/2\n- Degraded: aw-verify skipped (no stack)\n- Needs you: nothing").decision === "hold");
	t("aw-verify is required on a UI and a non-UI diff alike", companionDecision(block("aw-verify skipped (no browser)")).decision === "hold" && companionDecision(block("aw-verify skipped (no browser)"), { uiDiff: true }).decision === "hold");
	t("every build needs a PR and proof; Ready owns the review", requiredCompanions().join() === "create-pr,aw-verify");
	const acc = companionDecision(block("aw-verify skipped (no stack)"), { accept: ["aw-verify"] });
	t("--accept-skip from the user proceeds and says so", acc.decision === "proceed" && acc.reason === "accepted skip: aw-verify (user)");
	t("no Degraded: line holds", companionDecision("AW RUN COMPLETE\n- Tier: Full").decision === "hold");
	const list = "AW RUN COMPLETE\n- Tier: Full\n- Degraded:\n  - lorekit unreachable\n  - aw-verify skipped\n- Needs you: nothing";
	t("a bulleted Degraded: list is read to its end", companionDecision(list).reason === "skipped: aw-verify", JSON.stringify(companionDecision(list)));
	t("an empty Degraded: does not swallow Needs you:", parseDegraded("AW RUN COMPLETE\n- Tier: Full\n- Degraded:\n- Needs you: review-loop it").skipped.length === 0);
	// The after-Build checklist resumes at its first unfinished step.
	t("no checkpoint → none", resumeStep(null, "a1") === "none");
	let cl = checkpoint(null, { step: "companions", head: "a1", aw: block("none") });
	t("after companions → sentinel", resumeStep(cl, "a1") === "sentinel" && cl.steps.companions.aw.startsWith("AW RUN COMPLETE"));
	let sentinelErr = null;
	try { checkpoint(cl, { step: "sentinel", head: "a1", result: "RUN: AC-1 pass · AC-2 fail — failing: AC-2" }); } catch (e) { sentinelErr = e.message; }
	t("✗ a failing RUN: line is never a done sentinel", /needs --result/.test(sentinelErr ?? ""), sentinelErr);
	sentinelErr = null;
	try { checkpoint(cl, { step: "sentinel", head: "a1" }); } catch (e) { sentinelErr = e.message; }
	t("✗ a sentinel checkpoint with no RUN: line is refused", /needs --result/.test(sentinelErr ?? ""), sentinelErr);
	cl = checkpoint(checkpoint(cl, { step: "sentinel", head: "a1", result: "RUN: AC-1 pass · AC-2 pass" }), { step: "early-gate", head: "a1", result: "MERGE_GATE: pass — x" });
	t("every step done on this head → record", resumeStep(cl, "a1") === "record");
	t("✓ a moved head re-runs the head-bound steps, never the companions check", resumeStep(cl, "b2") === "sentinel" && resumeStep(checkpoint(cl, { step: "sentinel", head: "b2", result: "RUN: AC-1 pass" }), "b2") === "early-gate");
	{
		const hb = checkpoint(null, { step: "companions", head: "a1", handback: '{"v":1}' });
		const later = checkpoint(hb, { step: "sentinel", head: "a1", result: "RUN: AC-1 pass" });
		t("✓ a builder's hand-back is kept as handback, never as aw's block, and survives later steps", later.steps.companions.handback === '{"v":1}' && !("aw" in later.steps.companions) && resumeStep(later, "a1") === "early-gate");
	}
	t("✗ companions without the hand-back, or an unknown step, is refused", throws(() => checkpoint(null, { step: "companions", head: "a1" })) && throws(() => checkpoint(null, { step: "lunch", head: "a1" })));
	t("the checklist file is keyed by the PR URL", /checklist\/acme-web-41\.json$/.test(checklistPath("https://github.com/acme/web/pull/41", "/r")) && throws(() => checklistPath("41", "/r")));
	// No CI in the repo: ci-ran's "no checks reported", stored with no_ci, counts as Ready evidence; skipped checks never do.
	const none = { state: "not-run", ran: false, head: "a1", reason: "CI not run at a1: no checks reported" };
	const noCiState = record(record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_OK }), { stage: "ready", decision: "proceed", head: "a1", ci: none, noCi: true, threads: clear("a1"), proof: { required: false } });
	t("✓ Ready proceed --no-ci on no checks reported records and lets merge run", noCiState.stages.ready.ci.no_ci === true && next(noCiState, "a1") === "merge" && render(noCiState).includes("⚪ no CI in this repo"));
	t("✗ Ready proceed on no checks reported without --no-ci is refused", throws(() => record(null, { stage: "ready", decision: "proceed", head: "a1", ci: none, threads: clear("a1") })));
	t("✗ --no-ci never turns skipped checks into evidence", throws(() => record(null, { stage: "ready", decision: "proceed", head: "a1", ci: { ...none, reason: "CI not run at a1: every required check skipped (4)" }, noCi: true, threads: clear("a1") })));
	t("docs review / ux skipped are not companion skips", companionDecision(block("docs review skipped (no drift), ux skipped (not a UI diff)"), { uiDiff: false }).decision === "proceed");
	// Human-verified (rules/flag-policy.md § Human-verified): stored at the top level of the state, like
	// preflight, so it survives on its own and merge-gate.mjs can read it off the PR without a stage record.
	let hv = recordHumanVerified(null, { by: "Mads", head: "a1b2c3d", note: "tested on the preview deploy", at: "2026-02-01T00:00:00Z" });
	t("recordHumanVerified stores by, sha, and note at the top level, not under a stage", JSON.stringify(hv.human_verified) === JSON.stringify({ by: "Mads", sha: "a1b2c3d", note: "tested on the preview deploy", at: "2026-02-01T00:00:00Z" }));
	t("recordHumanVerified round-trips through render → parse", JSON.stringify(parse(render(hv)).human_verified) === JSON.stringify(hv.human_verified));
	t("render shows the signal in Run details", render(hv).includes("**Human-verified at `a1b2c3d`:** 🟢 by Mads — tested on the preview deploy"));
	t("render shows no human-verified line when none is recorded", !render(record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_OK })).includes("Human-verified"));
	t("recordHumanVerified needs --by", throws(() => recordHumanVerified(null, { head: "a1" })) && throws(() => recordHumanVerified(null, { by: "  ", head: "a1" })));
	t("recordHumanVerified needs --head", throws(() => recordHumanVerified(null, { by: "Mads" })));
	t("recordHumanVerified trims whitespace off --by and --note", recordHumanVerified(null, { by: "  Mads  ", head: "a1" }).human_verified.by === "Mads" && recordHumanVerified(null, { by: "Mads", head: "a1", note: "  x  " }).human_verified.note === "x");
	const hv2 = recordHumanVerified(hv, { by: "Ayla", head: "b2c3d4e" });
	t("a second record replaces the prior signal rather than appending it", hv2.human_verified.by === "Ayla" && hv2.human_verified.sha === "b2c3d4e" && hv2.human_verified.note === "");
	t("clearHumanVerified removes it", !("human_verified" in clearHumanVerified(hv)));
	t("clearHumanVerified refuses when none was recorded, rather than silently doing nothing", throws(() => clearHumanVerified(record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_OK }))));
	const withStages = record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_OK });
	const hvOnStages = recordHumanVerified(withStages, { by: "Mads", head: "a1" });
	t("recordHumanVerified preserves the stage machine already recorded on the PR", hvOnStages.stages.build.decision === "proceed" && next(hvOnStages, "a1") === "ready" && hvOnStages.human_verified.by === "Mads");
	// Hold kinds (rules/state.md § Hold kinds): every hold says what it waits on, from one closed list.
	const built1 = record(null, { stage: "build", decision: "proceed", head: "a1b2c3d", aw: AW_OK });
	const holdAt = (st, extra) => record(st, { stage: "ready", decision: "hold", head: "a1b2c3d", ...extra });
	t("✗ a hold with no kind and a free-text reason is refused, naming every kind", throws(() => holdAt(built1, { reason: "something looked odd" })) && (() => { try { holdAt(built1, { reason: "something looked odd" }); return false; } catch (e) { return HOLD_KINDS.every((k) => e.message.includes(k)); } })());
	t("✗ a hold with a kind outside the list is refused", (() => { try { holdAt(built1, { reason: "x", kind: "vibes" }); return false; } catch (e) { return /unknown hold kind "vibes"/.test(e.message); } })());
	t("✓ a listed kind is stored on the entry", holdAt(built1, { reason: "the size limit", kind: "policy" }).stages.ready.kind === "policy");
	t("✗ --kind on a decision that is not a hold is refused", throws(() => record(built1, { stage: "ready", decision: "failed", head: "a1b2c3d", reason: "CI red", kind: "policy" })));
	const KIND_OF = {
		"CI_WAIT: pending — l1 still running": "waiting-ci", "CI not run: draft — every required check skipped (4)": "user-requested", "CI not run: no checks started after undraft": "blocked-env",
		"APPROVAL_WAIT: pending — policy-bot is still running": "waiting-approval", "APPROVAL_WAIT: manual — changes were requested: a person has to review": "needs-review",
		"CHECKS: hold — profile-verify: too few samples": "waiting-check", "CHECKS: human — openapi-drift: drift — a person decides; continue with --accept-skip openapi-drift": "needs-decision", "PIPELINE: cancelled — run 12 was cancelled": "waiting-pipeline", "PIPELINE: pending — run 12": "waiting-pipeline", "verifying — step 2 of 4": "waiting-pipeline", "VERIFY: hold — verifying — step 2 of 4": "waiting-pipeline",
		"VERIFY: hold — INCONCLUSIVE: too little traffic": "needs-decision", "VERIFY: hold — verifying — deployment-verify IN PROGRESS (hold) — step 10%: HOLD": "needs-decision", "verifying — deployment-verify IN PROGRESS (step) — step 50%": "waiting-pipeline", "fix PR https://github.com/acme/web/pull/42": "waiting-pipeline", "revert PR https://github.com/acme/web/pull/43": "waiting-pipeline",
		"THREADS: open — 2 unresolved at 5c786a5": "needs-review", "review: Stop reason: cap-reached": "needs-review", "skipped: review-loop": "needs-decision", "COMPANIONS: hold — skipped: aw-verify (blocked-env: aw-verify not run: LOGIN: failed — no credentials)": "blocked-env", "intake: door unclear": "needs-decision", "proof: sign-in — LOGIN: failed — no credentials": "blocked-env",
		"APPROVAL_WAIT: moved — head moved: expected abc1234, PR is at def5678": "needs-decision", "MERGE_GATE: refuse — CI pending at abc1234: 1 check still running": "waiting-ci",
		"MERGE_GATE: refuse — CI not run at abc1234: every required check skipped (4)": "blocked-env", "no pipeline run for abc1234": "needs-decision", "MERGE_GATE: refuse — user-visible diff, a flag is required: src/app/page.tsx": "needs-decision", "COMPANIONS: hold — skipped: review-loop": "needs-decision", "revert needs a human (policies.rollback: ask)": "needs-decision",
	};
	t("a reason that is a script's own line decides the kind, with no --kind", Object.entries(KIND_OF).every(([reason, kind]) => holdKindFromReason(reason) === kind), Object.entries(KIND_OF).filter(([reason, kind]) => holdKindFromReason(reason) !== kind).map(([r]) => r).join(" | "));
	t("every inferred kind is a listed kind, and free text infers none", Object.values(KIND_OF).every((k) => HOLD_KINDS.includes(k)) && holdKindFromReason("waiting for Mads") === null && holdKindFromReason("") === null);
	t("✗ a --kind that contradicts the reason's own line is refused; the matching one is accepted", throws(() => holdAt(built1, { reason: "CI_WAIT: pending — l1 still running", kind: "policy" })) && holdAt(built1, { reason: "CI_WAIT: pending — l1 still running", kind: "waiting-ci" }).stages.ready.kind === "waiting-ci");
	const legacyHold = { v: 1, pr: null, stage: "ready", refusal: null, stages: { build: { decision: "proceed", at: "2026-01-01T00:00:00Z", sha: "a1b2c3d", reason: "" }, ready: { decision: "hold", at: "2026-01-01T00:10:00Z", sha: "a1b2c3d", reason: "waiting for a look" } } };
	t("a hold written before kinds existed still parses, renders with no kind, and resumes at its stage", JSON.stringify(parse(render(legacyHold))) === JSON.stringify(legacyHold) && !/hold:|undefined/.test(render(legacyHold)) && render(legacyHold).includes("> Then re-run:") && next(legacyHold, "a1b2c3d") === "ready");
	// Escalation: the same hold twice on one head does not run a third time.
	const once = holdAt(built1, { reason: "review: Stop reason: cap-reached" });
	const twice = holdAt(once, { reason: "review: Stop reason: cap-reached" });
	t("the first hold of a kind carries no repeat and its stage runs again", once.stages.ready.repeat === undefined && next(once, "a1b2c3d") === "ready" && !escalated(once, "ready", "a1b2c3d"));
	t("✗ the same hold twice on one head: --next prints escalated, not the stage", twice.stages.ready.repeat === 2 && next(twice, "a1b2c3d") === "escalated");
	t("a new head, or the user's --retry, returns the stage again", next(twice, "ffff000") === "ready" && next(twice, "a1b2c3d", { retry: true }) === "ready");
	t("a third record after --retry stays escalated", next(holdAt(twice, { reason: "review: Stop reason: cap-reached" }), "a1b2c3d") === "escalated");
	t("a hold of another kind, or on another head, starts the count again", holdAt(once, { reason: "the size limit", kind: "policy" }).stages.ready.repeat === undefined && record(once, { stage: "ready", decision: "hold", head: "ffff000", reason: "review: Stop reason: cap-reached" }).stages.ready.repeat === undefined);
	t("two different intake decisions do not escalate", next(holdAt(holdAt(built1, { reason: "intake: door unclear" }), { reason: "intake: no ticket named" }), "a1b2c3d") === "ready");
	t("a failed in between starts the count again", holdAt(record(once, { stage: "ready", decision: "failed", head: "a1b2c3d", reason: "PROOF: fail — AC-1 failed" }), { reason: "review: Stop reason: cap-reached" }).stages.ready.repeat === undefined);
	const waits = (extra) => [1, 2, 3].reduce((st) => holdAt(st, extra), built1);
	t("a hold that waits on a machine, or on the user's own word, never escalates", next(waits({ reason: "CI_WAIT: pending — l1 still running" }), "a1b2c3d") === "ready" && next(waits({ reason: "wait until Monday", kind: "user-requested" }), "a1b2c3d") === "ready" && waits({ reason: "wait until Monday", kind: "user-requested" }).stages.ready.repeat === 3);
	const escBody = render(twice);
	t("an escalated comment says so, shows the repeat in Run details, and offers --retry", /Held 2 times on `a1b2c3d`, so atelier will not run this stage again by itself\./.test(escBody) && /> \/atelier <this PR> --retry/.test(escBody) && escBody.includes("held · `needs-review` ×2"), escBody);
	const deliverTwice = [1, 2].reduce((st) => record(st, { stage: "deliver", decision: "hold", head: "a1b2c3d", reason: "VERIFY: hold — INCONCLUSIVE: too little traffic" }), { v: 1, pr: null, stage: "merge", refusal: null, stages: { merge: { decision: "proceed", at: "2026-01-01T00:20:00Z", sha: "a1b2c3d", reason: "" } } });
	t("a Deliver hold recorded twice shows its count but claims no escalation, and --next still says stop", deliverTwice.stages.deliver.repeat === 2 && next(deliverTwice, "a1b2c3d") === "stop" && !/will not run this stage again|--retry/.test(render(deliverTwice)) && render(deliverTwice).includes("> Decide, then re-run:"), render(deliverTwice));
	t("a first hold names its kind and what to do, with the plain re-run command", /`needs-review` hold: a person has to review\./.test(render(once)) && render(once).includes("> Review it, then re-run:") && !/--retry/.test(render(once)));
	t("--kind and repeat round-trip through the comment", parse(render(twice)).stages.ready.kind === "needs-review" && parse(render(twice)).stages.ready.repeat === 2);
	// What already passed, and the ask state: Merge can end waiting for the user's go.
	const full7 = "a1b2c3d";
	const verifiedState = { v: 1, pr: "https://github.com/acme/web/pull/41", stage: "ready", refusal: null, stages: { build: { decision: "proceed", at: "2026-01-01T00:00:00Z", sha: full7, reason: "" }, ready: { decision: "proceed", at: "2026-01-01T00:10:00Z", sha: full7, reason: "", ci: green(full7), threads: clear(full7), proof: { state: "complete", head: full7, problems: [] } } } };
	const mergeTwice = [1, 2].reduce((st) => record(st, { stage: "merge", decision: "hold", head: full7, reason: "APPROVAL_WAIT: manual — changes were requested: a person has to review" }), verifiedState);
	const readyAgain = record(mergeTwice, { stage: "ready", decision: "failed", head: full7, reason: "PROOF: fail — AC-1 failed" });
	t("✗ a Merge hold recorded twice escalates; Ready recorded again on that head starts its count over", next(mergeTwice, full7) === "escalated" && readyAgain.stages.merge.repeat === 0 && readyAgain.stages.merge.kind === "needs-review" && next(readyAgain, full7) === "ready" && !escalated(readyAgain, "merge", full7));
	const mergeOnceMore = record(record(readyAgain, { stage: "ready", decision: "proceed", head: full7, reason: "", ci: green(full7), threads: clear(full7), proof: { required: true, head: full7, problems: [] } }), { stage: "merge", decision: "hold", head: full7, reason: "APPROVAL_WAIT: manual — changes were requested: a person has to review" });
	t("the first Merge hold after that reset counts as one, so Merge runs again before it escalates", mergeOnceMore.stages.merge.repeat === undefined && next(mergeOnceMore, full7) === "merge" && !/×|Held \d+ times/.test(render(mergeOnceMore)), JSON.stringify(mergeOnceMore.stages.merge));
	const policyHold = render(record(verifiedState, { stage: "merge", decision: "hold", head: full7, reason: "merge freeze until Monday", kind: "policy" }));
	const gateRefusal = (reason) => render(record(verifiedState, { stage: "merge", decision: "refuse", head: full7, reason }));
	t("✗ a refusal for a missing flag contract, or a new route, does not say so", ["user-visible diff without a flag contract in the PR body", "user-visible diff, a flag is required: new route src/app/x/page.tsx"].every((r) => gateRefusal(r).includes("Passed at `a1b2c3d`: CI, review threads, proof.") && !gateRefusal(r).includes("Only a policy threshold")));
	const bare = structuredClone(verifiedState);
	bare.stages.ready.ci = { state: "none", ran: false, head: full7, basis: "none", ran_checks: [], reason: "no checks reported", no_ci: true };
	bare.stages.ready.proof = { state: "not_required", head: full7, problems: [] };
	const barePolicy = render(record(bare, { stage: "merge", decision: "hold", head: full7, reason: "merge freeze until Monday", kind: "policy" }));
	t("a repo with no CI and no proof set up names neither as passed, and a policy hold there still says only the policy is open", barePolicy.includes("Passed at `a1b2c3d`: review threads. Only a policy threshold is open.") && !/Passed at[^\n]*(?:CI|proof)/.test(barePolicy), barePolicy);
	t("a policy hold after a clean Verify names the three passed checks and says only a policy threshold is open", policyHold.includes("Passed at `a1b2c3d`: CI, review threads, proof. Only a policy threshold is open."), policyHold);
	const refusedBody = render(record(verifiedState, { stage: "merge", decision: "refuse", head: full7, reason: "MERGE_GATE: refuse — no contract" }));
	t("a refused merge names what passed too, without the policy sentence", refusedBody.includes("> Passed at `a1b2c3d`: CI, review threads, proof.") && !/Only a policy/.test(refusedBody));
	const otherHead = structuredClone(verifiedState);
	otherHead.stages.ready.ci.head = "ffff000";
	otherHead.stages.ready.proof.state = "incomplete";
	t("✗ evidence for another head, or an incomplete proof, is not named as passed", render(record(otherHead, { stage: "merge", decision: "hold", head: full7, reason: "x", kind: "policy" })).includes("Passed at `a1b2c3d`: review threads.") && !/Only a policy/.test(render(record(otherHead, { stage: "merge", decision: "hold", head: full7, reason: "x", kind: "policy" }))));
	t("a stop with no Verify evidence names nothing as passed", !/Passed at/.test(render(once)));
	const askReason = "APPROVAL_WAIT: ask — the review decision is APPROVED; autonomy: ask (.agents/aw/merge.yml): waiting for your go";
	const asked = record(verifiedState, { stage: "merge", decision: "ask", head: full7, reason: askReason });
	const askBody = render(asked);
	t("Merge ask records, keeps merge as the next stage, and is not a refusal", asked.stages.merge.decision === "ask" && next(asked, full7) === "merge" && asked.refusal === null);
	t("the ask comment is a note with its own card and the --merge command, never a warning", askBody.includes("> [!NOTE]\n> **Ready to merge, waiting for your go.**") && askBody.includes("cards/done-done-ask-pending-light.png") && askBody.includes("> /atelier https://github.com/acme/web/pull/41 --merge") && !/\[!WARNING\]|\*\*Next:\*\*/.test(askBody) && askBody.includes("| ✋ | Merge | waiting for your go |"), askBody);
	t("✗ only Merge can be recorded ask", throws(() => record(built1, { stage: "ready", decision: "ask", head: full7 })) && throws(() => record(null, { stage: "build", decision: "ask", head: full7 })) && throws(() => record(record(asked, { stage: "merge", decision: "proceed", head: full7, reason: "merged abc" }), { stage: "deliver", decision: "ask", head: full7 })));
	t("a Merge ask whose head moved goes back to ready, and ask never escalates", next(asked, "ffff000") === "ready" && next(record(asked, { stage: "merge", decision: "ask", head: full7, reason: askReason }), full7) === "merge");
	t("prAuthor reads the PR author's login", prAuthor("https://github.com/acme/web/pull/41", () => "octocat\n") === "octocat");
	t("prAuthor is empty with no PR, and on gh's own failure (a deleted account, no gh)", prAuthor(null) === null && prAuthor("https://github.com/acme/web/pull/41", () => {
		throw new Error("no login");
	}) === null);
	t("commitAuthor needs a PR and a SHA and reads only the GitHub login", commitAuthor("https://github.com/acme/web/pull/41", "deadbee", () => "mads-t\n") === "mads-t"
		&& commitAuthor("https://github.com/acme/web/pull/41", null) === null && commitAuthor(null, "deadbee") === null);
	return done();
}

// Ready `proceed`'s live proof check: the same read merge-gate.mjs's gate() does for the proof half, run
// here too so recording Ready can never happen without it — not a flag a caller could omit (the
// dash0hq/dash0#31402 failure: Ready was recorded from --ci-file/--threads-file alone, with nothing asking
// whether the PR's own acceptance criteria and verify report existed at all). `proofRequired` keeps this
// config-driven, matching merge-gate.mjs: a repo with no `.agents/aw/environments.yml` (and no explicit
// `merge.yml` override) is never asked for proof it has no way to give.
async function fetchReadyProof({ pr, head, repoDir }) {
	if (!(await proofRequired(repoDir))) return { required: false };
	// A bare PR number (as opposed to a full URL) has `gh` resolve its repo from the current directory's
	// git remote, same as `repoMatchesPr`'s own --no-ci check two call sites up resolves it from `repoDir`
	// rather than `process.cwd()`. Without `cwd: repoDir` here, a caller whose cwd differs from `--repo-dir`
	// would have this live check silently read a different repo's PR of the same number.
	const gh = (args) => execFileSync("gh", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const files = gh(["pr", "diff", String(pr), "--name-only"]).split("\n").filter(Boolean);
	const view = JSON.parse(gh(["pr", "view", String(pr), "--json", "body,comments,files"]));
	const body = view.body || "";
	// The gate's own exemption, read from a contract-only gate() so a one-way diff is never exempt here either.
	if ((await gate({ files, body, repoDir, stats: diffStats(view) })).proof_exempt) return { required: false };
	// Newest first, as verify-comment.mjs --check reads them.
	const comments = (view.comments || []).map((c) => c.body || "").reverse();
	const surfaceJson = await repoSurface(repoDir);
	const ui = userVisible(files, { surfaceJson });
	const problems = await proofCheck({ body, comments, ui: ui.isUI, files, head, proven: true, repoDir, surfaceJson });
	return { required: true, head, problems };
}

// `--next` for both CLIs (this one and atelier.mjs next): the stage to run, marking the resumed run's telemetry.
export async function runNext(state, { head, retry = false, pr = null } = {}) {
	const stage = next(state, head, { retry });
	if (state) await markNext({ stage, state, pr, ...authors(pr ?? state.pr, head) });
	// No stage runs after `escalated`, so the run ends here, naming the hold it would have repeated.
	if (stage === "escalated") {
		const heldStage = STAGES.find((s) => escalated(state, s, head));
		const held = state.stages[heldStage];
		await markEscalated({ stage: heldStage, kind: held.kind, repeat: held.repeat });
	}
	return stage;
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	// The shortcut regression suite (adherence fix plan § 8; #404/#410) now lives in shortcut-suite.mjs,
	// which imports record()/AW_HANDBACK_MARKER from this file — it is not re-run here too, since
	// importing it back would be circular, and L1's G114 discovers and runs it as its own script.
	if (a["self-test"]) process.exit(selfTest());
	try {
		if (a.init) {
			// The placeholder card (adherence fix plan § 4): posted the instant a PR exists, before Build's
			// after-Build checklist even starts, so the comment is never created 900 messages into a run.
			process.stdout.write(`${render({ v: 1, pr: typeof a.pr === "string" ? a.pr : null, stages: {} })}\n`);
		} else if (a.wake) return withPublisherLock(a.pr, () => {
			const live = wakeSnapshot(a.pr);
			const c = findComment(a.pr);
			const prior = parse(c?.body);
			const owner = process.env.AMP_CURRENT_THREAD_ID || process.env.AMP_THREAD_ID || a.owner;
			const { action, state } = reconcileWake(prior, live, { owner, watch: a.watch, evidence: a.evidence });
			if (state !== prior) {
				writeFileSync(a.out, `${render(state)}\n`);
				upsert(a.pr, a.out, c.body);
			}
			console.log(`WAKE: ${action} ${state.observedMerge ?? state.wait?.event ?? ""}`.trim());
			return markWake({ pr: live.url, head: live.headRefOid, action, event: prior.wait?.event ?? state.wait?.event, entry: prior.stages[prior.stage] });
		});
		else if (a.fetch) {
			const c = findComment(a.pr);
			process.stdout.write(c ? c.body : "");
		} else if (a.upsert) withPublisherLock(a.pr, () => upsert(a.pr, a["body-file"]));
		else if (a.parse) console.log(JSON.stringify(parse(readBody(a)), null, 2));
		else if (a["needs-you"]) {
			if (!HOLD_KINDS.includes(a.kind)) throw new Error(`--needs-you needs --kind <${HOLD_KINDS.join("|")}>`);
			console.log(`NEEDS_YOU: ${needsYou(a.kind) ?? "none"}`);
		}
		else if (a.checkpoint) {
			const path = checklistPath(a.pr);
			const aw = typeof a["aw-file"] === "string" ? readFileSync(a["aw-file"], "utf8") : null;
			const handback = typeof a["handback-file"] === "string" ? readFileSync(a["handback-file"], "utf8") : null;
			const c = checkpoint(readChecklist(path), { step: a.step, head: a.head, aw, handback, result: typeof a.result === "string" ? a.result : null });
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, `${JSON.stringify(c, null, 2)}\n`, "utf8");
			console.log(`CHECKPOINT: ${a.step} done at ${String(a.head).slice(0, 7)}`);
			await markCheckpoint({ step: a.step, pr: a.pr });
		} else if (a["resume-step"]) {
			if (typeof a.head !== "string" || !a.head) throw new Error("--resume-step needs --head (sentinel and early-gate hold only for the head they ran on)");
			const list = readChecklist(checklistPath(a.pr));
			const step = resumeStep(list, a.head);
			if (typeof a["aw-out"] === "string" && list?.steps?.companions?.aw) writeFileSync(a["aw-out"], list.steps.companions.aw, "utf8");
			if (typeof a["handback-out"] === "string" && list?.steps?.companions?.handback) writeFileSync(a["handback-out"], list.steps.companions.handback, "utf8");
			console.log(`RESUME: ${step}`);
		}
		else if (a.next) console.log(await runNext(parse(readBody(a)), { head: a.head, retry: !!a.retry, pr: typeof a.pr === "string" ? a.pr : null }));
		else if (a.companions) {
			const accept = typeof a["accept-skip"] === "string" ? a["accept-skip"].split(",").map((x) => x.trim()) : [];
			const pr = typeof a.pr === "string" ? a.pr : null;
			let d;
			if (typeof a["handback-file"] === "string") {
				const h = JSON.parse(readFileSync(a["handback-file"], "utf8"));
				d = handbackDecision(h, { accept, pr });
				if (d.decision === "invalid") throw new Error(`--handback-file: ${d.reason}`);
			} else {
				d = companionDecision(readFileSync(a["aw-file"], "utf8"), { accept, pr });
			}
			console.log(`COMPANIONS: ${d.decision}${d.reason ? ` — ${d.reason}` : ""}`);
			await markCompanions({ decision: d.decision, skipped: d.missing, accepted: d.accepted, pr, ...authors(pr, a.head) });
		}
		else if (a.record) {
			const ci = typeof a["ci-file"] === "string" ? JSON.parse(readFileSync(a["ci-file"], "utf8").replace(/\n?CI: .*\s*$/, "")) : null;
			const threads = typeof a["threads-file"] === "string" ? JSON.parse(readFileSync(a["threads-file"], "utf8").replace(/\n?THREADS: .*\s*$/, "")) : null;
			// --no-ci is a claim about the repo, so the script checks it rather than taking the flag's word.
			const ciDir = typeof a["repo-dir"] === "string" ? a["repo-dir"] : process.cwd();
			if (a["no-ci"] && a.pr && !repoMatchesPr(ciDir, String(a.pr))) throw new Error(`--no-ci: ${ciDir} is not a clone of the PR's repository (origin differs), so it cannot say the repo has no CI; run from the clone or pass --repo-dir`);
			if (a["no-ci"] && repoHasCi(ciDir)) throw new Error("--no-ci: this repo has a workflow that runs on pull_request or push, so no checks reported is not \"no CI\"");
			const aw = typeof a["aw-file"] === "string" ? readFileSync(a["aw-file"], "utf8") : null;
			const handback = typeof a["handback-file"] === "string" ? JSON.parse(readFileSync(a["handback-file"], "utf8")) : null;
			// Ready proceed always re-checks the PR's own verify report live, the same discipline --no-ci
			// already applies to the CI claim: never a flag, never a file the caller could forget to pass.
			let proof = null;
			if (a.stage === "ready" && a.decision === "proceed" && !a.backfill) {
				if (!a.pr) throw new Error("Ready proceed needs --pr: state.mjs checks the PR's own verify report live before recording it done");
				proof = await fetchReadyProof({ pr: a.pr, head: a.head, repoDir: ciDir });
				await requireReviewedSnapshot({ pr: a.pr, head: a.head, repoDir: ciDir, reviewed: a["review-receipt"] });
			}
			// The existing-PR skip loophole (adherence fix plan § 3): read this run's own journal, and
			// — best effort, never required — the PR's real createdAt, so record() can refuse a skip on a
			// PR created after this run started that it was not handed, and flag one it was handed. A gh
			// failure (no --pr, no network, not found) degrades to no createdAt signal; the journal's
			// builtPrs check alone still applies.
			let provenance = null;
			let awPlan = null;
			if (a.stage === "build" && a.decision === "skipped" && !a.backfill && /existing pr/i.test(a.reason === true ? "" : a.reason || "")) {
				const journal = readJournal(journalPath());
				let createdAt = null;
				let headRefName = null;
				try {
					if (a.pr) ({ createdAt, headRefName } = JSON.parse(execFileSync("gh", ["pr", "view", String(a.pr), "--json", "createdAt,headRefName"], { encoding: "utf8" })));
				} catch {} // gh unavailable or the PR is gone — provenance falls back to the journal alone
				provenance = journalProvenance(journal, { pr: a.pr, prCreatedAt: createdAt });
				let porcelain = "";
				try {
					if (headRefName) porcelain = execFileSync("git", ["worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
				} catch {} // not a git checkout — cwd alone is searched
				awPlan = findAwPlan(porcelain, headRefName, existsSync, process.cwd());
			}
			const s = record(parse(readBody(a)), { stage: a.stage, decision: a.decision, head: a.head, reason: a.reason === true ? "" : a.reason || "", pr: a.pr, ci, threads, proof, earlyGate: typeof a["gate-file"] === "string" ? gateJsonFrom(readFileSync(a["gate-file"], "utf8")) : null, preflight: typeof a.preflight === "string" ? a.preflight : null, noCi: !!a["no-ci"], backfill: !!a.backfill, aw, provenance, awPlan, kind: typeof a.kind === "string" ? a.kind : null, handback, buildAdapter: handback ? await configuredBuilder(ciDir) : "aw", fromSession: !!a["from-session"], journal: a["from-session"] ? readJournal(journalPath()) : null });
			if (a["from-session"]) markHandedIn(journalPath(), a.pr);
			// Build proceed through aw is the one honest way a PR enters this run's journal: from here on,
			// a later skip/existing-PR record for this same PR (a different session, a confused resume) is
			// refused above instead of silently accepted.
			if (a.stage === "build" && a.decision === "proceed" && !a.backfill && a.pr) markBuilt(journalPath(), a.pr);
			process.stdout.write(`${render(s)}\n`);
			// Deliver is display-only in the state and records no telemetry stage.
			if (STAGES.includes(a.stage) && !a.backfill) {
				const pr = typeof a.pr === "string" ? a.pr : s.pr;
				await markDecision({
					stage: a.stage, decision: a.decision, reason: s.stages[a.stage].reason ?? "",
					pr, ...authors(pr, a.head), memory: typeof a.memory === "string" ? parseMemory(a.memory) : null,
					kind: s.stages[a.stage].kind ?? null, repeat: s.stages[a.stage].repeat ?? null,
				});
			}
		}
		else if (a["approve-risk"]) {
			const prior = parse(readBody(a));
			const s = a.clear ? structuredClone(prior) : recordRiskApproval(prior, { by: a.by, head: a.head, pr: a.pr, source: a.source, note: a.note });
			if (a.clear) {
				if (!s?.risk_approval) throw new Error("no risk approval recorded to clear");
				delete s.risk_approval;
			}
			process.stdout.write(`${render(s)}\n`);
		}
		else if (a["human-verified"]) {
			const prior = parse(readBody(a));
			const s = a.clear ? clearHumanVerified(prior) : recordHumanVerified(prior, { by: a.by, head: a.head, note: typeof a.note === "string" ? a.note : "" });
			process.stdout.write(`${render(s)}\n`);
		} else throw new Error("pass one of --init, --next, --record, --companions, --checkpoint, --resume-step, --approve-risk, --human-verified, --parse, --fetch, --upsert, --self-test");
	} catch (e) {
		if (a.record && e.frictionCode) await markFriction({ pr: a.pr, kind: "mismatch", code: e.frictionCode });
		console.error(`state: ${e.message}`);
		process.exit(2);
	}
}

if (isMain(import.meta.url)) await main();
