# Agent Skills

> Write what done means, then prove it before merge.
> Skills for coding agents, kept only where evals show they help.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Agent Skills spec](https://img.shields.io/badge/spec-Agent%20Skills-7c3aed)](https://agentskills.io/)
[![Skills](https://img.shields.io/badge/skills-49-0a7)](#all-skills)
[![Agents](https://img.shields.io/badge/agents-3-0a7)](#all-skills)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-supported-d97706)](https://claude.com/claude-code)

![The intent core: Intent writes sealed criteria, any builder builds to them, Prove checks only what is sealed, Review judges each finding once, and Ship merges behind a gate. A fast lane remembers what a run fixed and moves proven lessons into repo files.](./docs/assets/core-flow.png)

Every change starts with a short contract in the PR: one `Done:` line, a few acceptance criteria, each with the way it is proven, and a `Door:` line that says whether a revert undoes it.
The contract is sealed before the first edit, so it cannot drift to fit the code.
Everything after that, building, proving, reviewing, and merging, works against those criteria and nothing else.

The skills install into Claude Code, Amp, Cursor, Codex, Gemini CLI, Copilot, Windsurf, OpenCode, and any other [Agent Skills](https://agentskills.io)-compatible tool.

```bash
git clone https://github.com/mthines/agent-skills.git
cd agent-skills && bash scripts/sync-symlinks.sh
```

## The core

```text
Add dark mode, all the way to a PR
```

| Stage | What happens | Skills |
| ----- | ------------ | ------ |
| **Intent** | Writes the criteria and seals them. A task profile adds the criteria a kind of change always needs: a UI component checks layout at narrow widths and reuses your tokens, an endpoint follows existing patterns and ships every CRUD verb. | [`intent`](./skills/workflow/intent/SKILL.md) |
| **Build** | Builds until every sealed test command passes, in small loops. Stuck three rounds on one criterion, it stops with `BLOCKED:` instead of guessing. Any builder works; `aw` is the default. | [`aw`](./skills/workflow/aw/SKILL.md) |
| **Prove** | Proves only the criteria that need a running app: the browser on your local stack or the preview, then the telemetry from web event to database. Screenshots and recordings land on the PR. | [`aw-verify`](./skills/testing/aw-verify/SKILL.md) · [`ui-verify`](./skills/testing/ui-verify/SKILL.md) · [`telemetry-verify`](./skills/testing/telemetry-verify/SKILL.md) |
| **Review** | A reviewer that did not write the code reads the diff against the criteria and judges each finding once. A fix that would break a sealed criterion is declined, and the criteria it touches are proven again before push. | [`review-loop`](./skills/quality/review-loop/SKILL.md) · [`pr-review`](./skills/quality/pr-review/SKILL.md) · [`implement-suggestion`](./skills/workflow/implement-suggestion/SKILL.md) |
| **Ship** | Writes a PR that shows what changed, why, and the proof with media at a glance. `atelier` merges only when every criterion has proof. | [`create-pr`](./skills/delivery/create-pr/SKILL.md) · [`atelier`](./skills/workflow/atelier/README.md) · [`deployment-verify`](./skills/testing/deployment-verify/SKILL.md) |

Your repo adds its own rules where the work happens.
`AGENTS.md` files on the changed path are read during the build, a profile in `.agents/intent/profiles/` adds criteria for a kind of task, and a lens in `.agents/review/lenses/` has the reviewer check your rules on your paths.

**Fast lane memory.**
When a run fixes a failure, it can record the lesson in [LoreKit](https://lorekit.io) and read it on the next run.
A lesson that keeps proving itself moves into `AGENTS.md`, a lens, or a profile by PR, so the repo files stay the source of truth.
Without a LoreKit connection, nothing changes.

## Measured, not assumed

Every skill here has to earn its place in the context window.
Each one runs with and without itself on hard, real-usage cases; skills that changed nothing were deleted or folded into the skill that calls them.

- **`aw` beats a plain Claude Code run.** On three real tickets, each pair blind-judged by two reviewers, `aw` won 10 of 12 judgements. Every win came from a defect its review caught that the plain run shipped. It costs about 1.5–2× a plain run. Method and runs: [PR #241](https://github.com/mthines/agent-skills/pull/241).
- **Over 400 KB less prompt.** Seven skills and three agents cut, and the reviewer's prompt went from 202 KB to 60 KB. [PR #241](https://github.com/mthines/agent-skills/pull/241).
- **The core got smaller around one contract.** The review flow lost 27k lines, specs and a second browser agent were deleted, and the criteria-grading eval scores 18 of 18 on Claude Sonnet 5.5. [PR #450](https://github.com/mthines/agent-skills/pull/450).
- **`/polish simplify` went from 0.73 to 1.00** on planted-defect evals, and the rewritten `ux` ranked first on 3 of 3 real audits against the old skill and no skill. [PR #241](https://github.com/mthines/agent-skills/pull/241).

## atelier <sup>experimental</sup>

<img src="./skills/workflow/atelier/assets/mascot/shipped.png" width="64" align="right" alt="atelier's mascot, a painter in a beret">

[`/atelier`](./skills/workflow/atelier/README.md) takes a request, or a PR that already exists, all the way to a merged PR, then checks `main`'s pipeline for the merge commit.
The builder is a config, so it runs with `aw` or any other builder.

![atelier: merges when it can prove it, hands off when it can't. Build and review, Verify, Merge behind a gate, Deliver by watching main's pipeline, then Roll out with deployment-verify. Any stage can stop with one box on the PR, and /atelier <pr> resumes there.](./skills/workflow/atelier/assets/atelier-flow.png)

```text
/atelier Add a CSV export to the reports page
/atelier https://github.com/owner/repo/pull/123
/atelier review https://github.com/owner/repo/pull/123   # someone else's PR: criteria, review, proof; never merges
/atelier setup
```

1. **Build and review.** Runs the configured builder, then the review loop until the diff is clean.
2. **Verify.** Undrafts the PR, waits for real CI, gets it green with [`prepare`](./skills/delivery/prepare/SKILL.md), resolves every review thread, and requires proof for every criterion.
3. **Merge.** A script gate refuses an open review thread and a user-visible change that needs a rollout without a feature-flag contract, then squash-merges.
4. **Deliver.** Reads `main`'s pipeline for the merge commit, fixes a red one once, and reverts the merge when the fix stays red.

One sticky comment on the PR shows where the run is, and re-running `/atelier <pr>` resumes at the first incomplete stage.
It never flips a flag or deploys: after the merge it tells you how to roll the change out.

## All skills

| Skill | What it does |
| ----- | ------------ |
| **`workflow/`** | *End-to-end orchestrators* |
| [`intent`](./skills/workflow/intent/SKILL.md) | The core contract: sealed acceptance criteria in the PR, each with its proof. Its script lints, seals, runs the test commands, and after a fix lists only the criteria to prove again. |
| [`aw`](./skills/workflow/aw/SKILL.md) | Builds one change to a draft PR: worktree, sealed criteria, build until green, one fresh-eyes review. |
| [`/atelier`](./skills/workflow/atelier/README.md) | Takes a request or a PR to a merged PR behind a script gate, then checks `main`'s pipeline. Experimental. |
| [`/implement-suggestion`](./skills/workflow/implement-suggestion/SKILL.md) | Applies review comments, one commit each, and never contradicts a sealed criterion. |
| [`/improve`](./skills/workflow/improve/SKILL.md) | Finds improvement hypotheses in your telemetry, and after a human approves one and it ships, judges the deployed result against a baseline. |
| **`quality/`** | *Code, tests, plans, AI apps* |
| [`/pr-review`](./skills/quality/pr-review/SKILL.md) | One read-only review of a PR. A `REVIEW.md` in any directory briefs the reviewer; settings live in [`.agents/review/config.yaml`](./agents/shared/rules/review-config.md). |
| [`/review-loop`](./skills/quality/review-loop/SKILL.md) | Reviews, fixes, and resolves a PR's threads until it converges; with no PR, it reviews the local branch. |
| [`/fit`](./skills/quality/fit/SKILL.md) | Asks whether a change or plan takes the best approach, and names a better one only when it clearly wins. |
| [`/polish`](./skills/quality/polish/SKILL.md) | Pre-PR cleanup: simplifies the changed code and prunes noise comments. |
| [`impact-map`](./skills/quality/impact-map/SKILL.md) | An impact-first view of a PR: a verdict, one diagram, and the decisions a reviewer must make. |
| [`critical`](./skills/quality/critical/SKILL.md) | A hostile pre-mortem of a plan or diff, with a steelman alternative. |
| [`confidence`](./skills/quality/confidence/SKILL.md) | Scores how sure you can be that the work meets the requirement. |
| [`tdd`](./skills/quality/tdd/SKILL.md) | Strict red-green-refactor, then checks each test exercises the production code. |
| [`verify-behavior`](./skills/quality/verify-behavior/SKILL.md) | Proves a claim with the cheapest check that settles it, and returns the evidence. |
| [`measurable`](./skills/quality/measurable/SKILL.md) | Ships each change with the telemetry that proves it worked. |
| [`/ai-engineering`](./skills/quality/ai-engineering/SKILL.md) | Reviews an LLM app: prompts, RAG, agents, evals, safety, and cost. |
| **`delivery/`** | *Git, PR, CI* |
| [`/create-pr`](./skills/delivery/create-pr/SKILL.md) | Writes the PR: what, why, and the proof with media, and keeps it tidy across later pushes. |
| [`/ci-auto-fix`](./skills/delivery/ci-auto-fix/SKILL.md) | Diagnoses red CI and fixes it, never by weakening a check. |
| [`/prepare`](./skills/delivery/prepare/SKILL.md) | Gets a PR green (conflicts, CI, review threads), and with `--merge` squash-merges it. |
| [`/resolve-conflicts`](./skills/delivery/resolve-conflicts/SKILL.md) | Resolves merge and rebase conflicts, and asks on the ambiguous ones. |
| [`/ticket`](./skills/delivery/ticket/SKILL.md) | Ties work to the repo's tracker (Linear, GitHub issues, or none) and moves the ticket as the PR moves. |
| [`/attach-media`](./skills/delivery/attach-media/SKILL.md) | Uploads screenshots and recordings into a PR so they render inline. |
| [`/github-actions-author`](./skills/delivery/github-actions-author/SKILL.md) | Writes and reviews fast, cheap GitHub Actions workflows. |
| **`testing/`** | *Runtime proof and end-to-end tests* |
| [`/aw-verify`](./skills/testing/aw-verify/SKILL.md) | Proves the runtime criteria on your local stack or the preview, fixes what fails, and hands the proof to the PR. `setup` writes `.agents/aw/`. |
| [`/ui-verify`](./skills/testing/ui-verify/SKILL.md) | The browser worker: checks each sealed UI criterion with Playwright MCP by default, and returns evidence, a cropped screenshot, a layout check, and a recording. |
| [`telemetry-verify`](./skills/testing/telemetry-verify/SKILL.md) | Reads back what the services recorded during a run and follows each criterion from web event to database. |
| [`/deployment-verify`](./skills/testing/deployment-verify/SKILL.md) | After the merge, rolls the feature flag out step by step and turns it back off when the telemetry says it hurts. |
| [`/e2e-testing`](./skills/testing/e2e-testing/SKILL.md) | Plans, writes, and heals Playwright end-to-end tests. |
| [`/e2e-testing-mobile`](./skills/testing/e2e-testing-mobile/SKILL.md) | Maestro flows for Expo and React Native. |
| **`design/`** | *UI, visual, interaction* |
| [`ux`](./skills/design/ux/SKILL.md) | Walks the user's real path, then accessibility, microcopy, and dark patterns. |
| [`visual-design`](./skills/design/visual-design/SKILL.md) | Brand-aware visual direction: color, type, and hierarchy. |
| [`animations`](./skills/design/animations/SKILL.md) | Performant web motion and perceived performance. |
| [`animations-native`](./skills/design/animations-native/SKILL.md) | Reanimated and gesture motion for React Native. |
| [`charting`](./skills/design/charting/SKILL.md) | Picks the right chart and library for your data. |
| [`storybook`](./skills/design/storybook/SKILL.md) | Stories and jsdom tests first, interaction tests only for browser-only behavior. |
| [`behavioral-design`](./skills/design/behavioral-design/SKILL.md) | Helps people adopt a new behavior or tool, ethically. |
| **`analysis/`** | *Investigate data, diagnose issues* |
| [`ideate`](./skills/analysis/ideate/SKILL.md) | Research-grounded brainstorming with independent judges. |
| [`interview`](./skills/analysis/interview/SKILL.md) | Aligns on scope before planning, and asks only what research can't answer. |
| [`rum-tracking`](./skills/analysis/rum-tracking/SKILL.md) | Decides which product analytics to track, and what is PII. |
| [`video-analyser`](./skills/analysis/video-analyser/SKILL.md) | Pulls bugs and repro steps out of a screen recording. |
| [`screencast`](./skills/analysis/screencast/SKILL.md) | Records browser videos with a cursor and step captions, and outputs an mp4. |
| [`/playwright-trace-analyzer`](./skills/analysis/playwright-trace-analyzer/SKILL.md) | Names the race behind a flaky Playwright test. |
| [`/profile-optimizer`](./skills/analysis/profile-optimizer/SKILL.md) | Turns a React or Chrome performance trace into fixes. |
| [`youtube-transcript`](./skills/analysis/youtube-transcript/SKILL.md) | Fetches a YouTube video's captions as text. |
| **`authoring/`** | *Skills about the agent itself* |
| [`docs`](./skills/authoring/docs/SKILL.md) | Writes and audits CLAUDE.md, AGENTS.md, READMEs, and docs trees. |
| [`/create-skill`](./skills/authoring/create-skill/SKILL.md) | Writes a skill from what a real run got wrong, and diagnoses and prunes skills. |
| [`/optimize-claude-md`](./skills/authoring/optimize-claude-md/SKILL.md) | Trims context bloat from CLAUDE.md. |
| [`/handoff`](./skills/authoring/handoff/SKILL.md) | Packs the session into a brief for a fresh agent. |
| [`/persistent-memory`](./skills/authoring/persistent-memory/SKILL.md) | Plain-markdown memory that carries across sessions. |

A `/` name is a slash command; the rest also trigger from plain language.
The skills dispatch three agents of their own: [`pr-reviewer`](./agents/pr-reviewer.md), [`branch-reviewer`](./agents/branch-reviewer.md), and [`aw-tester`](./skills/testing/ui-verify/agents/aw-tester.agent.md).

## Install

```bash
git clone https://github.com/mthines/agent-skills.git
cd agent-skills && bash scripts/sync-symlinks.sh
```

Every skill is symlinked live into your tool, so `git pull` is the whole upgrade.
No clone? `npx skills add https://github.com/mthines/agent-skills --all --agent claude-code` installs a frozen copy.
Forks, plugins, and other tools: [`docs/setup.md`](./docs/setup.md).

The [`atelier-guard`](./plugins/atelier-guard/README.md) plugin keeps review threads resolved through an `/atelier` run: it denies a merge while a thread is open, and fails open when GitHub is unreachable.

## Contributing

PRs welcome. Start with [`docs/development.md`](./docs/development.md) and the conventions in [`CLAUDE.md`](./CLAUDE.md).

## License

[MIT](./LICENSE)
