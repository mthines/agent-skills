# Agent Skills

> An opinionated workflow for coding agents — my own way of working, current best practices, and lessons from real projects — kept only where evals show it helps.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Agent Skills spec](https://img.shields.io/badge/spec-Agent%20Skills-7c3aed)](https://agentskills.io/)
[![Skills](https://img.shields.io/badge/skills-48-0a7)](#skills)
[![Agents](https://img.shields.io/badge/agents-5-0a7)](#skills)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-supported-d97706)](https://claude.com/claude-code)

These skills encode how I build software with agents: scope the task, build against checks, get a second pair of eyes on the diff, prove the UI works, and keep CI green.
Each one is run with and without itself; a skill that doesn't change the outcome gets cut.
They install into Claude Code, Cursor, Codex, Gemini CLI, Copilot, Windsurf, OpenCode, and any other [Agent Skills](https://agentskills.io)-compatible tool.

```bash
git clone https://github.com/mthines/agent-skills.git
cd agent-skills && bash scripts/sync-symlinks.sh
```

## What you get

<table>
<tr>
<td width="50%" valign="top">

### 🚀 Ship a feature from one sentence

`aw` scopes the job, writes a short brief with sealed checks, builds until they pass, gets a fresh-eyes review, and opens a draft PR.

```text
Add dark mode, all the way to a PR
```

[`aw`](#featured-autonomous-workflow) · [`autonomous-workflow`](./skills/workflow/autonomous-workflow/SKILL.md)

</td>
<td width="50%" valign="top">

### 🐛 Fix a bug from whatever you have

A stack trace, a span URL, a screen recording, a ticket, or a hunch: it reproduces the bug, traces the root cause, fixes it behind a failing test, and opens a draft PR.

```text
/fix-bug <stack trace>
```

[`fix-bug`](./skills/workflow/fix-bug/SKILL.md) · [`video-analyser`](./skills/analysis/video-analyser/SKILL.md)

</td>
</tr>
<tr>
<td valign="top">

### 🔍 Reviews that catch real bugs

Independent finders flag, a verifier filters, and only grounded findings reach your PR. `review-loop` then fixes or answers every thread until the PR converges; with no PR yet, it reviews the local branch.

```text
/pr-review 42
/review-loop
```

[`pr-reviewer`](./agents/pr-reviewer.md) · [`review-loop`](./skills/quality/review-loop/SKILL.md)

</td>
<td valign="top">

### ✅ Proof the UI actually works

The brief's spec runs on your local stack or the preview and tries to break the change. Then the telemetry is read back to check that every click reached the API and the database the way it should. Screenshots, recordings, and the reasoning behind each check land in one PR comment. Run `setup` once per repo; it commits `.agents/aw/`.

```text
/aw-verify setup
/aw-verify preview 42
```

[`aw-verify`](./skills/testing/aw-verify/SKILL.md) · [`ui-verify`](./skills/testing/ui-verify/SKILL.md) · [`telemetry-verify`](./skills/testing/telemetry-verify/SKILL.md)

</td>
</tr>
<tr>
<td valign="top">

### 🎨 Product craft, not just code

Audits walk the user's real path before checking contrast; visual direction, motion, charts, and behaviour change get the same rigor. Never a dark pattern.

```text
Review the UX of the onboarding flow
```

[`ux`](./skills/design/ux/SKILL.md) · [`visual-design`](./skills/design/visual-design/SKILL.md) · [`animations`](./skills/design/animations/SKILL.md) · [`charting`](./skills/design/charting/SKILL.md)

</td>
<td valign="top">

### 🚢 Merge-ready, every time

A narrative PR description, a simplify pass that cuts noise without changing behaviour, CI fixes that never weaken a check, and telemetry that proves the change landed.

```text
/create-pr
/ci-auto-fix
```

[`create-pr`](./skills/delivery/create-pr/SKILL.md) · [`polish`](./skills/quality/polish/SKILL.md) · [`ci-auto-fix`](./skills/delivery/ci-auto-fix/SKILL.md) · [`measurable`](./skills/quality/measurable/SKILL.md)

</td>
</tr>
</table>

Most skills trigger from plain language — describe what you want. The rest are slash commands you type when you want them.

## Measured, not assumed

Every skill here has to earn its place in the context window.
Each one is run with and without itself on hard, real-usage cases; skills that changed nothing were deleted or folded into the skill that calls them.

- **Over 400 KB less prompt.** Seven skills and three agents cut; the reviewer's prompt went from 202 KB to 60 KB; skill descriptions from 44k to 17k characters.
- **`aw` beats a plain Claude Code run.** On three real tickets, each pair blind-judged by two independent reviewers, `aw` won 10 of 12 judgements — 8 of 8 since its current design. Every win came from a defect its fresh-eyes review caught that the plain run shipped. It costs about 1.5–2× a plain run, so reach for it when a missed bug costs more than that.
- **`/polish simplify` went from 0.73 to 1.00** on planted-defect evals, and the rewritten `ux` ranked first on 3 of 3 real audits against both the old skill and no skill.

The `aw` runs used Claude Opus 5.5. Method and every run: [PR #241](https://github.com/mthines/agent-skills/pull/241).

## Featured: autonomous workflow

![aw: one sentence in, a reviewed pull request out. It sizes the job (Micro, Lite, Full); a Full task runs Brief, Build until green, Fresh-eyes review, and Draft PR in an isolated worktree; Lite and Full test UI changes in a browser and put the screenshots on the PR.](./assets/aw-flow.png)

```text
Implement a dark-mode toggle independently
Add user authentication end-to-end
Refactor the API client to use retry logic — handle it in isolation
```

1. **Sizes the job.** Micro (one file) finishes in one pass; Lite (a small change) writes a short brief and verifies UI changes too; Full gets the loop below.
2. **Writes a short brief.** At most 60 lines: what done means, what must not change, and one sealed, runnable check per goal.
3. **Builds until green.** In your session, in its own Git worktree, looping until the checks print `CHECKS n/n PASS`.
4. **Gets a fresh-eyes review.** A reviewer that did not write the code reads the diff; every finding is fixed or rejected with evidence.
5. **Opens a draft PR** with a walkthrough and evidence, then gets CI green. Stuck after five attempts, it stops with `BLOCKED:` instead of guessing.
6. **Proves it works.** With `.agents/aw/` set up, Lite and Full run [`/aw-verify`](./skills/testing/aw-verify/SKILL.md) on your local stack before the push: it runs the brief's specs, tries to break the change, and traces each criterion from the web event to the API to the database. Its screenshots and report land on the PR, and a `telemetry:` criterion must be confirmed before the run counts as done.

Every run prints a paste-ready `/goal` line to let the session drive itself to done, and records what it learned for the next run.
How it works inside: [`full-tier.md`](./skills/workflow/autonomous-workflow/aw/rules/full-tier.md) · [design notes](./skills/workflow/autonomous-workflow/CLAUDE.md).

## Featured: atelier <sup>experimental</sup>

<img src="./skills/workflow/atelier/assets/mascot/shipped.png" width="64" align="right" alt="atelier's mascot, a painter in a beret">

> [!WARNING]
> Experimental: the stages, the state comment, and the merge gate may change between versions.

[`/atelier`](./skills/workflow/atelier/README.md) takes a request, or a PR that already exists, all the way to a merged PR, then checks `main`'s pipeline for the merge commit.

![atelier: merges when it can prove it, hands off when it can't. Build & review (aw, review-loop, branch-reviewer, interview, create-pr, ticket: agentic review), Verify (aw-verify, prepare, ci-auto-fix, resolve-conflicts, implement-suggestion: agentic verification), Merge (merge-gate, flag contract, approval wait, prepare --merge), Deliver (main's pipeline, one fix, revert PR), then Roll out with deployment-verify (flag 1 to 100%, auto-rollback). Any stage can stop with one box on the PR, and /atelier <pr> resumes there.](./skills/workflow/atelier/assets/atelier-flow.png)

```text
/atelier Add a CSV export to the reports page
/atelier https://github.com/owner/repo/pull/123
/atelier review https://github.com/owner/repo/pull/123   # someone else's PR: criteria, review, proof; never merges
/atelier init    # recheck personal setup; first interactive use initializes automatically
/atelier setup
```

1. **Build & review.** Runs [`aw`](#featured-autonomous-workflow), whose agent review loops until the diff is clean, and holds when a required companion (review, PR, quality pass, verification) did not run.
2. **Verify.** Undrafts the PR, waits for real CI, gets it green with [`prepare`](./skills/delivery/prepare/SKILL.md), resolves every review thread, and requires a verify report that proves every acceptance criterion.
3. **Merge.** A script gate refuses a PR with an unresolved review thread, and refuses a user-visible change that needs a rollout (a new route, a change that needs staged exposure) without a feature-flag contract, then squash-merges. A reversible change with limited rollout risk may skip the flag with a classed marker.
4. **Deliver.** Reads `main`'s pipeline for the merge commit, fixes a red one once, and reverts the merge when the fix stays red.

One sticky comment on the PR shows where the run is, with a status card for every state ([gallery](./skills/workflow/atelier/scripts/fixtures/comments/README.md)); re-running `/atelier <pr>` resumes at the first incomplete stage.
It never flips a flag or deploys: after the merge it tells you how to roll the change out.

## Skills

| Skill | What it does |
| ----- | ------------ |
| **`workflow/`** | *End-to-end orchestrators* |
| [`aw`](./skills/workflow/autonomous-workflow/aw/SKILL.md) | Ships a task end to end: brief, build until green, fresh-eyes review, draft PR. |
| [`/atelier`](./skills/workflow/atelier/README.md) | Takes a request or a PR to a merged PR — build, get green, merge — and refuses to merge a user-visible change that needs a rollout and has no feature-flag contract; a reversible change with limited rollout risk may skip the flag with a classed marker. After the merge, checks `main`'s pipeline and tells you how to roll it out. Experimental. `/atelier init` checks personal prerequisites and sets up opt-in run telemetry; `/atelier setup` configures the repo; with a `tracker.yml`, each run links or creates its ticket. |
| [`intent`](./skills/workflow/intent/SKILL.md) | The shared acceptance-criteria contract: what done means and how each criterion is proven, in the PR description. Its script lints the criteria, decides whether they hold on a commit, and after a fix lists only the ones to prove again. |
| [`/improve`](./skills/workflow/improve/SKILL.md) | Finds improvement hypotheses in your telemetry, records a baseline for each on a LoreKit bus, and after a human approves one and `/atelier` ships it, judges the deployed result against that baseline: confirmed closes, neutral or regressed escalates or retries once. Opt-in for atelier through `.agents/aw/improve.yml`. |
| [`/fix-bug`](./skills/workflow/fix-bug/SKILL.md) | Fixes one bug from a stack trace, span, recording, or ticket, behind a failing test. |
| [`/implement-suggestion`](./skills/workflow/implement-suggestion/SKILL.md) | Applies PR review comments, one commit each, and resolves the threads. |
| **`quality/`** | *Code, tests, plans, AI apps* |
| [`/pr-review`](./skills/quality/pr-review/SKILL.md) | One read-only review of a PR: a single report plus inline findings. Drop a `REVIEW.md` in any directory to brief the reviewer, or a [team lens](./skills/quality/pr-review/README.md) in `.agents/review/lenses/` to have it check your own rules on your paths. |
| [`/review-loop`](./skills/quality/review-loop/SKILL.md) | Reviews, fixes, and resolves a PR's threads until it converges; with no PR, it does the same on the local branch. A repo can also configure a merge-gate bot as a bounded, config-driven feedback source. |
| [`/fit`](./skills/quality/fit/SKILL.md) | Asks whether a change or plan takes the best approach, and names a better one only when it clearly wins; `--inventory` asks it of every new symbol, route, component, and file. |
| [`/polish`](./skills/quality/polish/SKILL.md) | Pre-PR cleanup: simplifies the changed code and prunes noise comments; `debt` lists every `shortcut:` marker so a deliberate shortcut is not forgotten. |
| [`impact-map`](./skills/quality/impact-map/SKILL.md) | An impact-first view of a PR: a verdict, one colored diagram, a migration figure when the diff has one, and the decisions a reviewer must make. |
| [`critical`](./skills/quality/critical/SKILL.md) | A hostile pre-mortem of a plan or diff, with a steelman alternative. |
| [`confidence`](./skills/quality/confidence/SKILL.md) | Scores how sure you can be that the work meets the requirement. |
| [`tdd`](./skills/quality/tdd/SKILL.md) | Strict red-green-refactor, then checks each test really exercises the production code. |
| [`measurable`](./skills/quality/measurable/SKILL.md) | Ships each change with the telemetry that proves it worked. |
| [`/ai-engineering`](./skills/quality/ai-engineering/SKILL.md) | Reviews an LLM app: prompts, RAG, agents, evals, safety, cost. |
| **`delivery/`** | *Git, PR, CI* |
| [`/create-pr`](./skills/delivery/create-pr/SKILL.md) | Writes a short PR story, opens a draft, and drives review and CI to green. |
| [`/ci-auto-fix`](./skills/delivery/ci-auto-fix/SKILL.md) | Diagnoses red CI and fixes it — never by weakening a check. |
| [`/prepare`](./skills/delivery/prepare/SKILL.md) | Gets a PR or its stack green — conflicts, CI, review threads — and with `--merge` squash-merges bottom to top. |
| [`/resolve-conflicts`](./skills/delivery/resolve-conflicts/SKILL.md) | Resolves merge and rebase conflicts; asks on the ambiguous ones. |
| [`/ticket`](./skills/delivery/ticket/SKILL.md) | Ties work to the repo's tracker (Linear, GitHub issues, or none): links a named ticket, asks or creates one per the repo's `tracker.yml`, and moves it as the PR goes from build to merge. |
| [`/attach-media`](./skills/delivery/attach-media/SKILL.md) | Uploads screenshots and recordings into a PR so they render inline. |
| [`/github-actions-author`](./skills/delivery/github-actions-author/SKILL.md) | Writes and reviews fast, cheap GitHub Actions workflows. |
| **`testing/`** | *UI verification and end-to-end tests* |
| [`/aw-verify`](./skills/testing/aw-verify/SKILL.md) | Proves a feature works on your local stack or the preview — browser and telemetry — fixes what fails, and posts the proof with screenshots and recordings to one PR comment. `setup` writes the shared `.agents/aw/` config. |
| [`/ui-verify`](./skills/testing/ui-verify/SKILL.md) | Puts a plain-language UI spec in the PR, runs it, tries to break it, and posts the evidence to the PR. |
| [`telemetry-verify`](./skills/testing/telemetry-verify/SKILL.md) | Reads back what the services recorded during a run and checks each journey from web event to database. |
| [`/deployment-verify`](./skills/testing/deployment-verify/SKILL.md) | After the merge, rolls the change's feature flag out step by step on the real deployment, compares flag-on and flag-off traffic from telemetry, and turns the flag back off with proof of recovery when it hurts. |
| [`/e2e-testing`](./skills/testing/e2e-testing/SKILL.md) | Plans, writes, and heals Playwright end-to-end tests. |
| [`/e2e-testing-mobile`](./skills/testing/e2e-testing-mobile/SKILL.md) | Maestro flows for Expo and React Native. |
| **`design/`** | *UI, visual, interaction* |
| [`ux`](./skills/design/ux/SKILL.md) | Walks the user's real path, then accessibility, microcopy, and dark patterns. |
| [`visual-design`](./skills/design/visual-design/SKILL.md) | Brand-aware visual direction: color, type, and hierarchy. |
| [`animations`](./skills/design/animations/SKILL.md) | Performant web motion and perceived performance. |
| [`animations-native`](./skills/design/animations-native/SKILL.md) | Reanimated and gesture motion for React Native. |
| [`charting`](./skills/design/charting/SKILL.md) | Picks the right chart and library for your data. |
| [`storybook`](./skills/design/storybook/SKILL.md) | Stories, playgrounds, jsdom tests, and interaction tests for browser-only behavior and design decisions. |
| [`behavioral-design`](./skills/design/behavioral-design/SKILL.md) | Helps people adopt a new behavior or tool — ethically. |
| **`analysis/`** | *Investigate data, diagnose issues* |
| [`ideate`](./skills/analysis/ideate/SKILL.md) | Research-grounded brainstorming with independent judges. |
| [`interview`](./skills/analysis/interview/SKILL.md) | Aligns on scope before planning; asks only what research can't answer. |
| [`rum-tracking`](./skills/analysis/rum-tracking/SKILL.md) | Decides which product analytics to track, and what is PII. |
| [`video-analyser`](./skills/analysis/video-analyser/SKILL.md) | Pulls bugs and repro steps out of a screen recording. |
| [`screencast`](./skills/analysis/screencast/SKILL.md) | Records browser videos with a cursor and step captions, cuts the waits, and outputs an mp4 with a contact sheet. |
| [`/playwright-trace-analyzer`](./skills/analysis/playwright-trace-analyzer/SKILL.md) | Names the race behind a flaky Playwright test. |
| [`/profile-optimizer`](./skills/analysis/profile-optimizer/SKILL.md) | Turns a React or Chrome performance trace into fixes. |
| [`youtube-transcript`](./skills/analysis/youtube-transcript/SKILL.md) | Fetches a YouTube video's captions as text. |
| **`authoring/`** | *Skills about Claude Code itself* |
| [`docs`](./skills/authoring/docs/SKILL.md) | Writes and audits CLAUDE.md, AGENTS.md, READMEs, and docs trees. |
| [`/create-skill`](./skills/authoring/create-skill/SKILL.md) | Writes a skill from what a real run got wrong; also diagnoses and prunes skills. |
| [`/optimize-claude-md`](./skills/authoring/optimize-claude-md/SKILL.md) | Trims context bloat from CLAUDE.md. |
| [`/handoff`](./skills/authoring/handoff/SKILL.md) | Packs the session into a brief for a fresh agent. |
| [`/persistent-memory`](./skills/authoring/persistent-memory/SKILL.md) | Plain-markdown memory that carries across sessions. |

A `/` name is a slash command; the rest also trigger from plain language.
The skills dispatch five agents of their own: [`pr-reviewer`](./agents/pr-reviewer.md), [`branch-reviewer`](./agents/branch-reviewer.md), [`feature-pr-verifier`](./agents/feature-pr-verifier.md), [`aw-executor`](./skills/workflow/autonomous-workflow/templates/aw-executor.agent.md), and [`aw-tester`](./skills/workflow/autonomous-workflow/templates/aw-tester.agent.md).

## Configuring pr-reviewer

Two independent settings control a review: **depth** (how much work it does) and **model** (which model does it).
Set either per run on `/pr-review`, or for the whole repo in `.agents/review/config.yaml`, which is read from the PR's base commit so a PR cannot lower its own bar.

| Depth preset | Adds |
| --- | --- |
| `quick` | correctness, intent, and quality finders; measurability lens |
| `standard` | consumer-impact, dependency, and standards on the delta; verifier tier 2 |
| `deep` | consumer-impact and standards on every file; ×1.5 tool-call budget; forces the `deep` tier |
| `max` | tier-3 (execution) verification; ×2 budget; forces the `deep` tier |

With no setting, the routed tier picks the preset.
A high-stakes diff (auth, payments, schema migration, secrets, infra, or a high blast radius) is lifted to at least `standard`, and the report says so: `depth quick -> standard (floor: infra)`.

```yaml
# .agents/review/config.yaml
depth: standard        # quick | standard | deep | max
models:
  workers: haiku       # opus | sonnet | haiku | claude-* id; the intent and pass-2 sub-agents
finder_passes: 1       # 1 | 2
impact_image: false    # true | false
```

```text
/pr-review 42 --depth deep --model sonnet
```

Precedence is CLI over config over default; `depth:` beats the deprecated `effort:` and `thoroughness:` keys.
A bad flag or flag combination exits before any model turn.
`--model` sets the reviewer's model; where a harness cannot set a model, the run says so.
Full reference for people and agents setting this up: [`arguments.md`](./agents/pr-reviewer/rules/arguments.md); why it is shaped this way: [`depth-presets.md`](./agents/pr-reviewer/references/depth-presets.md).

## Install

```bash
git clone https://github.com/mthines/agent-skills.git
cd agent-skills && bash scripts/sync-symlinks.sh
```

Every skill is symlinked live into your tool, so `git pull` is the whole upgrade.
No clone? `npx skills add https://github.com/mthines/agent-skills --all --agent claude-code` installs a frozen copy.

Forks, other tools, the VS Code extension, and per-project plug-ins: [`docs/setup.md`](./docs/setup.md).

**What earlier reviews learned about a file, while you edit it.**
Installed as the Claude Code plugin (`/plugin install mthines-agent-skills@mthines`, see [`docs/setup.md`](./docs/setup.md)), the root plugin also ships two hooks.
When you read a file they fetch its `codebase-knowledge` records from LoreKit in the background, and before you edit it they add at most two one-line summaries to context, capped at eight lines per session.
They need a LoreKit connection and do nothing without one; details in [`docs/development.md`](./docs/development.md#root-plugin-hooks).

**Review threads stay resolved through an `/atelier` run.**
The `atelier-guard` plugin (`/plugin install atelier-guard@agent-skills-plugins`, or as an Amp plugin — see its README) adds hooks that act only in a session that started `/atelier`: it shows the PR's open threads and CI when the run starts, denies a merge or a Ready `proceed` record while a thread is open, stops the session once when threads open after Ready, and stops it once when the session opened a PR but never recorded a stage.
It fails open when GitHub is unreachable; the merge gate stays the hard stop. Details: [`plugins/atelier-guard/README.md`](./plugins/atelier-guard/README.md).

## Contributing

PRs welcome. Start with [`docs/development.md`](./docs/development.md) and the conventions in [`CLAUDE.md`](./CLAUDE.md).

## License

[MIT](./LICENSE)
