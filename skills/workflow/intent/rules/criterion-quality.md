---
title: Criterion quality — five tests every criterion passes before the seal
impact: HIGH
tags:
  - intent
  - acceptance-criteria
---

# Criterion quality

Run all five tests on every `AC-{n}` before `--seal`, and on every row Build appends.

## The five tests

| # | Test | The criterion fails it when |
| --- | --- | --- |
| 1 | Observable | No screenshot, response, span, or log line could show it, or it names a quality instead of an outcome ("works correctly", "is resilient", "handles errors", "feels faster"); judge this before every other test |
| 2 | On the changed target | It checks a sibling surface instead of the one the diff changed |
| 3 | Fails on base | It is absence only, checks a UI attribute (an `aria-pressed` or class value) and not the effect it should have, reaches a state without checking it moved, accepts either of two outcomes, or base already satisfies it, including when its sizes, data, or steps stop short of the condition that made base fail. A removal passes this test when it checks the removal's observable effect, such as a request that stops firing |
| 4 | Reachable on this environment | A seeded record, credential, or backend change it needs is missing, it names a record the environment's test user cannot open, or a flag it needs is neither in the needed state nor settable through `.agents/aw/environments.yml` |
| 5 | Not by construction | Reading the source would satisfy it: it asserts only that a declared name exists (a span, metric attribute, log line, or route) with no count, value, parent, or condition a run must observe |

## What a failure does

| When | Action |
| --- | --- |
| Before the seal, fails 1, 2, 3, or 5 | Rewrite it in place, on the changed target, so it passes |
| Before the seal, fails 4 | Keep it on its own target and name the missing precondition under `Not checked:`; never move it onto a reachable sibling |
| After the seal | Never edit a sealed row (Build may only append new ones); stop with `Needs you: decide — AC-<n> fails <test> because <reason>` |

```text
✗ Perf claim "idle chats run no animations" → AC-4 [ui:/agent0] the chat looks the same as before
✓ Perf claim "idle chats run no animations" → AC-4 [ui:/agent0] with the chat idle for 5 s, the page reports 0 running animations
```

Why each test exists: [`../references/criterion-quality.md`](../references/criterion-quality.md).
