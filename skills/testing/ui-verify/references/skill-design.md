# ui-verify — why `SKILL.md` is shaped this way

The operational authority is [`../SKILL.md`](../SKILL.md).
This file records the reasons behind choices there, so a later edit can tell a load-bearing line from an incidental one.

## Why the access-path precondition is enforced in `preview-url-resolution.md`

No `mcp__github__*` tool exposes the deployments API, so `run` on the `mcp` path needs an explicit `--url`.
The condition is *a run with no `--url`*, so the branch is enforced in [`rules/preview-url-resolution.md § The access-path precondition`](../rules/preview-url-resolution.md#the-access-path-precondition-check-this-before-step-1), which `runner.md § Step 2` treats as terminal.
Reporting `inconclusive: preview not deployed` there would assert a fact about a deployment that was never checked.

## Why the on-demand browser install lives in `SKILL.md`

An Agent0 Settings → Skills import copies `SKILL.md` and nothing else.
A block in a linked file is unreachable on an unprepared host, which is exactly the host that needs it (L1 `G85b` executes the inline block).
Why each line of the block is shaped as it is: [`agent0-browser-install.md`](./agent0-browser-install.md).

## Why no spec file

A sealed `ui` row already names the route, the target, the outcome, and the base behavior, and the worker explores rather than following fixed steps.
A spec file beside it was a second copy of the same check, and copies drift; the two parts a spec added, locator hints and the smoke path, are a `hints:` line under the row and a rule in `aw-verify`'s smoke compile.
