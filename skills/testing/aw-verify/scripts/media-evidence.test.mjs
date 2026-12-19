#!/usr/bin/env node
// media-evidence.test.mjs — a UI diff that changes a rendering file carries screenshots for a human to approve,
// or says why it needs none; the Storybook witness plans one still per changed story, scaled to the change.
//
//   node media-evidence.test.mjs                 run every case
//   node media-evidence.test.mjs <case> [...]    run the named cases; an unknown name fails
//   node media-evidence.test.mjs --self-test     every case (L1 G114)
//
// Exit 0 when every case run printed what it expects, 1 otherwise.

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mediaGrid, mediaProblems, renderResults, splice, uploadViaFallbackCommand, withBlock } from "./verify-comment.mjs";
import { mediaNeed } from "./media-need.mjs";
import { planStories } from "./story-plan.mjs";

const HEAD = "9f0a4c1bbbb";
const INTENT = "<details open><summary>📋 Acceptance criteria — 1 criterion · 1 ✅</summary>\n\n| | Criterion | Checked |\n| :-- | :-- | :-- |\n| ✅&nbsp;AC‑1 | the board lists nine states | ui · test |\n\n</details>";
const aggregate = (extra = "") => `## ✅ Verified — the board lists nine states\n\nAll sealed test commands pass.\n\n${extra}<details><summary>Details</summary>\n\nmore\n\n</details>\n\n<sub>\`${HEAD.slice(0, 7)}\` · local · 0 findings · updated {{UPDATED}}</sub>`;
const bodyWith = (extra, details = "") => withBlock("t", splice(splice("", "intent", INTENT), "aggregate", aggregate(extra).replace("more", `more${details}`), { head: HEAD }));
const SHOT = `![Default · AC-1 · ${HEAD.slice(0, 7)}](https://github.com/user-attachments/assets/aaaa-bbbb)\n\n`;
const RENDERED = { rendered: true };

// What a `stories.tsx` file looks like to the planner: a title and one export per state.
const STORIES = `import type { Meta, StoryObj } from "@storybook/react";\nconst meta = { title: "Workshop/Designs/Workflow runs panel", component: Board } satisfies Meta<typeof Board>;\nexport default meta;\ntype Story = StoryObj<typeof meta>;\nexport const NeedsAttention: Story = { args: { n: 1 } };\nexport const Default: Story = { args: {} };\nexport const NoRuns: Story = { args: { runs: [] } };\n`;
const many = (n) => STORIES.split("\n").slice(0, 4).join("\n") + "\n" + Array.from({ length: n }, (_, i) => `export const State${i}: Story = {};`).join("\n") + "\n";
const UI = { include: ["components/ui/**"], mode: "replace" };

