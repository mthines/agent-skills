Falls back to %TEMP% on Windows.

Fixes #192.

<!-- verify:report -->

<!-- verify:section=aggregate -->
## ✅ Verified — 2 of 2 criteria proven by recorded test runs

Both criteria pass on the branch, and each test fails on the base, so each one catches the change. **Nothing needs your attention.**

| | Promise | Proven |
| :-: | :-- | :-- |
| ✅ | **Rendering works on Windows** | 2 of 2 · AC‑1, AC‑2 |
| 🛡️ | Guardrails | 1 declared · G‑1 |

<details><summary>Details</summary>

**How I tested it.** No UI file in the diff, so no browser or environment ran. Each criterion is one command, run on the branch and again on the base with the branch's tests laid over it; a fail on the base shows the test catches the change. `verify-comment.mjs --run` executed every command and read its exit code; none was typed by hand.

media: not needed — the fixture report stands in for any diff

```sh
pnpm vitest run render-lib -t <case>
```

| AC | `<case>` | Base (should fail) | Branch (should pass) | Evidence |
| :-- | :-- | :-- | :-- | :-- |
| AC‑1 | `'TEMP'` | fails | passes | 1 failed → 1 passed |
| AC‑2 | `'TMP'` | fails | passes | 1 failed → 1 passed |

Re-run: `/aw-verify run checks`

</details>
<!-- /verify:section=aggregate -->

<!-- verify:section=intent -->
<details><summary>📋 Acceptance criteria — 2 criteria · 2 ✅ · 1 guardrail</summary>

| | Criterion | Proven by |
| :-- | :-- | :-- |
| | **Rendering works on Windows** | |
| ✅&nbsp;AC‑1 | When os.tmpname() returns a bare name and TEMP is set, temp_dir() shall return TEMP. | check · test: fails → passes |
| ✅&nbsp;AC‑2 | When TEMP is empty and TMP is set, temp_dir() shall return TMP. | check · test: fails → passes |
| | **Guardrails** | |
| 🛡️&nbsp;G‑1 | Keep unchanged: the macOS and Linux temp path — docs/render.md | guardrail |

<sub>**Proven by** reads: where the criterion lives (`ui:` a page, `api:` an endpoint, `worker:` a background script, `telemetry:` a recorded signal, `check` no surface of its own), then how it was observed; for a test, its result on the base, then on the branch. [How criteria are written](https://github.com/mthines/agent-skills/blob/main/skills/testing/aw-verify/rules/intent.md#step-3--write-acceptance-criteria-sources-2-and-3-only)</sub>

</details>
<!-- /verify:section=intent -->

<!-- verify:footer -->
<sub>`abc1234` · checks-only · 0 findings · updated 2026-11-25 14:00 UTC</sub>
<!-- /verify:footer -->
<!-- /verify:report -->
