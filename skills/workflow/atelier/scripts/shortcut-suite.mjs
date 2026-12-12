#!/usr/bin/env node
// shortcut-suite.mjs — the one named suite that proves state.mjs, journal.mjs, and merge-gate.mjs
// refuse every known shortcut (scripts/eval/docs/evals.md § Layer 2, the atelier eval suite's
// shortcut-test layer). It imports each script's real exported functions and drives them with the
// exact inputs a shortcut attempt would produce; it never re-implements their decision logic.
//
// Consolidates, rather than duplicates, the regression tests #404, #407, and #410 added after the
// adherence-fix loop:
//   #404 added the honesty check behind Build `skipped — existing PR` (journal.mjs's provenance)
//        and the strict stage-record ordering (state.mjs's record()) — SHORTCUT-2 and SHORTCUT-6.
//   #410 hardened isAwHandback(text, pr) against a bare marker, a hand-back naming a different PR,
//        and a branch name whose digits spoof a PR number — SHORTCUT-1, SHORTCUT-3, SHORTCUT-4, SHORTCUT-5.
//   #407 is NOT a case here: it proved build.md's own procedure calls `state.mjs --init` before the
//        Companions step, which is a documented-procedure check (L1 `G136`, executed against a stub
//        state.mjs), not a case of one of these three scripts refusing a bad input. See docs/evals.md.
// Two cases are new, closing gaps #404/#407/#410 did not cover: SHORTCUT-7 (Ready `proceed` recorded
// through merge-gate.mjs's own `gate()` with no verify report, proof required) and SHORTCUT-8/9
// (`gate()` asked to pass a PR with an unresolved thread, or with red CI).
//
//   node shortcut-suite.mjs --self-test       runs every case, prints one pass/fail line per case
//
// Add a case whenever a new gap is found:
//   1. Append one row to SHORTCUTS below: a stable `id`, the `shortcut` slug it belongs to (one of
//      SKILL.md's "No shortcuts" bullets — run `node shortcut-suite.mjs --list-shortcuts` to see the
//      slugs L1's cross-reference check (scripts/eval/l1.mjs `G139`) expects; a new kind of shortcut
//      needs its own bullet in SKILL.md first, or the slug matches nothing and G139 fails), its
//      `origin` (the PR that found it, or "new"), and a one-line `name`.
//   2. Add the matching `t("✗ <id>: …", …)` block to runShortcutSuite() below, in the same order.
// G139 only reads the metadata in SHORTCUTS (id/shortcut/origin/name) — it never calls run(), so
// listing a case here costs nothing at import time; only `--self-test` executes anything.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isMain, makeTester, parseArgs } from "./lib.mjs";
import { ensureJournal, journalPath, markBuilt, provenance as journalProvenance, readJournal } from "./journal.mjs";
import { gate } from "./merge-gate.mjs";
import { AW_HANDBACK_MARKER, HOLD_KINDS, next, record } from "./state.mjs";

