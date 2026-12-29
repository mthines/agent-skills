#!/usr/bin/env node
// overlap.mjs — which open PRs contain or conflict with each other? (merge-prs SKILL.md Step 1)
//
// GitHub reports `mergeable` for each PR alone against its base, so it shows neither a fork PR that
// carries another PR's commits nor two PRs that conflict once one of them is merged.
//
//   node overlap.mjs <owner/repo> <clone-dir> <n> <n> ...
//   node overlap.mjs --self-test
//
// Clones into <clone-dir> when it is missing or empty, and refuses a folder whose `origin` is another repository.
// Fetches each head as pr-<n> and its base as base-<n>, and never checks one out.
// Prints `stack: #<child> contains #<parent>` and `conflict: #<a> x #<b> — <files>`, then `OVERLAP: <s> stacked, <c> conflicting`.
// A PR that targets another PR's branch may get no `stack:` line; its baseRefName already names the parent.
// A parent commit whose subject was reworded after the child branched is not recognised as shared.
// Exit: 0 when the comparison ran, 2 on an error.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Compares every pair of the pr-<n> branches in <dir>; returns the report's lines, the summary last.
function compare(dir, prs) {
	const git = (...args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
	// The commits a PR adds to its base, by author email, author date, and subject: a rebase or an amend changes a
	// commit's id but keeps these three.
	const commits = (n) => {
		const log = git("log", "--no-merges", "--format=%ae %at %s", `base-${n}..pr-${n}`);
		if (log.status !== 0) throw new Error(`commits of #${n}: ${log.error?.message ?? log.stderr}`);
		return new Set(log.stdout.split("\n").filter(Boolean));
	};
	const own = new Map(prs.map((n) => [n, commits(n)]));
	// The parent is the PR that adds only the shared commits. When it moved after the child branched, no PR does, and the
	// lowest number that has them all is the parent. Two children of one parent are not a stack on each other.
	const stackOf = (a, b) => {
		const shared = [...own.get(a)].filter((id) => own.get(b).has(id));
		if (!shared.length) return null;
		const holders = prs.filter((n) => shared.every((id) => own.get(n).has(id))).sort((x, y) => x - y);
		const parent = holders.find((n) => own.get(n).size === shared.length) ?? holders[0];
		return parent === a ? [b, a] : parent === b ? [a, b] : null;
	};
	const stacks = [];
	const conflicts = [];
	for (const [i, a] of prs.entries()) {
		for (const b of prs.slice(i + 1)) {
			const pair = stackOf(a, b);
			if (pair) {
				stacks.push(`stack: #${pair[0]} contains #${pair[1]}`);
				continue;
			}
			// Exit 1 is a conflict; line 1 is the tree, then the conflicted files up to a blank line.
			const merge = git("merge-tree", "--write-tree", "--name-only", `pr-${a}`, `pr-${b}`);
			if (merge.status === 0) continue;
			if (merge.status !== 1) throw new Error(`git merge-tree #${a} #${b}: ${merge.stderr.trim()}`);
			const lines = merge.stdout.split("\n").slice(1);
			conflicts.push(`conflict: #${a} x #${b} — ${lines.slice(0, lines.indexOf("")).join(", ")}`);
		}
	}
	return [...stacks, ...conflicts, `OVERLAP: ${stacks.length} stacked, ${conflicts.length} conflicting`];
}

function selfTest() {
	const dir = mkdtempSync(join(tmpdir(), "overlap-"));
	try {
		const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
		const commit = (branch, from, file, text) => {
			git("checkout", "-q", "-B", branch, from);
			writeFileSync(join(dir, file), text);
			git("add", file);
			// The text keeps subjects distinct: two commits made in the same second would otherwise count as one.
			git("commit", "-q", "-m", `${branch}: ${text.trim()}`);
		};
		git("init", "-q");
		writeFileSync(join(dir, "a.txt"), "base\n");
		git("add", "a.txt");
		git("commit", "-q", "-m", "base");
		git("branch", "base");
		commit("pr-1", "base", "a.txt", "one\n");
		commit("pr-2", "pr-1", "b.txt", "stacked on 1\n");
		commit("pr-3", "base", "a.txt", "three\n");
		commit("pr-4", "base", "c.txt", "independent\n");
		// #5 gets a commit after #6 and #7 branched from it.
		commit("pr-5", "base", "d.txt", "five\n");
		commit("pr-6", "pr-5", "e.txt", "stacked on 5\n");
		commit("pr-7", "pr-5", "f.txt", "also stacked on 5\n");
		commit("pr-5", "pr-5", "d.txt", "five, fixed\n");
		// #8 and #9 share only commits of their own base, a release branch.
		commit("release", "base", "r.txt", "release\n");
		commit("pr-8", "release", "g.txt", "eight\n");
		commit("pr-9", "release", "h.txt", "nine\n");
		// #11 branches from #10 and merges the newer base; #10 is then rebased onto that base.
		commit("newer", "base", "n.txt", "newer\n");
		commit("pr-10", "base", "i.txt", "ten\n");
		commit("pr-11", "pr-10", "j.txt", "stacked on 10\n");
		git("merge", "-q", "--no-edit", "newer");
		git("rebase", "-q", "newer", "pr-10");
		// #12 is amended with another file after #13 branched from it.
		commit("pr-12", "base", "k.txt", "twelve\n");
		commit("pr-13", "pr-12", "l.txt", "stacked on 12\n");
		git("checkout", "-q", "pr-12");
		writeFileSync(join(dir, "m.txt"), "added by the amend\n");
		git("add", "m.txt");
		git("commit", "-q", "--amend", "--no-edit");
		for (let n = 1; n <= 13; n++) git("branch", `base-${n}`, n === 8 || n === 9 ? "release" : n === 10 || n === 11 ? "newer" : "base");
		// The child is listed before its parent, so the direction comes from the commits, not the order.
		const got = compare(dir, ["2", "1", "3", "4", "6", "5", "7", "8", "9", "11", "10", "13", "12"]).join("\n");
		const want = ["stack: #2 contains #1", "stack: #6 contains #5", "stack: #7 contains #5", "stack: #11 contains #10", "stack: #13 contains #12", "conflict: #2 x #3 — a.txt", "conflict: #1 x #3 — a.txt", "OVERLAP: 5 stacked, 2 conflicting"].join("\n");
		if (got !== want) throw new Error(`want:\n${want}\ngot:\n${got}`);
		cloneDirTest(dir, git);
		console.log("overlap self-test: ok (compare, clone-dir)");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Runs the script itself with a stub `gh` that clones from <dir>/hub: PRs #1 and #2 conflict in o/wanted, and do not in o/other.
function cloneDirTest(dir, git) {
	const hub = (repo, two) => {
		git("init", "-q", "--bare", "-b", "main", join(dir, "hub", repo));
		git("push", "-q", join(dir, "hub", repo), "base:refs/heads/main", "pr-1:refs/pull/1/head", `${two}:refs/pull/2/head`);
	};
	hub("o/wanted", "pr-3");
	hub("o/other", "pr-4");
	mkdirSync(join(dir, "bin"));
	writeFileSync(join(dir, "bin", "gh"), `#!/bin/sh\nif [ "$1" = repo ]; then git clone -q "${dir}/hub/$3" "$4"; else echo main; fi\n`, { mode: 0o755 });
	const run = (repo, cloneDir) => {
		const r = spawnSync(process.execPath, [process.argv[1], repo, cloneDir, "1", "2"], { encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` } });
		return `exit ${r.status}: ${(r.stdout + r.stderr).trim()}`;
	};
	const expect = (what, got, want) => {
		if (got !== want) throw new Error(`${what}\nwant:\n${want}\ngot:\n${got}`);
	};
	const outer = join(dir, "outer");
	git("clone", "-q", join(dir, "hub", "o/other"), outer);
	const inner = join(outer, "scratch");
	mkdirSync(inner);
	const compared = "exit 0: conflict: #1 x #2 — a.txt\nOVERLAP: 0 stacked, 1 conflicting";
	expect("empty folder inside another checkout", run("o/wanted", inner), compared);
	expect("second run into the same clone, named in another case", run("O/Wanted", inner), compared);
	expect("checkout of another repo", run("o/wanted", outer), `exit 2: overlap: ${outer} is not a clone of o/wanted (its origin is o/other); pass an empty or missing directory`);
	expect("branches in the other checkout", spawnSync("git", ["-C", outer, "branch", "--list", "pr-*"], { encoding: "utf8" }).stdout, "");
}

function main(argv) {
	if (argv[0] === "--self-test") return selfTest();
	const [repo, dir, ...rest] = argv;
	const prs = rest.map((n) => n.replace(/^#/, ""));
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !dir || !prs.length || prs.some((n) => !/^\d+$/.test(n))) {
		throw new Error("usage: overlap.mjs <owner/repo> <clone-dir> <n> <n> ...");
	}
	const quiet = { stdio: ["ignore", "ignore", "inherit"] };
	if (!existsSync(dir) || !readdirSync(dir).length) {
		execFileSync("gh", ["repo", "clone", repo, dir, "--", "--quiet"], quiet);
	} else {
		// Inside another checkout, git answers for that repository, and its own PRs would be compared without an error.
		// Only owner/repo is kept from the URL: it may be HTTPS or SSH, and may hold a token.
		const url = spawnSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8" }).stdout.trim();
		const origin = url.replace(/(\.git)?\/*$/, "").split(/[/:]/).slice(-2).join("/");
		if (origin.toLowerCase() !== repo.toLowerCase()) {
			throw new Error(`${dir} is not a clone of ${repo} (its origin is ${origin || "not set"}); pass an empty or missing directory`);
		}
	}
	const base = (n) => execFileSync("gh", ["pr", "view", n, "-R", repo, "--json", "baseRefName", "--jq", ".baseRefName"], { encoding: "utf8" }).trim();
	const refs = prs.flatMap((n) => [`+pull/${n}/head:refs/heads/pr-${n}`, `+refs/heads/${base(n)}:refs/heads/base-${n}`]);
	execFileSync("git", ["-C", dir, "fetch", "--quiet", "origin", ...refs], quiet);
	console.log(compare(dir, prs).join("\n"));
}

try {
	main(process.argv.slice(2));
} catch (e) {
	console.error(`overlap: ${e.message}`);
	process.exit(2);
}
