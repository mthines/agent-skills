import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { planHash } from "./rollback.mjs";

assert.ok(process.argv.slice(2).every((arg) => arg === "--self-test"), "Usage: node rollback.test.mjs [--self-test]");

// The public interface: `atelier.mjs rollback …` against a PR body held in a file.
const HERE = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "atelier-rollback-"));
const plan = { kind: "sql", covers: ["db/migrations/00133_swap_pk.sql"], order: "data-first", lossless: true, window: "until the first row is written with the new key", sql: "alter table t drop constraint t_pkey;\nalter table t add primary key (old_id);" };
const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const OTHER = "b1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const body = join(dir, "pr.md");
const draft = join(dir, "rollback.md");
const marks = join(dir, "marks.txt");

const cli = (...args) => spawnSync(process.execPath, [join(HERE, "atelier.mjs"), "rollback", ...args, "--repo-dir", dir], { cwd: dir, encoding: "utf8", env: { ...process.env, ATELIER_TELEMETRY: "off" } });
const writeDraft = (p) => writeFileSync(draft, `Draft for review:\n\n\`\`\`json\n${JSON.stringify(p, null, 2)}\n\`\`\`\n`);
const config = (test) => {
	mkdirSync(join(dir, ".agents", "aw"), { recursive: true });
	writeFileSync(join(dir, ".agents", "aw", "atelier.yml"), `version: 1\nstages:\n  merge:\n    rollback:\n      test: ${test}\n`);
};
// The repo's test command: proves it received the plan file, the PR, and the head it was asked to test.
writeFileSync(join(dir, "check.mjs"), `import { readFileSync, appendFileSync } from "node:fs";
const sql = readFileSync(process.env.ROLLBACK_PLAN, "utf8");
if (!sql.includes("add primary key (old_id)")) process.exit(1);
appendFileSync(${JSON.stringify(marks)}, process.env.ROLLBACK_HEAD + " " + process.env.ROLLBACK_PR + "\\n");
`);
config("node check.mjs");
const tail = (r) => r.stdout.trim().split("\n").pop();

