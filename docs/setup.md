# Setup

Read this for install options beyond the two-line clone and for keeping a fork current.
The [root README](../README.md) has the short version.

## Install

Two ways in:

| Path | Stays current? | Customizable? | Best for |
| ---- | -------------- | ------------- | -------- |
| **Clone + symlink** (recommended) | Yes — `git pull` updates everything live | Yes — edit any skill in place | Living with these skills day to day |
| **`npx skills add`** | No — installs a frozen copy you re-fetch to update | No — edits are overwritten on re-fetch | A quick, no-clone trial — one skill or all |

### Recommended: clone + symlink

```bash
git clone https://github.com/mthines/agent-skills.git
cd agent-skills
bash scripts/sync-symlinks.sh
```

The script builds a two-tier symlink chain, so a single clone serves every Agent Skills–compatible tool:

```
~/.claude/skills/<name>     →  ~/.agents/skills/<name>     →  <clone>/skills/<category>/<name>
~/.claude/agents/<name>.md  →  ~/.agents/agents/<name>.md  →  <clone>/agents/<name>.md
                                                                   (or <clone>/skills/<category>/<skill>/agents/<name>.agent.md)
```

Because skills are symlinked, your edits and every `git pull` land on the **next agent turn** — no reinstall. The middle layer (`~/.agents/skills/`) is the cross-tool discovery directory other tools read. Run it with `bash`, not `sh`; pass `--dry-run` to preview.

An agent a skill ships under its own `agents/` folder (today `ui-verify`'s `aw-tester`) is linked by the same sync — no separate step.

### Upgrading

```bash
cd agent-skills && git pull
bash scripts/sync-symlinks.sh   # link new skills/agents, prune deleted ones
```

`git pull` updates every symlinked skill in place. Re-run the sync script after a pull to link skills or agents that are **new** and to prune the dangling links a deleted or renamed one leaves behind (`--no-prune` to skip); already-correct links are left alone.

> **Coming from `npx skills add`?** That copy never tracks upstream — which is why upgrading felt hard. Delete the copied entries from `~/.claude/skills/` (and `~/.agents/skills/`), then switch to [clone + symlink](#recommended-clone--symlink). After that, `git pull` is the whole upgrade.

### Customize and still track upstream

To bend a skill to your own preferences **and** keep pulling new changes, fork and track this repo as `upstream`:

```bash
# Clone YOUR fork, then add this repo as upstream:
git clone https://github.com/<you>/agent-skills.git
cd agent-skills
git remote add upstream https://github.com/mthines/agent-skills.git
bash scripts/sync-symlinks.sh

# Edit any skill, commit to your fork, and pull new work anytime:
git pull upstream main
```

Customizations live on your fork; `git pull upstream main` merges in upstream changes. Keep edits scoped to the skills you actually change so merges stay clean.

### Quick try: `npx skills add`

A no-clone way to grab one skill or the whole collection. This installs a **frozen copy** — re-run to pick up changes; it does not track upstream.

> **Keep it tidy.** Always pass `--agent <your-tool>` (e.g. `--agent claude-code`). Without it, `npx skills` symlinks every skill into ~24 different AI-tool directories at once.

```bash
# One skill, Claude Code:
npx skills add https://github.com/mthines/agent-skills --skill confidence --agent claude-code --yes

# All skills, Claude Code:
npx skills add https://github.com/mthines/agent-skills --all --agent claude-code

# Universal — any Agent Skills tool:
npx skills add https://github.com/mthines/agent-skills --all
```

<details>
<summary>Other tools (Claude Code marketplace, Gemini, manual clone)</summary>

```bash
# Claude Code plugin marketplace:
/plugin marketplace add mthines/agent-skills
/plugin install mthines-agent-skills@mthines

# Gemini CLI:
gemini extensions install https://github.com/mthines/agent-skills

# Cursor / Copilot / Codex / manual — most tools auto-discover ~/.agents/skills/:
git clone https://github.com/mthines/agent-skills.git ~/.agents/skills/mthines-agent-skills
```

</details>

## Autonomous workflow (`aw`)

The [clone + symlink](#recommended-clone--symlink) install already links `aw`, the `intent` skill it builds to, and the `aw-tester` agent `aw-verify` dispatches.
With `npx skills add`, install `aw`, `intent`, `aw-verify`, `ui-verify`, `review-loop`, and `create-pr` together; `aw` stops with a named `Degraded:` line when a companion it needs is missing.
Requires [`gh`](https://cli.github.com); [`gw`](https://github.com/mthines/gw-tools) is optional (native `git worktree` fallback).