const CASES = {
	// AC-1: only a changed rendering file inside the UI surface asks for media; logic, tests and non-UI files never do.
	need: () => {
		const n = (files) => mediaNeed({ files, surface: UI });
		const css = n(["components/ui/src/a/a.css"]);
		const tsx = n(["components/ui/src/a/a.tsx"]);
		const story = n(["components/ui/src/a/a.stories.tsx"]);
		const hook = n(["components/ui/src/a/use-a.ts"]);
		const test = n(["components/ui/src/a/a.test.tsx", "components/ui/src/a/a.interactions.test.tsx"]);
		const backend = n(["components/api/src/a.tsx"]);
		const mixed = n(["components/ui/src/a/use-a.ts", "components/ui/src/a/a.tsx", "components/ui/src/a/a.test.tsx"]);
		return ["css tsx story hook-no test-no backend-no mixed-only-tsx none-no", [
			css.required ? "css" : "", tsx.required ? "tsx" : "", story.required ? "story" : "",
			!hook.required && hook.reason === "no rendered change" ? "hook-no" : `hook:${JSON.stringify(hook)}`,
			!test.required ? "test-no" : "", !backend.required ? "backend-no" : "",
			mixed.required && mixed.files.join() === "components/ui/src/a/a.tsx" ? "mixed-only-tsx" : `mixed:${mixed.files}`,
			!n([]).required ? "none-no" : "",
		].join(" ")];
	},

	// AC-2: a UI diff with a rendering file and no media in the aggregate fails; media, or a stated reason, passes.
	gate: () => {
		const none = mediaProblems(bodyWith(""), [], RENDERED);
		const shot = mediaProblems(bodyWith(SHOT), [], RENDERED);
		const said = mediaProblems(bodyWith("", "\n\nmedia: not needed — the change only moves a keyboard handler"), [], RENDERED);
		const bareSaid = mediaProblems(bodyWith("", "\n\nmedia: not needed — "), [], RENDERED);
		const notRendered = mediaProblems(bodyWith(""), [], { rendered: false });
		const failedUpload = mediaProblems(bodyWith("", "\n\nscreenshot not attached (upload failed: 404)"), [], RENDERED);
		const noReport = mediaProblems("no report here", [], RENDERED);
		return ["none-fails names-both shot-passes said-passes bare-reason-fails not-rendered-passes upload-failure-fails no-report-fails", [
			none.length === 1 ? "none-fails" : `none:${none.length}`,
			/screenshot/i.test(none[0]) && /media: not needed — <reason>/.test(none[0]) ? "names-both" : `msg:${none[0]}`,
			shot.length === 0 ? "shot-passes" : `shot:${shot}`,
			said.length === 0 ? "said-passes" : `said:${said}`,
			bareSaid.length === 1 ? "bare-reason-fails" : `bare:${bareSaid.length}`,
			notRendered.length === 0 ? "not-rendered-passes" : `nr:${notRendered}`,
			failedUpload.length === 1 && /upload/i.test(failedUpload[0]) ? "upload-failure-fails" : `up:${failedUpload}`,
			noReport.length === 1 ? "no-report-fails" : `nr:${noReport.length}`,
		].join(" ")];
	},

	// AC-3: a results file can state why no media is needed, and a media item can carry a link to the live state.
	render: () => {
		const crit = [{ id: "AC-1", kind: "ui", target: "/a", statement: "the board lists nine states", proof: "test" }];
		const base = { headline: "the board lists nine states", summary: "All pass.", approach: "sealed commands", env: "local", head: HEAD, criteria: { "AC-1": { status: "✅", how: "test" } } };
		const said = renderResults({ ...base, media_not_needed: "copy-only change" }, crit);
		const linked = mediaGrid({ ...base, media: [{ file: "https://github.com/user-attachments/assets/aaaa", ac: "AC-1", caption: "Default", link: "https://sb.test/?path=/story/x--default" }] }, ["AC-1"], crit).join("\n");
		const video = mediaGrid({ ...base, media: [{ file: "https://github.com/user-attachments/assets/vvvv", video: true, ac: "AC-1", caption: "Flow", link: "https://sb.test/?path=/story/x--flow" }] }, ["AC-1"], crit).join("\n");
		return ["reason-line reason-passes link-shot link-video", [
			/^media: not needed — copy-only change$/m.test(said) ? "reason-line" : "no-line",
			mediaProblems(withBlock("t", splice(splice("", "intent", INTENT), "aggregate", said, { head: HEAD })), [], RENDERED).length === 0 ? "reason-passes" : "reason-fails",
			linked.includes("](https://sb.test/?path=/story/x--default)") && /alt="Default · AC-1 · 9f0a4c1/.test(linked) ? "link-shot" : `link:${linked}`,
			video.includes("(https://sb.test/?path=/story/x--flow)") ? "link-video" : `video:${video}`,
		].join(" ")];
	},

	// AC-4: on an Amp host the bundled amp-publish.sh stands in for an unset media.upload_command, only after GitHub's 404.
	upload: async () => {
		const dir = mkdtempSync(join(tmpdir(), "amp-"));
		const bin = join(dir, "bin"); mkdirSync(bin);
		writeFileSync(join(bin, "amp"), "#!/bin/sh\necho https://files.amp.test/shot.png\n"); chmodSync(join(bin, "amp"), 0o755);
		const file = join(dir, "shot.png"); writeFileSync(file, "png");
		const saved = { PATH: process.env.PATH, cmd: process.env.AW_MEDIA_UPLOAD_COMMAND };
		const log = () => {};
		delete process.env.AW_MEDIA_UPLOAD_COMMAND;
		process.env.PATH = `${bin}:${saved.PATH}`;
		const after404 = await uploadViaFallbackCommand(file, "image/png", log, { githubStatus: 404 });
		const noStatus = await uploadViaFallbackCommand(file, "image/png", log);
		const after403 = await uploadViaFallbackCommand(file, "image/png", log, { githubStatus: 403 });
		process.env.PATH = "/usr/bin:/bin";
		const noAmp = await uploadViaFallbackCommand(file, "image/png", log, { githubStatus: 404 });
		process.env.PATH = saved.PATH;
		process.env.AW_MEDIA_UPLOAD_COMMAND = "echo https://custom.test/x.png";
		const custom = await uploadViaFallbackCommand(file, "image/png", log, { githubStatus: 404 });
		saved.cmd === undefined ? delete process.env.AW_MEDIA_UPLOAD_COMMAND : (process.env.AW_MEDIA_UPLOAD_COMMAND = saved.cmd);
		return ["amp-after-404 not-without-404 not-after-403 not-without-amp config-wins", [
			after404 === "https://files.amp.test/shot.png" ? "amp-after-404" : `a404:${after404}`,
			noStatus === null ? "not-without-404" : `ns:${noStatus}`,
			after403 === null ? "not-after-403" : `a403:${after403}`,
			noAmp === null ? "not-without-amp" : `na:${noAmp}`,
			custom === "https://custom.test/x.png" ? "config-wins" : `cfg:${custom}`,
		].join(" ")];
	},

	// AC-5: the planner turns a changed stories file into one still per changed story, Default first, capped at 8.
	plan: () => {
		const added = planStories({ files: [{ path: "components/ui/src/b/b.stories.tsx", source: STORIES, added: true }], storybook: "https://sb.test", criteria: [{ id: "AC-1", kind: "ui", target: "Workshop/Designs/Workflow runs panel", proof: "test" }], head: HEAD });
		const edited = planStories({ files: [{ path: "components/ui/src/b/b.stories.tsx", source: STORIES, changedLines: [6] }], storybook: "https://sb.test", criteria: [], head: HEAD });
		const meta = planStories({ files: [{ path: "components/ui/src/b/b.stories.tsx", source: STORIES, changedLines: [2] }], storybook: "https://sb.test", criteria: [], head: HEAD });
		const big = planStories({ files: [{ path: "components/ui/src/b/b.stories.tsx", source: many(12), added: true }], storybook: "https://sb.test", criteria: [], head: HEAD });
		const ids = added.stills.map((s) => s.id);
		const withFlow = planStories({ files: [{ path: "a.stories.tsx", source: STORIES, added: true }], storybook: "https://sb.test", criteria: [{ id: "AC-2", kind: "ui", target: "/x", proof: "ui" }], head: HEAD });
		const tricky = planStories({ files: [{ path: "a/hi.stories.tsx", source: 'const meta = { component: X };\nexport default meta;\nexport const HTMLView: Story = { args: { title: "hi" } };\n', added: true }], storybook: "https://sb.test", criteria: [], head: HEAD });
		return ["ids default-first link-and-iframe provenance edited-one meta-all cap-8 recording acronym-and-args-title", [
			ids.join() === "workshop-designs-workflow-runs-panel--default,workshop-designs-workflow-runs-panel--needs-attention,workshop-designs-workflow-runs-panel--no-runs" ? "ids" : `ids:${ids}`,
			added.stills[0].name === "Default" ? "default-first" : `first:${added.stills[0].name}`,
			added.stills[1].link === "https://sb.test/?path=/story/workshop-designs-workflow-runs-panel--needs-attention" && added.stills[1].iframe === "https://sb.test/iframe.html?id=workshop-designs-workflow-runs-panel--needs-attention&viewMode=story" ? "link-and-iframe" : `link:${added.stills[1].link}`,
			added.stills.every((s) => s.ac === "AC-1" && s.caption.includes(` · AC-1 · ${HEAD.slice(0, 7)}`)) ? "provenance" : `prov:${added.stills[0].caption}`,
			edited.stills.length === 1 && edited.stills[0].name === "Default" ? "edited-one" : `edited:${edited.stills.map((s) => s.name)}`,
			meta.stills.length === 3 ? "meta-all" : `meta:${meta.stills.length}`,
			big.stills.length === 8 && big.capped === 4 ? "cap-8" : `big:${big.stills.length}/${big.capped}`,
			withFlow.recording === true && added.recording === false ? "recording" : `rec:${withFlow.recording}/${added.recording}`,
			tricky.stills[0].id === "hi--html-view" ? "acronym-and-args-title" : `tricky:${tricky.stills[0].id}`,
		].join(" ")];
	},

	// AC-6: the CLI reads the diff, prints one MEDIA line, and the verify-comment flag it feeds is a known one.
	cli: () => {
		const script = join(fileURLToPath(new URL(".", import.meta.url)), "media-need.mjs");
		const run = (...a) => spawnSync(process.execPath, [script, ...a], { encoding: "utf8" });
		const yes = run("--files", "components/ui/src/a/a.css,README.md", "--surface-json", JSON.stringify(UI));
		const no = run("--files", "components/ui/src/a/use-a.ts", "--surface-json", JSON.stringify(UI));
		return ["required not-needed exit-0", [
			/^MEDIA: required — 1 rendered file: components\/ui\/src\/a\/a\.css$/m.test(yes.stdout) ? "required" : `yes:${yes.stdout}`,
			/^MEDIA: not needed \(no rendered change\)$/m.test(no.stdout) ? "not-needed" : `no:${no.stdout}`,
			yes.status === 0 && no.status === 0 ? "exit-0" : `exit:${yes.status}/${no.status}`,
		].join(" ")];
	},
};

async function main() {
	const argv = process.argv.slice(2).filter((a) => a !== "--self-test");
	const names = argv.length ? argv : Object.keys(CASES);
	let bad = 0;
	for (const name of names) {
		if (!CASES[name]) { console.log(`FAIL ${name}: unknown case`); bad++; continue; }
		let want, got;
		try { [want, got] = await CASES[name](); } catch (e) { console.log(`FAIL ${name}: ${e.message}`); bad++; continue; }
		if (want === got) console.log(`ok ${name}`);
		else { console.log(`FAIL ${name}\n  want: ${want}\n  got:  ${got}`); bad++; }
	}
	process.exit(bad ? 1 : 0);
}
main();
