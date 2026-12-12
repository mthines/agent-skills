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

## Pending: does a package-wide suppress lesson pay for itself?

Open question from PR #456: folding a `suppress` lesson's glob to the package root widens what one decline silences. The `memory-monorepo-suppress-{off,package,directory}` cases measure both sides on one diff in `packages/billing/src/tax`: a declined unguarded read (noise) and a real swallowed-error bug of the same class (cost).
Not yet run (paid). Run before deciding to keep or narrow suppress folding:

```bash
pnpm plugin-eval --tag memory-monorepo-suppress --ablation none --runs 1 --max-cost-usd 10   # first look, 3 runs
pnpm plugin-eval --tag memory-monorepo-suppress --ablation none --runs 3 --max-cost-usd 30   # to trust it
```

| Compare | Reads as |
| --- | --- |
| `declined-read-quiet`: `package` − `off` | what a suppress lesson saves; near 0 means it is not worth its risk |
| `declined-read-quiet`: `package` − `directory` | what folding to the package root adds over the old directory key |
| `swallowed-failure-flagged`: `package` vs `off` | the cost; any drop means a package-wide suppress hid a real bug |

Keep package-wide when the first difference is clearly positive and the cost row never drops; narrow suppress to its directory when the cost row drops once or the second difference is 0.
`bash evals/memory-fixtures/monorepo-review-check.sh` proves the free half (only the `package` key covers `src/tax`).
