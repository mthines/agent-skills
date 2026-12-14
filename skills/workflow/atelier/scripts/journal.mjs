#!/usr/bin/env node
// journal.mjs — the run's own local memory: when this run started, and which PR (if any) it
// itself built, so `state.mjs` can refuse the "existing PR" skip loophole (adherence fix plan § 2
// and § 3: cause 3, "Build is recorded skipped / existing PR for a PR the agent just built",
// and cause 5, "after compaction the agent believes the PR predates this run").
//
// One JSON file per run, beside the telemetry ledger (same resolveRunDir() — the git common dir,
// shared by every worktree of a clone, separated by ATELIER_RUN_DIR for two concurrent runs).
// Never committed, never read by a human; a run that loses it (a fresh checkout, a cleared tmp
// dir) degrades to "cannot verify" rather than refusing forever — see `provenance` below.
//
//   node journal.mjs --ensure                 idempotent: writes { startedAt: now } if the file is
//                                              missing, otherwise leaves it untouched; prints its
//                                              startedAt either way (RUN_JOURNAL: started <iso>)
//   node journal.mjs --mark-built --pr <url>  records that THIS run's Build delegated to aw and got
//                                              this exact PR back (called right after a Build
//                                              `proceed` record); idempotent per PR
//   node journal.mjs --provenance --pr <url> [--pr-created-at <iso>]
//                                              prints one of:
//                                                BUILT_BY_THIS_RUN       — this run's own journal says
//                                                                          it built this PR; a skip
//                                                                          recorded "existing PR" for
//                                                                          it is dishonest
//                                                CREATED_DURING_RUN      — --pr-created-at is after
//                                                                          this run's startedAt, so the
//                                                                          PR cannot predate the run
//                                                                          even if this run's own
//                                                                          journal does not say so
//                                                                          (survives compaction: the
//                                                                          journal file does, the
//                                                                          agent's memory does not)
//                                                HANDED_IN_AFTER_START   — created after startedAt, but
//                                                                          it is the PR this invocation
//                                                                          was handed (`/atelier <pr-url>`,
//                                                                          preflight --pr → markHandedIn):
//                                                                          user-supplied code, recorded
//                                                                          flagged unless aw's brief is
//                                                                          on disk (then refused)
//                                                UNKNOWN                  — no journal (a fresh
//                                                                          checkout, or one never
//                                                                          --ensure'd) and no
//                                                                          --pr-created-at to compare:
//                                                                          cannot verify either way,
//                                                                          so state.mjs does not refuse
//                                                                          on this signal alone
//                                                NOT_THIS_RUN            — a journal exists, names a
//                                                                          different PR (or none), and
//                                                                          --pr-created-at (when given)
//                                                                          predates the run: an honest
//                                                                          existing-PR skip
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isMain, makeTester, parseArgs } from "./lib.mjs";
import { resolveRunDir } from "./telemetry.mjs";

export const JOURNAL_FILE = "run.json";

export function journalPath(runDir = resolveRunDir()) {
	return join(runDir, JOURNAL_FILE);
}

export function readJournal(path) {
	try {
		const j = JSON.parse(readFileSync(path, "utf8"));
		return j && typeof j.startedAt === "string" ? j : null;
	} catch {
		return null;
	}
}

