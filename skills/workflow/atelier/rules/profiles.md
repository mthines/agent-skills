---
title: Profiles — a person picks the builder; the repo owns every other key
impact: HIGH
tags: [atelier, config, profile, adapters]
---

# Profiles

The repo's `.agents/aw/atelier.yml` is the team's policy: stages, gates, the verifier, human rules, flag policy, and loop limits.
A person chooses one thing, the builder, and only where the repo leaves `adapters.build` unset:

| Order | Source | Where |
| --- | --- | --- |
| 1 | `adapters.build` in `.agents/aw/atelier.yml` | the repo, in git |
| 2 | `ATELIER_BUILDER` | the person's Amp setting (`init` prints it to persist) |
| 3 | `builder:` in `~/.config/atelier/profile.yml` | the person's machine (`init` writes it) |
| 4 | `aw` when the aw skill is installed, else `session` | the default |

`/atelier init` asks for the builder ([`init-command.md`](./init-command.md)); never edit the profile for the user.
The profile holds only `builder:`; any other key fails the run with `CONFIG: invalid`, naming the key.
Print it under `Needs you:` and stop; never edit the personal file to make it pass.

```yaml
# ~/.config/atelier/profile.yml
builder: skill:my-flow        # aw, session, skill:<name>, or command:<cmd>
```

```text
✗ profile.yml: loops: { ready.ci-red: { max: 5 } }   # team policy → CONFIG: invalid, exit 2
✗ repo pins build: aw, profile says session → the run builds in session   # the repo wins: it builds with aw
✓ repo leaves build unset, profile says session → the run builds in session
```

`node "$A/atelier.mjs" config --adapters` prints the builder and verifier with where each came from; read it before reporting which builder a run used.
