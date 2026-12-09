import { execFileSync } from "node:child_process";
import { readRepoConfig, repoOfPr } from "./config.mjs";
import { isMain, parseArgs } from "./lib.mjs";

const submitted = new Set(["APPROVED", "COMMENTED", "CHANGES_REQUESTED"]);

export function matchReviews(sources, reviews, head) {
	const pending = [];
	const ids = new Set();
	for (const { login, contains } of sources) {
		const matches = reviews.filter(review =>
			review.user?.login?.toLowerCase() === login.toLowerCase() &&
			review.commit_id === head && submitted.has(review.state) &&
			(!contains || review.body?.includes(contains))
		);
		if (!matches.length) pending.push(login);
		for (const review of matches) ids.add(review.id);
	}
	return { head, pending, ids: [...ids].sort((a, b) => a - b).join(",") };
}

export function pullEndpoint({ url, number }) {
	return `repos/${repoOfPr(url)}/pulls/${number}`;
}

export async function snapshot({ pr, head, repoDir }) {
	const sources = (await readRepoConfig(repoDir))?.stages?.ready?.review_sources;
	if (!sources) return null;
	const gh = args => JSON.parse(execFileSync("gh", args, { cwd: repoDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
	const endpoint = pullEndpoint(gh(["pr", "view", String(pr), "--json", "url,number"]));
	const pages = gh(["api", "--paginate", "--slurp", endpoint + "/reviews?per_page=100"]);
	const live = gh(["api", endpoint]);
	if (!head || live.head.sha !== head) throw new Error("PR head changed; restart review on " + live.head.sha);
	if (live.draft) throw new Error("external review waits for a ready-for-review PR");
	return matchReviews(sources, pages.flat(), head);
}

export async function requireReviewedSnapshot(options) {
	const result = await snapshot(options);
	if (!result) return;
	if (result.pending.length) throw new Error("waiting for review from " + result.pending.join(", "));
	if (result.ids !== options.reviewed) throw new Error("review set changed or --review-ids missing; read the current reviews before recording Ready");
}

if (isMain(import.meta.url)) {
	try {
		const args = parseArgs(process.argv.slice(2));
		console.log(JSON.stringify(await snapshot({ pr: args.pr, head: args.head, repoDir: args["repo-dir"] ?? process.cwd() })));
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
