# ui-verify — why `SKILL.md` is shaped this way

The operational authority is [`../SKILL.md`](../SKILL.md).
This file records the reasons behind choices there, so a later edit can tell a load-bearing line from an incidental one.

## Why Step 0 names every `mcp`-path call

The `gh`-path commands are not a mapping.
A reader handed only `gh pr edit` on a host without `gh` has to invent the MCP call, and an agent that cannot invent it writes nothing to the PR.
So Step 0 names the `mcp__github__*` equivalent of every GitHub call the skill makes, and every tool in `allowed-tools` is named in the body.

## Why the access-path precondition is enforced in `preview-url-resolution.md`

No `mcp__github__*` tool exposes the deployments API, so `run` on the `mcp` path needs an explicit `--url`.
The condition is *`run` invoked without `--url`* — an argument Step 0 cannot see — so the branch is enforced in [`rules/preview-url-resolution.md § The access-path precondition`](../rules/preview-url-resolution.md#the-access-path-precondition-check-this-before-step-1), which `runner.md § Step 2` treats as terminal.
Reporting `inconclusive: preview not deployed` there would assert a fact about a deployment that was never checked.

## Why the on-demand browser install lives in `SKILL.md`

An Agent0 Settings → Skills import copies `SKILL.md` and nothing else.
A block in a linked file is unreachable on an unprepared host, which is exactly the host that needs it (L1 `G85b` executes the inline block).
Why each line of the block is shaped as it is: [`agent0-browser-install.md`](./agent0-browser-install.md).

## Why no spec block in the PR body

The sealed `intent:v1` region already lists every `ui` check; a spec block beside it would be a second copy of that list, and copies drift.
`run` builds its specs from the sealed rows instead and reads an older block only so a PR that has one still runs.