try {
	// Publish: one region, the plan's hash, the author's text kept, and no Tested: line yet.
	writeFileSync(body, "Swap the primary key of t.\n\nSecond paragraph.\n");
	writeDraft(plan);
	let r = cli("--publish", "--body-file", body, "--draft", draft);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(tail(r), `PUBLISHED: rollback plan (sql, plan:${planHash(plan).slice(0, 12)})`);
	let text = readFileSync(body, "utf8");
	assert.ok(text.startsWith("Swap the primary key of t.\n\nSecond paragraph.\n"));
	assert.equal(text.match(/<!-- rollback:v1 -->/g).length, 1);
	assert.ok(text.includes(`Plan: ${planHash(plan)}`));
	r = cli("--check", "--body-file", body, "--head", HEAD);
	assert.equal(r.status, 1);
	assert.match(tail(r), /^ROLLBACK: problem — the plan has no Tested: line/);

	// Run: the repo's command sees the plan, the PR and the head; a pass at that head writes Tested:.
	r = cli("--run", "--body-file", body, "--head", HEAD);
	assert.equal(r.status, 0, r.stderr);
	assert.match(tail(r), /^ROLLBACK: test passed — Tested: a1b2c3d plan:/);
	assert.equal(readFileSync(marks, "utf8"), `${HEAD} \n`);
	text = readFileSync(body, "utf8");
	assert.ok(text.includes(`Tested: ${HEAD} plan:${planHash(plan).slice(0, 12)} — run: node check.mjs exit 0`));
	assert.equal(cli("--check", "--body-file", body, "--head", HEAD).status, 0);
	// A different head is not tested.
	r = cli("--check", "--body-file", body, "--head", OTHER);
	assert.equal(r.status, 1);
	assert.match(tail(r), /tested at a1b2c3d but the head is b1b2c3d/);

	// A failing test writes nothing.
	const fresh = join(dir, "fresh.md");
	writeFileSync(fresh, "x\n");
	cli("--publish", "--body-file", fresh, "--draft", draft);
	config("node -e \"process.exit(1)\"");
	r = cli("--run", "--body-file", fresh, "--head", HEAD);
	assert.equal(r.status, 1);
	assert.equal(tail(r), "ROLLBACK: test failed (exit 1)");
	assert.ok(!readFileSync(fresh, "utf8").includes("Tested:"));
	config("node check.mjs");

	// Changing the plan clears Tested:; editing the published JSON by hand is caught.
	writeDraft({ ...plan, window: "one hour" });
	assert.equal(cli("--publish", "--body-file", body, "--draft", draft).status, 0);
	text = readFileSync(body, "utf8");
	assert.ok(!text.includes("Tested:"));
	assert.equal(text.match(/<!-- rollback:v1 -->/g).length, 1);
	assert.match(tail(cli("--check", "--body-file", body, "--head", HEAD)), /no Tested: line/);
	writeFileSync(body, text.replace("one hour", "one year"));
	assert.match(tail(cli("--check", "--body-file", body, "--head", HEAD)), /edited after it was published/);
	// --run refuses the edited plan and writes nothing, so only --publish can bless an edit.
	const edited = readFileSync(body, "utf8");
	r = cli("--run", "--body-file", body, "--head", HEAD);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /the plan was edited after it was published: run rollback\.mjs --publish again/);
	assert.equal(readFileSync(body, "utf8"), edited);
	assert.match(tail(cli("--check", "--body-file", body, "--head", HEAD)), /edited after it was published/);

	// Hand-edited Tested: for an older plan does not count.
	writeDraft(plan);
	cli("--publish", "--body-file", body, "--draft", draft);
	cli("--run", "--body-file", body, "--head", HEAD);
	const tested = readFileSync(body, "utf8");
	writeDraft({ ...plan, window: "two days" });
	cli("--publish", "--body-file", body, "--draft", draft);
	const forged = readFileSync(body, "utf8").replace(/(Plan: .*\n)/, `$1${tested.match(/Tested: .*\n/)[0]}`);
	writeFileSync(body, forged);
	assert.match(tail(cli("--check", "--body-file", body, "--head", HEAD)), /Tested: line is for an older plan/);

	// A region inside a code fence, or with a marker not alone on its line, is ignored; publishing appends a real one.
	const fenced = join(dir, "fenced.md");
	const region = readFileSync(body, "utf8").match(/<!-- rollback:v1 -->[\s\S]*<!-- \/rollback:v1 -->/)[0];
	writeFileSync(fenced, `Docs:\n\n~~~md\n${region}\n~~~\n\nand inline <!-- rollback:v1 --> text <!-- /rollback:v1 -->\n`);
	assert.match(tail(cli("--check", "--body-file", fenced)), /^ROLLBACK: missing — the PR body has no rollback:v1 region/);
	writeDraft(plan);
	assert.equal(cli("--publish", "--body-file", fenced, "--draft", draft).status, 0);
	assert.equal(readFileSync(fenced, "utf8").split("\n").filter((l) => l === "<!-- rollback:v1 -->").length, 2);
	assert.match(tail(cli("--check", "--body-file", fenced)), /no Tested: line/);

	// An unpublishable draft is refused; kind none needs a reason and no test.
	r = cli("--publish", "--body-file", fresh, "--draft", (writeDraft({ ...plan, lossless: false }), draft));
	assert.equal(r.status, 2);
	assert.match(r.stderr, /a lossy plan must list what it loses/);
	writeDraft({ kind: "none", covers: ["db/migrations/00133_swap_pk.sql"] });
	assert.match(cli("--publish", "--body-file", fresh, "--draft", draft).stderr, /kind none needs a reason/);
	writeDraft({ kind: "none", covers: ["db/migrations/00133_swap_pk.sql"], reason: "the drop cannot be undone" });
	assert.equal(cli("--publish", "--body-file", fresh, "--draft", draft).status, 0);
	assert.equal(tail(cli("--check", "--body-file", fresh, "--head", HEAD)), "ROLLBACK: ok — none");

	// In a git checkout, --run tests only the commit the tree is at, for a body and a draft alike.
	const repo = join(dir, "checkout");
	mkdirSync(join(repo, ".agents", "aw"), { recursive: true });
	writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  merge:\n    rollback:\n      test: node -e \"0\"\n");
	const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).stdout.trim();
	git("init", "-q");
	git("add", ".");
	git("commit", "-qm", "init");
	const at = git("rev-parse", "HEAD");
	const inRepo = (...args) => spawnSync(process.execPath, [join(HERE, "atelier.mjs"), "rollback", ...args, "--repo-dir", repo], { cwd: repo, encoding: "utf8", env: { ...process.env, ATELIER_TELEMETRY: "off" } });
	const repoBody = join(dir, "repo.md");
	writeFileSync(repoBody, "x\n");
	writeDraft(plan);
	cli("--publish", "--body-file", repoBody, "--draft", draft);
	for (const source of [["--body-file", repoBody], ["--draft", draft]]) {
		r = inRepo("--run", ...source, "--head", OTHER);
		assert.equal(r.status, 2, source[0]);
		assert.ok(r.stderr.includes(at) && r.stderr.includes(OTHER), r.stderr);
	}
	assert.ok(!readFileSync(repoBody, "utf8").includes("Tested:"));
	r = inRepo("--run", "--body-file", repoBody, "--head", at.slice(0, 7));
	assert.equal(r.status, 0, r.stderr);
	assert.ok(readFileSync(repoBody, "utf8").includes(`Tested: ${at.slice(0, 7)} plan:`));

	// An uppercase --head is stored lowercase, which is the only form the gate reads back.
	r = inRepo("--run", "--body-file", repoBody, "--head", at.toUpperCase());
	assert.equal(r.status, 0, r.stderr);
	assert.equal(tail(inRepo("--check", "--body-file", repoBody, "--head", at)), "ROLLBACK: ok — sql, tested at " + at.slice(0, 7));
	// A tracked file changed since the commit: the test would not be running on --head.
	writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  merge:\n    rollback:\n      test: node -e \"0\"\n# edited\n");
	r = inRepo("--run", "--body-file", repoBody, "--head", at);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /uncommitted changes/);

	// With no --pr, --body-file, or --draft, the run reads .agent/<branch>/rollback.md, so a command need not name it.
	writeFileSync(join(repo, ".agents", "aw", "atelier.yml"), "version: 1\nstages:\n  merge:\n    rollback:\n      test: node -e \"0\"\n");
	git("commit", "-q", "-a", "-m", "configure the test");
	const branch = git("rev-parse", "--abbrev-ref", "HEAD");
	const head = git("rev-parse", "HEAD");
	r = inRepo("--run", "--head", head);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /pass --pr <url> or --body-file/);
	mkdirSync(join(repo, ".agent", branch), { recursive: true });
	writeFileSync(join(repo, ".agent", branch, "rollback.md"), `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`\n`);
	r = inRepo("--run", "--head", head);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(tail(r), "ROLLBACK: test passed");
	console.log("rollback: --run with no source reads the branch draft");

	// Extract writes what the test would read; a run with no configured test is a usage error.
	const out = join(dir, "plan.sql");
	assert.equal(cli("--extract", "--body-file", body, "--out", out).status, 0);
	assert.equal(readFileSync(out, "utf8"), `${plan.sql}\n`);
	rmSync(join(dir, ".agents"), { recursive: true, force: true });
	r = cli("--run", "--body-file", body, "--head", HEAD);
	assert.equal(r.status, 2);
	assert.match(r.stderr, /stages\.merge\.rollback\.test/);
	console.log("rollback: publish, run, stamp, staleness, fences, and refusals pass");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
