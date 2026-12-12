# memory-fixtures — shared fixtures for the `memory-*` plugin-eval cases

Not a case: it has no `prompt.md` or `case.yaml`, so `claude plugin eval` and L1 `G110` skip it.
Each `memory-*` case's `scaffold.sh` sources one of the scenario scripts here with an arm name.

| Arm | Store at `.lorekit-stub/memories.jsonl` | Repo file holds the lesson |
| --- | --- | --- |
| `on` | the scenario's live lesson | no |
| `off` | empty | no |
| `noise` | irrelevant lessons only | no |
| `migrated` | the lesson, archived | yes |

The cases set `EVAL_LOREKIT_STUB=.lorekit-stub/memories.jsonl` in `prompt.md` `env`, so the prompt is byte-identical across arms and only the store differs.
The skills read the store through `agents/shared/scripts/lessons.mjs` (its file arm: `search` reads the store, `write` and `archive` append to `.lorekit-stub/ops.jsonl`); the contract is `agents/shared/rules/memory-buckets.md` § Fast lane.

`monorepo.sh` is the one scenario with no `off`-vs-`on` pair of its own cases: it scaffolds a two-package repo and a 40-file branch for `memory-monorepo`, and `monorepo-check.sh` runs the same two steps (second sighting, then the read) with no model, so L1-level checks can prove them for free.