// Idempotent: a run calls this once at Step 0 (preflight.mjs); a second call in the same run (a
// resumed session, a retried preflight) must never reset startedAt, or every provenance check
// below would read the resumed run as starting "now" and miss a PR it built minutes ago.
function writeFreshJournal(path, { fromSession = false } = {}) {
	const j = { v: 1, startedAt: new Date().toISOString(), builtPrs: [], ...(fromSession ? { fromSession: true } : {}) };
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${JSON.stringify(j)}\n`, "utf8");
	return j;
}

export function ensureJournal(path) {
	return readJournal(path) ?? writeFreshJournal(path);
}

// Starts a brand-new run's journal unconditionally, discarding any journal already on disk.
// Call this, never ensureJournal, at the start of a genuinely new run (no existing PR to resume —
// preflight.mjs's own fresh-request path): without it, ensureJournal's idempotence is idempotent
// *forever* in a long-lived checkout (a dev box, a reused orb) — startedAt stays pinned to the very
// first /atelier run that checkout ever did, and builtPrs keeps accumulating PRs from every run
// since, so a later, unrelated run's honest "existing PR" skip can get refused by a stale journal
// that has nothing to do with it (a pr-reviewer finding on this exact file). A run that resumes an
// existing PR must NOT call this — resetting there would wipe the very provenance a resumed run
// after compaction depends on, which is the whole point of this file (adherence fix plan § 2/§ 3,
// cause 5: the journal, not the agent's memory, is what proves a PR's provenance across compaction).
export function resetJournal(path, options) {
	return writeFreshJournal(path, options);
}

// Records the PR this invocation was handed (`/atelier <pr-url>` → preflight --pr). Idempotent, and
// never touches startedAt or builtPrs; resetJournal writes a journal with no handedIn.
export function markHandedIn(path, pr) {
	const j = ensureJournal(path);
	if (j.handedIn === pr) return j;
	const next = { ...j, handedIn: pr };
	writeFileSync(path, `${JSON.stringify(next)}\n`, "utf8");
	return next;
}

export function markBuilt(path, pr) {
	const j = readJournal(path) ?? ensureJournal(path);
	if (j.builtPrs.includes(pr)) return j;
	const next = { ...j, builtPrs: [...j.builtPrs, pr] };
	writeFileSync(path, `${JSON.stringify(next)}\n`, "utf8");
	return next;
}

// The honesty check behind a Build `skipped — existing PR` record (state.mjs calls this). Never
// a hard "no" from absence alone — a journal that was never created (an environment that skipped
// preflight, or a resumed run in a fresh checkout with no tmp state) cannot prove the PR predates
// the run, but it cannot disprove it either, so it reads UNKNOWN rather than silently passing or
// silently failing.
export function provenance(j, { pr, prCreatedAt = null } = {}) {
	if (j?.builtPrs?.includes(pr)) return "BUILT_BY_THIS_RUN";
	if (prCreatedAt && j?.startedAt) {
		const created = Date.parse(prCreatedAt);
		const started = Date.parse(j.startedAt);
		if (Number.isFinite(created) && Number.isFinite(started) && created >= started) return j.handedIn === pr ? "HANDED_IN_AFTER_START" : "CREATED_DURING_RUN";
	}
	if (!j && !prCreatedAt) return "UNKNOWN";
	return "NOT_THIS_RUN";
}

function selfTest() {
	const { t, done } = makeTester("journal");
	const U = "https://github.com/acme/web/pull/41";
	t("provenance: no journal, no pr-created-at → UNKNOWN (cannot verify either way)", provenance(null, { pr: U }) === "UNKNOWN");
	t("provenance: a journal that built this exact PR → BUILT_BY_THIS_RUN, even with no --pr-created-at", provenance({ startedAt: "2026-01-01T00:00:00Z", builtPrs: [U] }, { pr: U }) === "BUILT_BY_THIS_RUN");
	t("provenance: a journal that built a different PR, no --pr-created-at → NOT_THIS_RUN", provenance({ startedAt: "2026-01-01T00:00:00Z", builtPrs: ["https://x/pull/9"] }, { pr: U }) === "NOT_THIS_RUN");
	t("provenance: --pr-created-at after the run started → CREATED_DURING_RUN, even with an empty journal", provenance({ startedAt: "2026-01-01T00:00:00Z", builtPrs: [] }, { pr: U, prCreatedAt: "2026-01-01T00:05:00Z" }) === "CREATED_DURING_RUN");
	t("provenance: --pr-created-at before the run started → NOT_THIS_RUN (an honest existing PR)", provenance({ startedAt: "2026-01-01T00:05:00Z", builtPrs: [] }, { pr: U, prCreatedAt: "2026-01-01T00:00:00Z" }) === "NOT_THIS_RUN");
	t("provenance: created after start and handed in → HANDED_IN_AFTER_START", provenance({ startedAt: "2026-01-01T00:00:00Z", builtPrs: [], handedIn: U }, { pr: U, prCreatedAt: "2026-01-01T00:05:00Z" }) === "HANDED_IN_AFTER_START");
	t("provenance: created after start, a different PR handed in → CREATED_DURING_RUN", provenance({ startedAt: "2026-01-01T00:00:00Z", builtPrs: [], handedIn: "https://x/pull/9" }, { pr: U, prCreatedAt: "2026-01-01T00:05:00Z" }) === "CREATED_DURING_RUN");
	t("provenance: built by this run wins over handed in → BUILT_BY_THIS_RUN", provenance({ startedAt: "2026-01-01T00:00:00Z", builtPrs: [U], handedIn: U }, { pr: U, prCreatedAt: "2026-01-01T00:05:00Z" }) === "BUILT_BY_THIS_RUN");
	t("provenance: no journal but --pr-created-at given with nothing to compare → NOT_THIS_RUN (no journal startedAt to compare against)", provenance(null, { pr: U, prCreatedAt: "2026-01-01T00:00:00Z" }) === "NOT_THIS_RUN");

	const dir = mkdtempSync(join(tmpdir(), "atelier-journal-"));
	try {
		const path = journalPath(dir);
		t("journalPath lives beside the telemetry ledger, inside runDir", path === join(dir, JOURNAL_FILE));
		t("readJournal on a missing file is null, never throws", readJournal(path) === null);
		const j1 = ensureJournal(path);
		t("ensureJournal writes startedAt and an empty builtPrs on first call", typeof j1.startedAt === "string" && j1.builtPrs.length === 0);
		const j2 = ensureJournal(path);
		t("ensureJournal is idempotent: a second call never resets startedAt", j2.startedAt === j1.startedAt);
		const j3 = markBuilt(path, U);
		t("markBuilt records the PR", j3.builtPrs.includes(U));
		t("markBuilt does not touch startedAt", j3.startedAt === j1.startedAt);
		const j4 = markBuilt(path, U);
		t("markBuilt is idempotent: the same PR is not added twice", j4.builtPrs.filter((p) => p === U).length === 1);
		t("a PR this run's own journal built now provenances BUILT_BY_THIS_RUN", provenance(readJournal(path), { pr: U }) === "BUILT_BY_THIS_RUN");
		t("existsSync sees the file this module just wrote", existsSync(path));

		// The pr-reviewer finding on this exact file: ensureJournal's idempotence is idempotent
		// FOREVER in a long-lived checkout, so a brand-new, unrelated run that only calls ensureJournal
		// would inherit the first run's stale startedAt and accumulated builtPrs. resetJournal is what a
		// fresh request (no PR to resume) must call instead, so this run starts with a clean slate.
		const h1 = markHandedIn(path, U);
		t("markHandedIn records the handed-in PR and keeps startedAt", h1.handedIn === U && h1.startedAt === j1.startedAt);
		t("markHandedIn is idempotent and keeps builtPrs", markHandedIn(path, U).builtPrs.length === h1.builtPrs.length && readJournal(path).handedIn === U);
		const beforeReset = readJournal(path);
		t("setup: before reset, the journal still carries the earlier run's PR and old startedAt", beforeReset.builtPrs.includes(U));
		const j5 = resetJournal(path);
		t("resetJournal discards the earlier run's builtPrs entirely", j5.builtPrs.length === 0);
		t("resetJournal clears handedIn", readJournal(path).handedIn === undefined);
		t("resetJournal always writes a fresh ISO timestamp", typeof j5.startedAt === "string" && !Number.isNaN(Date.parse(j5.startedAt)));
		t("after reset, the earlier run's PR no longer provenances BUILT_BY_THIS_RUN (a stale journal can no longer falsely refuse this PR's honest existing-PR skip)", provenance(readJournal(path), { pr: U }) !== "BUILT_BY_THIS_RUN");
		t("after reset, ensureJournal sees the fresh file and does not reset it again (idempotent from here on, same as before)", ensureJournal(path).startedAt === j5.startedAt);
		resetJournal(path, { fromSession: true });
		t("session adoption authorization survives journal reads and binding its PR", readJournal(path).fromSession === true && markHandedIn(path, U).fromSession === true);
		resetJournal(path);
		t("a later normal run cannot inherit session adoption authorization", !readJournal(path).fromSession);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return done();
}

function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a["self-test"]) process.exit(selfTest());
	const path = journalPath();
	if (a.ensure) {
		const j = ensureJournal(path);
		console.log(`RUN_JOURNAL: started ${j.startedAt}`);
		return;
	}
	if (a["mark-built"]) {
		if (typeof a.pr !== "string" || !a.pr) {
			console.error("journal: --mark-built needs --pr <url>");
			process.exit(2);
		}
		const j = markBuilt(path, a.pr);
		console.log(`RUN_JOURNAL: built ${a.pr} (started ${j.startedAt})`);
		return;
	}
	if (a.provenance) {
		if (typeof a.pr !== "string" || !a.pr) {
			console.error("journal: --provenance needs --pr <url>");
			process.exit(2);
		}
		const j = readJournal(path);
		console.log(provenance(j, { pr: a.pr, prCreatedAt: typeof a["pr-created-at"] === "string" ? a["pr-created-at"] : null }));
		return;
	}
	console.error("journal: pass one of --ensure, --mark-built, --provenance, --self-test");
	process.exit(2);
}

if (isMain(import.meta.url)) main();
