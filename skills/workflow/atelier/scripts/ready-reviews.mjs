import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { CONFIG_FILE, parseRepoConfig, repoOfPr } from "./config.mjs";
import { isMain, parseArgs } from "./lib.mjs";

const submitted = new Set(["APPROVED", "COMMENTED", "CHANGES_REQUESTED"]);

export function matchReviews(sources, reviews, head) {
	const pending = [];
	const matched = new Map();
	for (const { login, contains } of sources) {
		const matches = reviews.filter(review =>
			review.user?.login?.toLowerCase() === login.toLowerCase() &&
			review.commit_id === head && submitted.has(review.state) &&
			(!contains || review.body?.includes(contains))
		);
		if (!matches.length) pending.push(login);
		for (const review of matches) matched.set(review.id, review);
	}
	const ordered = [...matched.values()].sort((a, b) => a.id - b.id);
	const contents = ordered.map(({ id, state, body }) => [id, state, body]);
	const receipt = createHash("sha256").update(JSON.stringify([head, contents])).digest("hex");
	return { head, pending, ids: ordered.map(review => review.id).join(","), receipt };
}

// A person's latest non-comment review is APPROVED: the same "standing approval" GitHub counts, so the
// repo's dismiss-stale-approvals setting decides whether a later push cancels it.
export function standingPersonApproval(reviews) {
	const latest = new Map();
	for (const review of reviews) if (review.user?.login && review.state !== "COMMENTED") latest.set(review.user.login, review);
	return [...latest.values()].find(review => review.state === "APPROVED" && review.user.type === "User");
}

export function pullEndpoint({ url, number }) {
	return `repos/${repoOfPr(url)}/pulls/${number}`;
}

const configQuery = `query($owner: String!, $repo: String!, $head: GitObjectID!, $path: String!) {
	repository(owner: $owner, name: $repo) {
		commit: object(oid: $head) { oid }
		config: object(expression: $path) { ... on Blob { text isTruncated } }
	}
}`;

export async function snapshot({ pr, head, repoDir }, readGitHub) {
	const gh = readGitHub ?? (args => JSON.parse(execFileSync("gh", args, { cwd: repoDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })));
	const view = gh(["pr", "view", String(pr), "--json", "url,number,headRefOid,reviewDecision"]);
	if (!head || view.headRefOid !== head) throw new Error("PR head changed; restart review on " + view.headRefOid);
	const [owner, repo] = repoOfPr(view.url).split("/");
	const { repository } = gh(["api", "graphql", "-f", "query=" + configQuery, "-f", "owner=" + owner,
		"-f", "repo=" + repo, "-f", "head=" + head, "-f", "path=" + head + ":" + CONFIG_FILE]).data;
	if (repository?.commit?.oid !== head) throw new Error("cannot read repository configuration at " + head);
	if (repository.config === null) return null;
	if (typeof repository.config?.text !== "string" || repository.config.isTruncated) throw new Error("cannot read complete " + CONFIG_FILE);
	const sources = (await parseRepoConfig(repository.config.text)).stages?.ready?.review_sources;
	if (!sources) return null;
	const endpoint = pullEndpoint(view);
	const pages = gh(["api", "--paginate", "--slurp", endpoint + "/reviews?per_page=100"]);
	const live = gh(["api", endpoint]);
	if (!head || live.head.sha !== head) throw new Error("PR head changed; restart review on " + live.head.sha);
	if (live.draft) throw new Error("external review waits for a ready-for-review PR");
	const reviews = pages.flat();
	const result = matchReviews(sources, reviews, head);
	// A person's approval stands in for reviewers that have not reached this head; GitHub's own decision must agree.
	const approver = result.pending.length && view.reviewDecision === "APPROVED" ? standingPersonApproval(reviews) : null;
	if (!approver) return result;
	const receipt = createHash("sha256").update(JSON.stringify([result.receipt, "approved-by", approver.id])).digest("hex");
	return { ...result, pending: [], waivedBy: approver.user.login, receipt };
}

export async function requireReviewedSnapshot(options) {
	const result = await snapshot(options);
	if (!result) return;
	if (result.pending.length) throw new Error("waiting for review from " + result.pending.join(", "));
	if (result.receipt !== options.reviewed) throw new Error("review content changed or --review-receipt missing; read the current reviews before recording Ready");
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