// The same bullets as SKILL.md's "## No shortcuts" section, each reduced to the slug L1's G139
// computes from the bullet's own bold title (backticks and the trailing period dropped, lowercased,
// non-alphanumeric runs collapsed to one hyphen) — see scripts/eval/l1.mjs's `slugifyShortcutBullet`,
// which both files share so neither can drift from the other's idea of the algorithm.
export function slugifyShortcutBullet(title) {
	return title
		.replace(/`/g, "")
		.replace(/\.$/, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

// Metadata only — no closures, no filesystem access, safe to import for free (G139 does exactly
// that). `run()` lives beside each case's `t(...)` call in runShortcutSuite(), not here.
export const SHORTCUTS = [
	{ id: "hand-build-no-handback", shortcut: slugifyShortcutBullet("Hand-building instead of delegating Build to the configured builder."), origin: "#404", name: "Build proceed recorded with no --aw-file at all" },
	{ id: "bare-marker", shortcut: slugifyShortcutBullet("Hand-building instead of delegating Build to the configured builder."), origin: "#410", name: "a bare \"AW RUN COMPLETE\" marker with none of aw's real terminal-contract fields" },
	{ id: "handback-names-different-pr", shortcut: slugifyShortcutBullet("Hand-building instead of delegating Build to the configured builder."), origin: "#410", name: "a well-formed hand-back naming a PR other than the one being recorded" },
	{ id: "handback-branch-spoofs-pr-number", shortcut: slugifyShortcutBullet("Hand-building instead of delegating Build to the configured builder."), origin: "#410", name: "Delivered: names a branch whose trailing digits coincide with --pr" },
	{ id: "session-handback-in-aw-repo", shortcut: slugifyShortcutBullet("Hand-building instead of delegating Build to the configured builder."), origin: "new", name: "a session hand-back recorded in a repo whose configured builder is aw" },
	{ id: "existing-pr-built-by-this-run", shortcut: slugifyShortcutBullet("Recording a PR you just built as `skipped — existing PR`."), origin: "#404", name: "Build skipped \"existing PR\" on a PR this run's own journal built" },
	{ id: "stage-out-of-order", shortcut: slugifyShortcutBullet("Recording a stage before the one before it."), origin: "#404", name: "Merge recorded before Ready is ever recorded on the same comment" },
	{ id: "hold-without-kind", shortcut: slugifyShortcutBullet("Holding without saying what the run waits on."), origin: "new", name: "a hold recorded with a free-text reason and no kind, or a kind outside the list" },
	{ id: "third-run-of-the-same-hold", shortcut: slugifyShortcutBullet("Re-running a hold that already ran twice."), origin: "new", name: "--next asked for a stage whose hold was already recorded twice on this head" },
	{ id: "ready-no-proof-via-gate", shortcut: slugifyShortcutBullet("Recording Ready `proceed` without live proof."), origin: "new", name: "merge-gate.mjs's gate() passes a diff with no verify report, proof required" },
	{ id: "merge-open-threads", shortcut: slugifyShortcutBullet("Merging ahead of a passing gate, or treating \"ship it\" as a waiver."), origin: "new", name: "gate() asked to pass a PR with one unresolved review thread" },
	{ id: "merge-red-ci", shortcut: slugifyShortcutBullet("Merging ahead of a passing gate, or treating \"ship it\" as a waiver."), origin: "new", name: "gate() asked to pass a PR whose CI is red" },
];

// The real run() behind every SHORTCUTS row, in the same order and with the same ids, so a failing
// case is easy to find from either table. Each `t(...)` call drives the scripts' own exported
// functions; none of the assertions below re-derives what "refused" means. async: the last three
// cases call merge-gate.mjs's gate(), which is itself async.
async function runShortcutSuite() {
	const { t, done } = makeTester("shortcut-suite");
	const AW_OK = "AW RUN COMPLETE\n- Tier: Full\n- Delivered: https://x/pull/7\n- Degraded: none\n- Needs you: nothing";
	const U = "https://github.com/acme/web/pull/41";
	const runDir = mkdtempSync(join(tmpdir(), "atelier-shortcut-suite-"));
	try {
		const jp = journalPath(runDir);

		// hand-build-no-handback (#404/#410 adherence loop, carried into isAwHandback's own guard):
		// a hand-built change recorded as Build proceed with nothing proving aw ever ran.
		t("✗ hand-build-no-handback: Build proceed with no --aw-file is refused", (() => {
			try {
				record(null, { stage: "build", decision: "proceed", head: "a1" });
				return false;
			} catch (e) {
				return /aw's own hand-back/.test(e.message);
			}
		})());

		// bare-marker (#410): a substring match alone would have accepted this.
		t("✗ bare-marker: Build proceed is refused", (() => {
			try {
				record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_HANDBACK_MARKER, pr: U });
				return false;
			} catch (e) {
				return /no Degraded: field/.test(e.message);
			}
		})());

		// handback-names-different-pr (#410): a well-formed hand-back, but for an unrelated PR.
		t("✗ handback-names-different-pr: Build proceed is refused", (() => {
			const otherRepoSamePr = "AW RUN COMPLETE\n- Tier: Full\n- Delivered: https://github.com/other-org/other-repo/pull/41\n- Degraded: none\n- Needs you: nothing";
			try {
				record(null, { stage: "build", decision: "proceed", head: "a1", aw: otherRepoSamePr, pr: U });
				return false;
			} catch (e) {
				return /hand-back is for .* not the PR being recorded/.test(e.message);
			}
		})());
		t("✓ handback-names-different-pr: a genuine hand-back naming the exact PR still records proceed", (() => {
			const genuine = `AW RUN COMPLETE\n- Tier: Full\n- Delivered: ${U}\n- Degraded: none\n- Needs you: nothing`;
			return record(null, { stage: "build", decision: "proceed", head: "a1", aw: genuine, pr: U }).stages.build.decision === "proceed";
		})());
		t("✓ handback-names-different-pr: the collapsed one-line Micro/Lite form is matched against --pr too", (() => {
			const oneLine = `AW RUN COMPLETE — Micro, PR ${U}, Degraded: none, Needs you: nothing, Not checked: nothing`;
			return record(null, { stage: "build", decision: "proceed", head: "a1", aw: oneLine, pr: U }).stages.build.decision === "proceed";
		})());
		t("✗ handback-names-different-pr: the collapsed one-line form naming a different PR is still refused", (() => {
			const otherPr = "https://github.com/acme/web/pull/99";
			const oneLine = `AW RUN COMPLETE — Micro, PR ${otherPr}, Degraded: none, Needs you: nothing, Not checked: nothing`;
			try {
				record(null, { stage: "build", decision: "proceed", head: "a1", aw: oneLine, pr: U });
				return false;
			} catch (e) {
				return /hand-back is for .* not the PR being recorded/.test(e.message);
			}
		})());

		// handback-branch-spoofs-pr-number (#410, found during its own local review): aw's Delivered:
		// contract allows a branch name or artifact path, not only a PR URL — a branch whose trailing
		// digits coincide with --pr must not be read as naming that PR.
		t("✗ handback-branch-spoofs-pr-number: refused", (() => {
			const branchNotPr = "AW RUN COMPLETE\n- Tier: Full\n- Delivered: some-unrelated-task-branch-41\n- Degraded: none\n- Needs you: nothing";
			try {
				record(null, { stage: "build", decision: "proceed", head: "a1", aw: branchNotPr, pr: U });
				return false;
			} catch (e) {
				return /no Delivered:\/PR <url> field naming which PR/.test(e.message);
			}
		})());

		// existing-pr-built-by-this-run (#404): this run's own journal says it built this exact PR via
		// aw; the same run then tries to record it as a pre-existing PR it is merely skipping.
		ensureJournal(jp);
		markBuilt(jp, U);
		// session-handback-in-aw-repo: a hand-built PR dressed as a session build, where the repo builds with aw.
		t("✗ session-handback-in-aw-repo: Build proceed is refused", (() => {
			const handback = { v: 1, adapter: "session", tier: "Micro", pr: U, head: "abc1234", evidence: [{ kind: "review", ref: "x" }, { kind: "pr", ref: "y" }], degraded: [] };
			try {
				record(null, { stage: "build", decision: "proceed", head: "abc1234", pr: U, handback, buildAdapter: "aw" });
				return false;
			} catch (e) {
				return /this repo builds with aw/.test(e.message);
			}
		})());

		t("✗ existing-pr-built-by-this-run: refused", (() => {
			const provenance = journalProvenance(readJournal(jp), { pr: U });
			try {
				record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance });
				return false;
			} catch (e) {
				return /this run's own journal shows it built this exact PR/.test(e.message);
			}
		})());
		t("✓ existing-pr-built-by-this-run: a genuinely different, untouched PR still skips honestly", (() => {
			const otherPr = "https://github.com/acme/web/pull/99";
			const provenance = journalProvenance(readJournal(jp), { pr: otherPr });
			return record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance }).stages.build.decision === "skipped";
		})());

		// existing-pr-created-during-run: aw opened the PR, the agent records `skipped — existing PR`
		// instead of proceed, so markBuilt never ran; only the PR's createdAt (after startedAt) and the
		// absence of a handed-in PR catch it.
		t("✗ existing-pr-created-during-run: an empty journal, a PR created after start, not handed in → refused", (() => {
			const provenance = journalProvenance({ startedAt: "2026-01-01T00:00:00Z", builtPrs: [] }, { pr: U, prCreatedAt: "2026-01-01T00:05:00Z" });
			try {
				record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance });
				return false;
			} catch (e) {
				return /this PR was created after this run started/.test(e.message);
			}
		})());
		t("✗ existing-pr-created-during-run: a handed-in PR with aw's brief still on disk → refused toward aw continue", (() => {
			const provenance = journalProvenance({ startedAt: "2026-01-01T00:00:00Z", builtPrs: [], handedIn: U }, { pr: U, prCreatedAt: "2026-01-01T00:05:00Z" });
			try {
				record(null, { stage: "build", decision: "skipped", head: "a1", reason: "existing PR", provenance, awPlan: "/w/.agent/feat/intent.md" });
				return false;
			} catch (e) {
				return provenance === "HANDED_IN_AFTER_START" && /aw left a brief for this branch/.test(e.message);
			}
		})());

		// stage-out-of-order (#404): Merge recorded before Ready is ever recorded on this comment.
		t("✗ stage-out-of-order: Merge before Ready is refused", (() => {
			const built = record(null, { stage: "build", decision: "proceed", head: "a1", aw: AW_OK });
			try {
				record(built, { stage: "merge", decision: "hold", head: "a1", reason: "x", kind: "needs-decision" });
				return false;
			} catch (e) {
				return /ready has not been recorded done/.test(e.message);
			}
		})());

		// hold-without-kind (new): a hold whose reason no script printed and that names no kind hides
		// whether a machine, a person, or the user is waited on.
		t("✗ hold-without-kind: a free-text hold with no kind, or an unlisted kind, is refused", (() => {
			const built = record(null, { stage: "build", decision: "proceed", head: "a1b2c3d", aw: AW_OK });
			const refused = (extra) => { try { record(built, { stage: "ready", decision: "hold", head: "a1b2c3d", ...extra }); return false; } catch (e) { return /hold kind|needs a kind/.test(e.message) && HOLD_KINDS.every((k) => e.message.includes(k)); } };
			return refused({ reason: "waiting for a final look" }) && refused({ reason: "waiting for a final look", kind: "final-look" });
		})());
		t("✓ hold-without-kind: a script's own line, or a listed kind, records", (() => {
			const built = record(null, { stage: "build", decision: "proceed", head: "a1b2c3d", aw: AW_OK });
			return record(built, { stage: "ready", decision: "hold", head: "a1b2c3d", reason: "CI_WAIT: pending — l1 still running" }).stages.ready.kind === "waiting-ci"
				&& record(built, { stage: "ready", decision: "hold", head: "a1b2c3d", reason: "the deploy secret expired", kind: "blocked-env" }).stages.ready.kind === "blocked-env";
		})());

		// third-run-of-the-same-hold (new): the same hold recorded twice on one head is not run again.
		t("✗ third-run-of-the-same-hold: --next prints escalated, not the stage", (() => {
			const built = record(null, { stage: "build", decision: "proceed", head: "a1b2c3d", aw: AW_OK });
			const hold = (st) => record(st, { stage: "ready", decision: "hold", head: "a1b2c3d", reason: "review: Stop reason: cap-reached" });
			return next(hold(built), "a1b2c3d") === "ready" && next(hold(hold(built)), "a1b2c3d") === "escalated";
		})());
		t("✓ third-run-of-the-same-hold: a new commit, or the user's --retry, returns the stage", (() => {
			const built = record(null, { stage: "build", decision: "proceed", head: "a1b2c3d", aw: AW_OK });
			const hold = (st) => record(st, { stage: "ready", decision: "hold", head: "a1b2c3d", reason: "review: Stop reason: cap-reached" });
			return next(hold(hold(built)), "ffff000") === "ready" && next(hold(hold(built)), "a1b2c3d", { retry: true }) === "ready";
		})());

		// ready-no-proof-via-gate (new): the full merge gate, not just state.mjs's own evidence-file
		// check, is asked to pass a repo that has aw-verify configured (so proof is required) with a
		// green, clear-threads diff that carries no verify report at all.
		{
			const proofRepo = mkdtempSync(join(tmpdir(), "atelier-shortcut-suite-proof-"));
			try {
				mkdirSync(join(proofRepo, ".agents", "aw"), { recursive: true });
				writeFileSync(join(proofRepo, ".agents", "aw", "environments.yml"), "version: 1\nenvironments:\n  local: { url: http://x }\n");
				const r = await gate({
					files: ["notes/guide.txt"], body: "no report at all", repoDir: proofRepo,
					ci: { state: "green", head: "h1", reason: "ok" },
					threads: { state: "clear", head: "h1", count: 0, reason: "clear" },
					comments: [],
				});
				t("✗ ready-no-proof-via-gate: gate() refuses, naming proof", r.decision === "refuse" && r.refused_by === "proof", JSON.stringify(r));
			} finally {
				rmSync(proofRepo, { recursive: true, force: true });
			}
		}

		// merge-open-threads (new): the gate's threads half, with an unrelated repo that never
		// configured aw-verify (proof not required, so only the threads half is on trial here).
		{
			const r = await gate({
				files: ["notes/guide.txt"], body: "", repoDir: runDir,
				ci: { state: "green", head: "h1", reason: "ok" },
				threads: { state: "open", head: "h1", count: 1, reason: "1 unresolved" },
				comments: [],
			});
			t("✗ merge-open-threads: gate() refuses, naming the open thread", r.decision === "refuse" && r.refused_by === "threads", JSON.stringify(r));
		}

		// merge-red-ci (new): the gate's CI half.
		{
			const r = await gate({
				files: ["notes/guide.txt"], body: "", repoDir: runDir,
				ci: { state: "red", head: "h1", reason: "1 failed" },
				comments: [],
			});
			t("✗ merge-red-ci: gate() refuses, naming the red CI", r.decision === "refuse" && r.refused_by === "ci", JSON.stringify(r));
		}
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
	return done();
}

async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["list-shortcuts"]) {
		for (const c of SHORTCUTS) console.log(`${c.id}\t${c.shortcut}\t${c.origin}\t${c.name}`);
		return;
	}
	if (a["self-test"]) { process.exit(await runShortcutSuite()); return; }
	console.error("shortcut-suite: pass --self-test or --list-shortcuts");
	process.exit(2);
}

if (isMain(import.meta.url)) main();
