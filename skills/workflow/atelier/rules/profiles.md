---
title: Profiles — a person picks the builder and tightens loops and budget, the repo owns every other key
impact: HIGH
tags: [atelier, config, profile, adapters, loops, budget]
---

# Profiles

The repo's `.agents/aw/atelier.yml` is the team's policy: stages, gates, human rules, flag policy, and the loop table.
A person layers their own choices on top, in this order, last wins:

| Layer | File | In git |
| --- | --- | --- |
| defaults | `scripts/atelier.defaults.yml` | yes |
| team | `.agents/aw/atelier.yml` | yes |
| personal profile | `~/.config/atelier/profile.yml`, the profile named by `--profile <name>` or its `default:` | no |
| this checkout | `.agents/aw/atelier.local.yml` | no — add it to `.gitignore` |

## What a personal layer may set

1. Only `adapters`, `loops`, and `budget`.
   Any other top-level key fails the run with `CONFIG:`.
2. `adapters.*` freely: the builder, the verifier, and the rollout adapter are a person's choice.
3. `loops.<edge>.max` and `budget.*` only at or below the team's value.
4. Never `loops.<edge>.to`: where a failure loops back is team policy.

A violation is never ignored or clamped: `config.mjs` exits 2 with a `CONFIG:` line naming the file, the key, and the team's value.
Print it under `Needs you:` and stop; never edit the personal file to make it pass.

```yaml
# ~/.config/atelier/profile.yml
default: careful
profiles:
  careful:
    adapters: { build: aw }
  quick:
    adapters: { build: session }
    loops:
      ready.ci-red: { max: 1 }   # the team allows 3; lowering is fine
    budget: { attempts: 4 }
```

```text
✗ quick: loops: { ready.ci-red: { max: 5 } }        # loosens the team's 3 → CONFIG: exit 2
✗ quick: loops: { verify.fail: { to: ready } }      # to is team policy → CONFIG: exit 2
✗ quick: human: [...]                               # human rules are team policy → CONFIG: exit 2
✓ quick: loops: { ready.ci-red: { max: 1 } }        # tighter than the team
```

## Seeing where a value came from

`node "$A/config.mjs" --explain [--profile <name>]` prints one `FROM: <key> = <value> (<file>)` line per key that is not a default, and one per adapter with the reason it was chosen.
Read it before reporting which builder or loop limit a run used.

```bash
node "$A/config.mjs" --explain --profile quick
# FROM: loops.ready.ci-red.max = 1 (~/.config/atelier/profile.yml profile quick)
# FROM: adapters.build = "session" (~/.config/atelier/profile.yml profile quick)
# FROM: adapters.rollout = "none" (default: no flag system configured)
```

Pass the same `--profile` to every `atelier.mjs`, `state.mjs`, and `flow.mjs` call in the run, so the hand-back check and the loop limits read the same layers.
