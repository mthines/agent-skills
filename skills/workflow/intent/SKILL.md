---
name: intent
description: >
  The core of every autonomous change: write what must be true (a Done line plus AC rows,
  each with a proof method), seal it, build to it, prove each criterion to the depth its
  kind needs, and publish criteria and proof together on the PR. intent.mjs lints, seals,
  publishes, and lists what a loop must prove again. Used by aw, aw-verify, review-loop,
  and atelier; works in any session. Triggers on "write acceptance criteria", "/intent".
argument-hint: '--check | --seal [--after-build] | --publish --pr <url> | --affected --since <sha> [--failed <ids>] (--body-file <path> | --pr <url>)'
license: MIT
disable-model-invocation: false
metadata:
  author: mthines
  version: '1.0.0'
  workflow_type: contract
  tags: [workflow, intent, acceptance-criteria, proof, verification, contract]
---

# Intent

Intent is what a change must do and how each part is proven.
It is the only planning artifact: one region, written before the code, sealed, and published in the PR description.
Every other skill reads it; none keeps its own copy.
A script decides every question about it, never your judgment.

**Why:** [`references/design.md`](./references/design.md).

## The loop

1. **Read** every `AGENTS.md` and `CLAUDE.md` from the directories you will touch up to the repo root; the most specific wins ([`rules/profiles.md`](./rules/profiles.md#read-the-guidance-files)).
2. **Write** `.agent/<branch>/intent.md` holding the region ([Write the region](#write-the-region)).
   Before the first `--check`, read the fast lane once: `node "$L" search --prefix aw-verify --paths <the files you will touch, comma-separated>`. Each `- [aw-verify::<profile>:<item>@<glob>] <lesson>` line it prints is a past verification failure: append a criterion for it, or sharpen the row that covers that profile item; `arm=off` means none (`agents/shared/rules/memory-buckets.md` § Fast lane).
3. **Check** with `intent.mjs --check --body-file .agent/<branch>/intent.md --since <base>`; fix every problem it prints, including each task profile it says applies ([Task profiles](#task-profiles)).
4. **Seal** with `intent.mjs --seal --body-file .agent/<branch>/intent.md` before the first source edit; the first seal runs every test command and refuses one that already passes (a filter matching no test exits 0).
   A `ui` row's `(base: …)` clause is a claim the seal freezes: observe it once on the unchanged code first (one screenshot or measurement); when it does not reproduce, write what you saw instead, or drop the clause and name it under `Not checked:`.
5. **Build** one criterion at a time, checking each before the next ([Build in small loops](#build-in-small-loops)); append a criterion when a guidance file or the code reveals one, then `--seal` again.
   Before Prove, run `--check --since <base>` once more: the diff can apply a profile the criteria did not, and its criteria are appended the same way.
6. **Prove** each criterion by its method ([Prove by method](#prove-by-method)).
7. **Publish** with `intent.mjs --publish --pr <url> --body-file .agent/<branch>/intent.md` once the PR exists; the verifier's report sits beside it.

```text
✗ edit src/ first, then write criteria that match what you built
✓ write → --check → --seal → edit src/
```

Build may append sealed criteria, but never changes or removes an existing one on its own authority; `--seal` refuses anything else.
When one turns out wrong, [amend it](#amend-a-sealed-test-row) when the fix is small and the Door allows it; otherwise request a [human-approved reseal](#human-approved-reseal).

## Human-approved reseal

Ask a person only when what must be true has to change, or when [amend](#amend-a-sealed-test-row) refuses the fix.
A command that holds a path from this machine is never a reason to ask: amend it.

Before editing the local intent file as a proposal, copy the contract being replaced to a file next to it (`cp .agent/branch/intent.md .agent/branch/intent.was.md`; use the PR's region when the PR holds a different sealed set).
Run one standalone command with literal paths, absolute `--body-file` and `--was` paths, `--behavior`, and `--reason`.
The person is approving a behavior change, not an edit to a list, so both texts are plain product language: no AC ids, no criterion wording.
`--behavior` says what the product does differently once the reseal stands, as a user or caller sees it.
`--reason` says why that is needed: the requirement that changed, or what the old criteria got wrong.
The guard opens the confirmation with those two texts, then lists the exact contract edits (added, changed with was and now, removed, and a count of the unchanged) as supporting detail, and the script that will run.
It refuses a reseal without `--behavior`, `--reason`, and `--was`, with an AC id in either text, or when the `--was` file's seal differs from the `Sealed:` line still in `--body-file` (so edit the proposal in place and keep its old seal line); use one single-quoted sentence each:

```bash
node /absolute/path/intent/scripts/intent.mjs --seal --reseal --after-build --body-file /absolute/path/.agent/branch/intent.md --was /absolute/path/.agent/branch/intent.was.md --behavior 'A GitHub, GitLab or account card opens its setup in place, with no intro card or Connect button first' --reason 'You asked for inline setup after the criteria were sealed, and no criterion covered it'
```

```text
✗ --behavior 'AC-7 added, AC-3 names GitLab'    # an edit to a list, not a behavior
✓ --behavior 'The setup card opens in place, with no Connect button first'
```

In Amp, only the human-only confirmation authorizes execution; in Claude Code, approve the native command permission prompt.
Chat approval can request that confirmation, but never substitutes for it, and a question, "ignore those errors", or "ship it" grants no reseal permission.
Approval covers only this invocation; Amp rejects it if the intent file changes while the confirmation is pending.
Declined or unavailable confirmation → stop with `Needs you: approve — <the behavior that changes, in one line>, because <why>`, so the person can decide from that line alone; retry only when the person asks, or let them run the command directly.
Without the guard, require a user message naming the proposed criterion change and explicitly authorizing its reseal before running the command.
After resealing, run `--check`, re-prove the changed criteria, and publish the contract; reseal approval waives no proof, review, CI, or merge gate.

## Write the region

Format: [`rules/region-format.md`](./rules/region-format.md).

```markdown
<!-- intent:v1 -->
Done when: a signed-in admin can enable SSO and the next login uses it.
Door: one-way:outward — changes how every user of the org logs in
- AC-1 [ui:/settings/sso]{apps/web/settings/sso/**} Admin sees an "Enable SSO" toggle — proof: ui
- AC-2 [api:POST /sso/enable]{apps/api/sso/enable.ts} Returns 403 for non-admins — proof: test `pnpm vitest run apps/api/sso`
- AC-3 [human:design] Toggle copy approved by design — proof: human
<!-- /intent -->
```

1. Write one `Done when:` line: the outcome a reviewer checks first.
   Then one `Door:` line, decided from the request before any code: `two-way` when a plain revert undoes it; `one-way:<tier>` for a migration, deletion, schema, API, auth, or billing change, or an effect outside the system. It decides whether Build adds a flag, a contract, or waits for a person; the merge gate still refuses a one-way diff this line missed.
2. Write one row per observable outcome, numbered `AC-1`, `AC-2`, …; at least one row, always.
3. Give each row a surface `[kind:target]`, and owned-file globs in `{ }` when you know which files implement it.
4. Give every `test` row its command in backticks: the command is the proof, so a test row without one cannot be sealed.
   The command must run on any machine: `--seal` and `--amend` refuse the path of a file under a home directory, a temp directory, or `.agent/`, which the report refuses to publish.
   Call a sibling skill's script through `"$ATELIER_DIR"` or `"$DOCS_DIR"`, which `intent.mjs` sets for every test command it runs.

   ```text
   ✗ - AC-7 [lib:docs] No stale reference — proof: test `node /home/me/.cache/skills/docs/scripts/drift.mjs`
   ✓ - AC-7 [lib:docs] No stale reference — proof: test `node "$DOCS_DIR/scripts/drift.mjs"`
   ```

5. State the outcome, never the implementation: a criterion survives a refactor.
6. Run the five tests in [`rules/criterion-quality.md`](./rules/criterion-quality.md) on every row: observable, on the changed target, fails on base, reachable, and not by construction ([why](./references/criterion-quality.md)).

```text
✗ - AC-1 [lib:auth] Add a checkAdmin() helper — proof: test `pnpm test`        # an implementation step
✓ - AC-1 [api:POST /sso/enable]{apps/api/sso/**} Returns 403 for non-admins — proof: test `pnpm vitest run apps/api/sso`
```

Copy a `test` command's invocation (flags, working directory) from the repo's CI workflow or package script, narrowed to the change; before sealing, run it once and read why it fails: an import, package, or flag error means the command is wrong, not that the behaviour is missing.
A by-hand run gets no `$ATELIER_DIR` or `$DOCS_DIR`, so first export each one the command uses as that installed skill's directory.

## Build in small loops

Build criterion by criterion, never all of them and then the check.
After the edit for one criterion, check it before starting the next:

| Its proof | The in-build check |
| --- | --- |
| `test` | `intent.mjs --run --only AC-<n> --head <sha> --body-file <file>`, exit 0 |
| `ui` | render the state it names (the story, or the page on the dev server), screenshot it, and look at the image against the criterion and the profile items it covers: layout, tokens, states, focus |
| `api` | one request against the local server, status and body against the criterion |
| `telemetry`, `human` | nothing during Build; the verifier proves it |

A check that fails is fixed before the next criterion starts.

Every test the change adds or touches, UI or not, must test behavior and be deterministic, or it proves nothing:

1. Assert what a caller or user observes through the public interface: a return value, a response, the rendered DOM, a stored row. Never a private helper, a mock's call order, or incidental formatting; a refactor that keeps the behavior must keep the test green.
2. It must fail on a plausible wrong implementation: a test that passes whatever the code does is deleted, not kept for coverage. Delete such a test the change wrote or touched; name any other one you meet under `Not checked:` instead of deleting it.
3. Wait on a condition (`findBy…`, `waitFor`, `expect.poll`), never a fixed sleep or timeout.
4. Mock the network at the boundary; pin the clock, random seed, locale, and viewport; turn animations off except in the motion test itself.
5. Run a new test three times before its criterion counts; any differing result is a bug to fix, never a reason to retry.

```text
✗ await sleep(500); expect(button).toBeEnabled()          # passes on a fast machine, fails in CI
✓ await expect(button).toBeEnabled()                       # waits for the state, with the runner's timeout
✗ rerun the Storybook test until it goes green, then seal
✗ expect(saveSpy).toHaveBeenCalledWith(draft)               # the implementation's call, not the outcome
✓ expect(await screen.findByText("Saved")).toBeVisible()    # what the user sees
```
An in-build check is the builder's feedback, never proof: the verifier still proves every criterion at the end, and only its result counts.

```text
✗ build the form, the dialog, and the list, then open the browser once at the end
✓ AC-1 dialog opens → screenshot shows the dialog → AC-2 keyboard order → Tab through it → AC-3 states → render loading and error → next
```

## Task profiles

A profile is the criteria every task of one kind needs: `ui-component` (primary task, disclosure, states, layout, keyboard, a11y, design tokens, consistency with existing components, repeat, interrupt, retry, invalid input, motion) `api-endpoint` (lifecycle, contract, validation, idempotency, auth, errors, existing patterns, performance, telemetry), `tests` (provenance, red-first, branches, public API), and `docs-drift` (no stale references, placement, budget, earned lines).
A repo adds or replaces one in `.agents/intent/profiles/<name>.md`.
`--check` fails until the region covers each profile that applies, with a criterion per item (one criterion may cover several) or `n/a — <reason>`, listed on a `Covers <name>:` line.
The edge cases (a double press, leaving mid-flow, a retry, wrong input) and the layout check are profile items, so they are sealed criteria whose failure fails the change.
Format and rules: [`rules/profiles.md`](./rules/profiles.md).

```text
✗ - AC-2 [ui:/settings/team] The dialog looks good and is accessible — proof: ui
✓ - AC-2 [ui:/settings/team]{apps/web/team/**} Tab reaches Email → Role → Send → Cancel, Escape returns focus to "Invite" (base: focus escapes) — proof: ui
  Covers ui-component: primary-task=AC-1; keyboard=AC-2; …; motion=n/a — no animation
```

## Choose the proof method

Pick the first row that holds:

| # | The criterion is decided by | Proof |
| --- | --- | --- |
| 1 | a person's judgment, approval, or an action only a person can take | `human` |
| 2 | a span, metric, log, or web event being emitted with given attributes | `telemetry` |
| 3 | what a user sees or does in the running app: a signed-in session, real data or a real backend behind the screen, or a flow across pages — anything no component test can render | `ui` |
| 4 | an HTTP or RPC request and its response against a running service | `api` |
| 5 | anything a command decides (unit, integration, lint, build, grep, a script's exit code), including a component test: jsdom for state, text, ARIA, and events; a real browser (Storybook interaction tests, Vitest browser mode, Playwright component tests) for layout, styles, focus, viewport, and motion. A hand-written fake `document` is not a DOM | `test` |

```text
✗ AC-3 Toggle copy approved by design — proof: ui       # a browser cannot approve copy
✓ AC-3 Toggle copy approved by design — proof: human    # a planned stop, known before Build
✓ AC-2 [ui:/signup] Typing an email enables Submit — proof: test `vitest run signup.dom.test.ts`        # jsdom: a DOM state
✓ AC-3 [ui:/signup] At 320 px the button stays on screen — proof: test `test-storybook --story signup`   # a real browser, one component
✗ AC-3 [ui:/signup] At 320 px the button stays on screen — proof: test `vitest run`   # jsdom has no layout engine
✓ AC-4 [ui:/settings/sso] After enabling SSO, signing in again redirects to the provider — proof: ui   # the running app, across pages
```

## A repo's own witness: `custom <name>`

A sixth method, `proof: custom <name>`, names a witness the repo defines in `.agents/aw/verify/<name>/verify.yml` (or `verify/<name>.yml`): a live DAW, a CLI run, a hardware rig.
The table above stays first-match and does not list it: choose `custom <name>` only when the repo defines that witness, and use the table for every other criterion.
`--check` and `--seal` refuse a name with no config, a name a built-in method owns, and a `custom` with no name; the witness name is part of the seal.
`--check --since <base>` also prints a `· note:` when a changed file matches a witness's `applies.paths` and no criterion names it, and refuses when that witness sets `applies.required: true`.
The witness's lifecycle, manifest, and output contract: the `aw-verify` skill's `rules/custom-verify.md`.

```text
✗ - AC-3 [cli:reaper]{src/**} Render equals live — proof: custom reaper     # no .agents/aw/verify/reaper/verify.yml → INTENT: invalid
✓ - AC-3 [cli:reaper]{src/**} Render equals live — proof: custom reaper     # with the witness config in the repo
✗ - AC-4 [ui:/x]{x/**} X shows — proof: custom ui                           # ui is a built-in method; write proof: ui
```

## Prove by method

Proof depth follows the methods the region holds, never a tier label.

| Method | Proved by | Needs a running app |
| --- | --- | --- |
| `test` | its command, exit 0, on the PR head; CI reruns it | no |
| `ui`, `api`, `telemetry`, `custom <name>` | `aw-verify` against a local stack, the preview, or the repo's own witness | yes |
| `human` | a person's recorded word (`prove.mjs --human`) | no |

`--check` prints which criteria need a runtime; when the count is 0, no stack, browser, or telemetry query runs.
A docs or copy change is one `test` row (`pnpm lint`, a `grep`, the build) and nothing more: cheap, never absent.
The method never decides whether a reviewer sees a change: a diff that changes a rendering file also carries screenshots, whatever its rows prove with (`aw-verify` `rules/media-evidence.md`).

## Amend a sealed test row

Build learns things the first read of the request missed: a checker that flags a path the repo already owns, a test command that needs a flag.
When a sealed `proof: test` row fails for a reason the code or the output shows, and the fix keeps the row checking the same outcome, amend it instead of stopping.

1. Read `node "$A/atelier.mjs" config --amend` (`AMEND: off|two-way|flag-contained`; outside an atelier run: `two-way`) and pass the value as `--max-door`; in a repo with `.agents/aw/atelier.yml`, `--amend` refuses to run without it.
2. Run `intent.mjs --amend AC-<n> --command "<new>" [--statement "<new>"] --reason "<what you found, citing the file or output>"`.
3. Run `--run` again, then `--publish`: the PR keeps the old row under `Amended:`, so the reviewer and the person see what moved.

**A command that holds a path from this machine** can never be published, so replace it yourself: `--amend AC-<n> --command "<portable command>" --reason "<why>"`, with no `--statement` change.
It works at any Door and on a row or region that used up its amendments, and spends none; only `--max-door off` refuses it.
Its `Amended:` line carries `(repair)` after the new seal, which is what keeps it out of the amendment count.

```text
✗ Needs you: approve — reseal AC-11, its command points into this machine's cache
✓ --amend AC-11 --command 'node "$DOCS_DIR/scripts/drift.mjs"' --reason "the report refuses the sealed command's /home path"
```

The script refuses, and then you stop with `Needs you: decide — AC-<n> is wrong because <reason>`, when:

| Refusal | Why |
| --- | --- |
| the region is unsealed | edit the row and `--seal` |
| the region has no `Bound:` line, or the Door or the `Amended:` log changed after sealing | a person reviews the change and reseals |
| the Door is past `--max-door` (`outward` and `irreversible` amend only a machine path) | a person approves a riskier change |
| the row is not `proof: test` | the proof method never changes |
| the row was amended before, or two rows already were | a third change means the criteria are wrong, not the instrument |
| `--reason` is under 20 characters | the log must name what the build learned |

Amend only to make the command or wording fit the intended outcome. Never amend to make the current code pass:

```text
✓ AC-6 flags promoted.txt, a ledger path lessons.mjs already writes → --amend AC-6 --command "… | grep -vE '…|promoted\.txt'" --reason "promoted.txt is written by lessons.mjs, not this change"
✗ AC-2 expects 403, the code returns 200 → --amend AC-2 --statement "returns 200"      # the outcome changed: Needs you: decide
```

**Why:** the agent that writes a criterion and fails it is the worst judge of loosening it, so the rule bounds the change (one row, twice a run, a limited Door) and logs it, instead of trusting the agent's reading of "low risk"; a machine path is exempt because a script, not the agent, decides it is broken ([`references/design.md`](./references/design.md#a-person-is-asked-about-outcomes-not-commands)).

## Decide with the script

```bash
I="${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/intent}/scripts/intent.mjs"
L="$(cd -P "${CLAUDE_SKILL_DIR:-$HOME/.claude/skills/intent}/../../.." && pwd)/agents/shared/scripts/lessons.mjs"   # the fast lane
node "$I" --check    --body-file <file> | --pr <url> [--since <base> | --changed-file <path>…]
node "$I" --seal     --body-file <file> [--reseal | --after-build]
node "$I" --amend    AC-<n> (--command "<new command>" | --statement "<new wording>") --reason "<what the build learned>" --max-door <off|two-way|flag-contained> --body-file <file>
node "$I" --publish  --pr <url> --body-file <file>
node "$I" --affected --since <proven head> [--head <sha>] [--failed <ids>] --body-file <file> | --pr <url> [--changed-file <path>…] [--shared <glob,…>]
```

| Mode | Prints | Exit |
| --- | --- | --- |
| `--check` | `INTENT: ok — <n> criteria (<k> need a human[: ids]; <r> need a runtime[: ids]; sealed <hash>\|unsealed)[ · profiles: <names>]` or `INTENT: invalid — <first problem>` | 0 / 1 |
| `--seal` | `SEALED: <hash>`; the first seal refuses a test command that passes on the unchanged code (`--after-build` skips that run when the change is already in the checkout); extends an existing seal only over appended rows (`--reseal` is a person's override) | 0 / 1 |
| `--amend` | `AMENDED: AC-<n> (Sealed: <old>→<new>)`; rewrites one sealed test row's command or wording, reseals, and logs `Amended:` in the region; refuses beyond the limits in [Amend a sealed test row](#amend-a-sealed-test-row) | 0 / 1 |
| `--publish` | `PUBLISHED: <n> criteria (Sealed: <hash>)`; refuses an unsealed body or a PR holding other sealed criteria; a PR's older seal passes only when re-hashing the rows with each `was:` row restored reaches it, or when its rows are a prefix of these (rows appended after it, with no new `Amended:` line), the Door is unchanged, and the PR's own `Amended:` lines still lead the log; a person's trailing-row removal on the PR is indistinguishable from rows appended locally, so re-read the PR's region before publishing a stale local body | 0 / 1 |
| `--affected` | `AFFECTED: <ids\|all\|none> — <reason>` | 0 |

Exit 2 is a usage, read, or `git diff` error: report its stderr, never treat it as a verdict.
After a loop, prove again only what `--affected` lists, per [`rules/re-proof.md`](./rules/re-proof.md).

## Hard rules

- **Never skip intent.** Every autonomous PR carries at least one criterion and its proof.
- **The script decides.** Valid, sealed, and affected come from `intent.mjs`; proven comes from the verifier.
- **Never edit a sealed criterion.** `--check` fails on any change; append a new one or stop and ask.
- **Cover every profile that applies.** `n/a` needs a reason the task cannot have that item.
- **Never write a verdict by hand.** Only the verifier that ran the proof, or a person's recorded word, writes one.
- **Never narrow on doubt.** `AFFECTED: all` means prove all.
- **One region, one place.** Never copy criteria into `plan.md`, a state comment, or a second file.
