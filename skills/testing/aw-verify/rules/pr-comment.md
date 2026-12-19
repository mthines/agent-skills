---
title: PR comment — one verify report per PR (the description on your own PR, else a comment), one region per witness, progressive disclosure
impact: HIGH
tags:
  - pr-comment
  - attach-media
  - aw-verify
  - ui-verify
  - telemetry-verify
---

# PR comment

`aw-verify`, `ui-verify`, and `telemetry-verify` post their proof to **one** verify report per PR, whichever account the run posts from; each witness owns one region of it.
[`scripts/verify-comment.mjs`](../scripts/verify-comment.mjs) is the only writer: it picks where the report lives, splices a region, keeps the others, records the run it replaced under **Previous runs**, and refuses a local path.

## Where the report lives

| PR | The report is |
| --- | --- |
| Your own (the PR author is the GraphQL `viewer`, both lowercased with one trailing `[bot]` stripped), or one whose body already holds the report and whose author is an app or has repo access (`author_association` `OWNER`, `MEMBER`, or `COLLABORATOR`) | A region at the end of the PR description, `<!-- verify:report -->` … `<!-- /verify:report -->`; no verify comment is posted |
| Anyone else's, or the PR cannot be read | One comment whose first line is `<!-- verify:report -->` |

`--to body` or `--to comment` overrides the choice; the default is `--to auto`.
Each marker counts only on a line of its own, so a description that quotes them inline holds no report; a report a fork author planted in their description is never adopted, the same trust rule the comment path applies.
In the body, the script replaces only its region and keeps every character outside it, so the author's text and the media region stay.
An own PR that already has a verify comment moves it once: the comment's regions and history seed the body, and the comment becomes a one-line pointer, first line `<!-- verify:moved -->`.
The comment takes the report instead when the body would pass GitHub's 65,536-character limit, or when the body edit is refused (HTTP 403 or 404); it starts from the body's report, and past the limit the body drops its copy. Any other GitHub failure exits `2`.

```text
✗ an own PR gets a verify comment, and the next run from Agent0 adds a second report in the body
✓ node "$VC" --pr <url> --section aggregate --file report.md --replace-all
  # own PR → the description's verify region; someone else's PR → the one verify comment
```

## Visible, collapsed

Everything a skill writes into the PR description is readable by a reviewer and closed by default: the HTML-comment markers are the only invisible part, and the content sits in a `<details><summary>` that says what it is.
`verify-comment.mjs` refuses an `intent` region that holds an HTML comment or does not open with `<details><summary>`.

```text
✗ <!-- verify:section=intent -->\n<!-- AC-1 [ui:/x] … -->            (a reader sees nothing)
✓ <details open><summary>📋 Acceptance criteria · 3 ⬜ · 1 guardrail</summary>\n\n<br>\n\n<details><summary>⬜ <b>AC‑1</b> Short title</summary>\n\n…\n\n**Checked:** ui:/x · …\n\n</details>\n</details>
```

## Contents

- [Where the report lives](#where-the-report-lives)
- [Regions and owners](#regions-and-owners)
- [When to post](#when-to-post)
- [Layout: verdict, criteria, media, then Details](#layout-verdict-criteria-media-then-details)
- [Before/after capture](#beforeafter-capture)
- [Media](#media)
- [Media provenance](#media-provenance)
- [Write the region](#write-the-region)
- [Report line](#report-line)

## Regions and owners

| Region | Owner | Written when |
| --- | --- | --- |
| `intent` | `aw-verify`, and `/aw` when it opens the PR (`--from-plan`) | Every run with a PR, on the same trust rules as the report ([§ When to post](#when-to-post)), before the first probe; the criteria are a living checklist: each run changes only the leading status of each line through `--marks` (`⬜ ✅ ❌ ⏭️`, and `🚀` from `deployment-verify`), so `--replace-all` keeps it, it never folds as an older run, it never enters **Previous runs**, and once the PR is merged an existing one is frozen ([`intent.md § Step 6`](./intent.md#step-4--publish-the-criteria-on-the-pr)) |
| `aggregate` | `aw-verify` | Every run with a PR, on your own PRs and trusted bots' PRs without asking, on anyone else's after a yes — `policies.pr_comment` never suppresses it; `--replace-all` drops the other regions, because the aggregate already holds the browser, adversarial, and telemetry proof |
| `ui` | `ui-verify` | A standalone `run` or `verify` with a PR |
| `telemetry` | `telemetry-verify` | A standalone run with a PR |

A later standalone run adds its region beside the aggregate; each region names the head SHA it verified, so a reader can tell which is newer.
A comment written before regions existed is kept as the `aggregate` region.
On a PR whose report is a comment, the PR has one verify comment, whoever's account the run posts from: the script edits the PR's newest marker comment written by an app, by someone with access to the repo (`author_association` `OWNER`, `MEMBER`, or `COLLABORATOR`), or by the account running it (GraphQL `viewer`, so a fork author re-uses their own), so a run from Agent0 (a bot account) and a run from a local session (your own) update the same comment, and a drive-by commenter's fake report is never adopted.
Before it replaces a region, the script adds one line for the old run (`<sha7> · <section> · <headline> · replaced <date>`) to its own region, `<!-- verify:history -->`, rendered as a collapsed **Previous runs** list of at most 10 entries; a region author never writes it.
A comment the token may not edit (HTTP 403 or 404) gets a new comment that carries its regions and history forward; any other GitHub failure exits `2` and posts nothing.
The script also does what a region author must not do by hand:

| It | Because |
| --- | --- |
| Renders the `aggregate` region first, then `intent`, `ui`, `telemetry`, and **Previous runs**, whatever order they were written in | A reviewer reads the verdict before the criteria it was judged against |
| Moves the aggregate's metadata line (its first whole-line `<sub>…</sub>`) into its own last block, `<!-- verify:footer -->` … `<!-- /verify:footer -->`, and reads it back as part of the aggregate | Commit and time close the report, and every gate still reads them from the aggregate; a region author never writes the footer markers |
| Replaces `{{UPDATED}}` with the write time (`YYYY-MM-DD HH:MM UTC`) | The time a reviewer sees matches **Previous runs** |
| Adds the blank lines GitHub needs after `</summary>` and before `</details>` | Without them the reviewer sees raw Markdown |
| Folds a `ui` or `telemetry` region on an older commit than the PR head (read from the PR; the region just written when it cannot be read) into one closed `Older run on <sha7>: <headline>` row, including a late run on an older commit. **The `aggregate` never folds**: on an older commit it stays open and gains one line, `Tested on <sha7>; the PR head is now <sha7>`, because a PR that holds only closed rows shows no verdict. With a checkout (`--repo-dir`, else cwd) and the sealed `intent:v1` region, the line names the criteria the diff since then touched (`re-verify AC-2`), or says no criterion's files changed and the verdict still holds; `--check --proven` accepts the older report on the same terms (`affectedSince`). Re-run the named criteria on the head to clear the line | A stale ✅ never reads as the current verdict, and the aggregate never hides |
| Refuses (CLI) an `aggregate` whose text outside `<details>` is only its headline: the summary, what needs a human and the findings go in the open, above **Details**. The gate (`--check`) fails the same report | A reviewer who sees only closed rows learns nothing; the text must reach at least 40 characters outside `<details>` |
| Uploads every local image and recording the region names (a markdown image, an `<img src>`, or a bare `.mp4`, `.mov`, `.webm` line) to GitHub and swaps the path for its `user-attachments` URL, before the write. `--no-upload` turns it off. A file that is missing or over 10 MB stays a path, and the local-path refusal then names it | A report never ships a path a reviewer cannot open. `--dry-run` and `--print` skip the upload and the refusal, so use them only to preview |
| Posts one notice comment, `Verify re-ran on <sha7>: ✅ → ❌. See the report`, first line `<!-- verify:notice -->`, when a run changes the verdict glyph a reader last saw (the section's own, else the report's first region), also when the report lives in the body | Editing a comment or a description notifies nobody; a changed verdict must |

## When to post

Take the first row that applies.

| Condition | Result |
| --- | --- |
| `ui-verify` with `--post-findings` and a PR | Post, whatever `--no-comment` or the policy says |
| `aw-verify`'s `aggregate` region, a PR resolves, and [the PR is trusted](#whose-pr-posts-automatically) | Post automatically, without asking. `pr_comment` does not apply; `--no-comment` only defers it to the caller's `report <pr-url>` (`comment: deferred (--no-comment)`) |
| `aw-verify`'s `aggregate` region, a PR resolves, the PR is not trusted (an unknown viewer trusts only `trusted_bots`), and `--no-comment` was not passed | Do not post. Write `report.md`, print `comment: not posted (not your PR — ask)`, and ask the user once whether to post; on a yes, run the same `verify-comment.mjs` command (§ Write the region) |
| `--no-comment` was passed | `comment: not posted (--no-comment)` |
| No PR resolves (no PR for the branch) | `comment: not posted (no PR)` |
| `policies.pr_comment: never` | `comment: not posted (pr_comment: never)` |
| `policies.pr_comment: own-prs` and the viewer is unknown (`gh api graphql -f query='{ viewer { login } }' --jq .data.viewer.login` fails or is empty) | `comment: not posted (pr_comment: own-prs, identity unknown)` |
| `policies.pr_comment: own-prs` and [the PR is not trusted](#whose-pr-posts-automatically) (the author differs from the viewer after the same normalization, and is not in `trusted_bots`) | `comment: not posted (pr_comment: own-prs, not your PR)` |
| Otherwise, including no policy set (default `always`) | Post |

### Whose PR posts automatically

A PR is **trusted** when its author is the viewer, or a bot account listed in `policies.trusted_bots` (default `[]`; for example `[dash0-app]` for Dash0's own PR bot).
Compare logins after this normalization on both sides: lowercase, strip a leading `app/` (the `gh` CLI prints bots as `app/dash0-app`; GraphQL prints `dash0-app`), and strip one trailing `[bot]`.
Read the author with `gh pr view <pr> --json author --jq .author.login` and the viewer with `gh api graphql -f query='{ viewer { login } }' --jq .data.viewer.login`; an unknown viewer trusts only the listed bots.
Everyone else's PR is never posted to without a yes from the user, because a comment notifies the PR's author and its watchers.

### Always the same format, always from the script

The comment is the `aggregate` region of `<!-- verify:report -->`, and the only way to write it is `verify-comment.mjs` fed by a `report.md` rendered from [`templates/report.md.template`](../templates/report.md.template).
This holds when the run was driven by hand (a Chrome session, a single probe, a quick re-check): fill the template from what you observed, then run the script.
Never `gh pr comment` or `gh pr edit` a hand-written body, and never use `attach-media --to comment` for proof; upload the screenshot, put its URL in the media strip, and let the script write the comment.
When a hand-written comment already exists, post the real one first, then delete the hand-written one, but only when it does not start with `<!-- verify:report -->` and its URL differs from the one the script printed: the script edits a marked comment in place, so a marked one may now be the real comment.

**A parent never lets a child post.** `aw-verify` passes `--no-comment` to every `telemetry-verify` call, and so does every other skill or agent that calls `telemetry-verify` for its own receipt (`verify-behavior`, `measurable`, `pr-reviewer`); the parent posts the child's proof inside its own region.

```text
✗ the same call without --no-comment
  # telemetry-verify posts its own region, then aw-verify's aggregate replaces it — two writes, one wasted
✓ Skill("telemetry-verify", "--env local --windows … --no-comment")
```

## Layout: verdict, criteria, media, then Details

A reviewer reads top-down and stops once they trust the result, so the report opens with the verdict and one sentence, shows what needs a person, then the proof grouped by promise.
A **promise** is one requirement of the brief and the criteria that cover it (`(covers: R-n)`); the criteria rows and the proof use the same promise names, in the same order.
The acceptance criteria sit once, between the verdict and the proof, in the `intent` region ([`intent.md § Step 6`](./intent.md#step-4--publish-the-criteria-on-the-pr)); the report never repeats them.
The verdict is one short line (`## ✅ Verified`) with the done line under it as a `###` heading; a clean run writes no summary sentence, because the criteria rows show the result.
Each criterion is one collapsed row (mark, ID, short title) that opens to the criterion, what was checked, what was not, and clickable evidence ([`intent.md § Row body`](./intent.md#step-4--publish-the-criteria-on-the-pr)).
The script writes the aggregate's proof after the criteria (the footer), and the metadata line, which only the gates read, as the last line inside Details.

```markdown
## ✅ Verified

### A saved view can be renamed in place

<details open><summary>📋 Acceptance criteria · 4 ✅ · 1 guardrail</summary>

<br>

**A view can be renamed in place**

<details><summary>✅ <b>AC‑1</b> Enter saves the new name</summary>

When the user presses Enter in a view's name field, the list shall show the new name.

**Checked:** ui:/views · seen in the browser at 1280 and 375 px

</details>
<details><summary>✅ <b>AC‑2</b> Escape keeps the old name</summary>

When the user presses Escape while renaming, the list shall keep the old name.

**Checked:** ui:/views · seen in the browser

</details>

**The new name survives a reload**

<details><summary>✅ <b>AC‑3</b> The name survives a reload</summary>

When the page is reloaded after a rename, the list shall show the new name.

**Checked:** ui:/views · seen in the browser

</details>
<details><summary>✅ <b>AC‑4</b> A rename is stored</summary>

When a rename is saved, `PUT /api/views/:id` shall return 200 with the stored name.

**Checked:** api:PUT /api/views/:id · read from its trace

<sub>Evidence: [trace](https://app.dash0.com/…)</sub>

</details>

**Guardrails**

<details><summary>🛡️ <b>G‑1</b> The views order is unchanged</summary>

Keep unchanged: the order of the views list.

**Checked:** guardrail

</details>
</details>

▶️ ✅ <b>The whole flow: rename a view, then reload</b> → the new name stays <sup> · AC-1,AC-3 · 3e8b1d2</sup>

https://github.com/user-attachments/assets/…

#### ✅ A view can be renamed in place · 2 of 2 criteria

| ✅ Enter → the new name shows | ✅ Escape → the old name is kept |
| :---: | :---: |
| <img src="https://github.com/user-attachments/assets/…" width="420" alt="The list shows the new name · AC-1 · 3e8b1d2"> | <img src="https://github.com/user-attachments/assets/…" width="420" alt="The row shows the old name again · AC-2 · 3e8b1d2"> |

#### ✅ The new name survives a reload · 2 of 2 criteria

| ✅ Reload → the new name is still there |
| :---: |
| <img src="https://github.com/user-attachments/assets/…" width="420" alt="After a reload the list still shows the new name · AC-3 · 3e8b1d2"> |

*Not pictured: the saved name the API returns. Its trace proves it.*

<details><summary>Details</summary>

…

<sub>`3e8b1d2` · preview · 0 findings · updated {{UPDATED}}</sub>

</details>
```

### Visible parts, in this order

| # | Part | Holds | Never |
| --- | --- | --- | --- |
| 1 | Headline | `## <Verdict> — <what the change does, in the user's words>`, at most 70 characters; verdict text and emoji from [`report.md § Verdict`](./report.md#verdict), with no emoji before `Not verified`. A standalone `ui` or `telemetry` region uses `###` | An agent name, a SHA, or an environment |
| 2 | Summary | One sentence on what works for the user; under a clean ✅, `**Nothing needs your attention.**` on the same line (§ Attention line) | The run's reasoning about its environment; an open item, a reason, or a next step |
| 2b | Attention alert | One GitHub Note with the title from § Attention line and one plain bullet per item (no checkbox); omit under a clean ✅ | A task longer than one sentence, or a second alert |
| 3 | Worth a look | `#### Worth a look in the preview` and a `- [ ] **AC-n:** …` checklist for each criterion covered only by tests (`⏭️`); omitted when there is none | A table, or a criterion that already passed in the browser |
| 4 | Proof by promise | A run with media: the whole-flow recording, then one heading per promise with its screenshots under it (§ Media strip). A run without media: the promise table (§ Promise table) | Both in one report; a screenshot whose promise the reader has to work out |
| 5 | Skipped line | `⏭️ *Not checked <where>: <what>; <what covers it instead>.*`; omitted when nothing was skipped | A skipped item as its own row |
| 6 | Details | One closed `<details><summary>Details</summary>` (§ Details) | A second collapsed block beside it |
| 7 | Metadata | The last line inside Details, one `<sub>` line on its own: seven-character head SHA in backticks, environment, finding count (`<n> findings (<k> fixed)` after a fix loop), `updated {{UPDATED}}` (the script stamps it; a reviewer never sees it) | A URL, a time the agent typed, a CI state, or a second whole-line `<sub>` above it |

### Promise table

A report with no screenshot or recording shows one row per promise, so a reviewer sees which promise holds without opening the criteria.

```markdown
| | Promise | Proven |
| :-: | :-- | :-- |
| ❌ | **A checks-only report states the result** | 2 of 3 · AC‑7 fails on the branch |
| ✅ | **The verdict comes before the criteria** | 1 of 1 · AC‑1 |
| 🛡️ | Guardrails | 2 declared · G‑1, G‑2 |
```

1. One row per promise that has criteria; a promise's status is the worst of its criteria, in the order ❌, ⬜, ⏭️, ⚠️, ✅.
2. Rows that are not ✅ come first, in that order; the rest keep the brief's order.
3. The **Proven** cell reads `<k> of <n> · <the AC ids>`, or names each exception in words.
4. The last row is `🛡️ | Guardrails | <n> declared · <the G ids>`, omitted when the brief has none.
5. Criteria that cover no listed requirement form one row named `All criteria` (alone) or `Other criteria`, listed first.

`verify-comment.mjs` renders this table; never hand-write one for a run that has media.

### Attention line

A reviewer who sees anything but ✅ finds the reasons in the same place, in the same shape, every run: one GitHub alert directly under the summary sentence, one bullet per reason.
It is the report's only coloured block, so a clean ✅ has none.

| Open item | Renders |
| --- | --- |
| ✅, no bullets | `**Nothing needs your attention.**` on the summary's line; no alert |
| A failed check, an in-scope defect, or a broken environment | `> [!NOTE]`, then `> **Checks need a fix**` |
| Missing or inconclusive evidence without a named human-only prerequisite | `> [!NOTE]`, then `> **Verification still needed**` |
| Only human verification, authorization, review, or a rollout decision remains | `> [!NOTE]`, then `> **Needs your verification**` |

Use a Note for every follow-up alert; choose the first applicable title above and keep the verdict's evidence requirements unchanged.
Say `Rollout verification awaits an authorized environment` for that prerequisite, rather than `Rollout blocked` or `Do not merge` unless the merge gate actually refuses.

Every line of the alert starts with `>`, the title line and the first bullet are separated by one `>` line, and the alert is followed by a blank line.

**Bullet shape**, every verdict and region: one line, what is wrong, then what to do. A reader should get it at a glance and open the criteria or the code for more.

```text
- **<AC id or short label>** <what is wrong, plain words> → <what to do>
```

| Field | Holds |
| --- | --- |
| `<AC id or short label>` | The criterion ID (`AC-2`), or `Blocked` for a phase that could not run |
| `<what is wrong>` | At most 70 characters, plain words, no jargon, no trailing full stop: `Replay export not checked`, `Save returns 500`, `Preview login failed` |
| `<what to do>` | A few words: `fix it`, `check it`, `run it`, `fix and rerun`, `needs you: <the decision>`, or `follow-up: <what>` (an `in_scope: false` finding) |

```text
✓ - **AC-3** Replay export not checked → check it
✓ - **Blocked** Preview login failed → fix and rerun
✗ - **AC-3 was recorded by hand, not run by the script** (not graded) → needs you: re-run it with `--run`, or accept the typed result
```

The summary above the alert is one short sentence, at most 160 characters.
The gate refuses a non-passing report whose summary, bullet count, or bullet length is past these limits.

**Bullets, in this order:**

1. Each failed check (❌), or the phase that could not run and its fix (⛔, ⏭️ `not graded`), then each flag left set because `restore` failed: `**<key>** still <value> in <service> → needs you: <the restore command>` ([`flags.md § Report`](./flags.md#report)).
2. Each open `in_scope: true` `critical`/`high` finding.
3. Each escalated finding, `needs you: <the decision>`.
4. Each open `in_scope: true` `medium` finding. An open `low` finding is a **Notes** line and never a bullet ([`report.md § What never caps the verdict`](./report.md#what-never-caps-the-verdict)).
5. In a `ui` region at ⚠️ (inconclusive): one bullet, the runner's `notes:` line in plain words, and the next step. In a `telemetry` region at ⚠️: one bullet per ambiguous journey and what would settle it.
6. Last, every open `critical`/`high` finding that does not move the verdict — `in_scope: false` ([`findings.md` § in_scope](./findings.md)), or any finding in a `ui` or `telemetry` region — the `in_scope: false` ones starting `Outside this PR:`.

- At most five bullets; past five, a last bullet `+<n> more in Details`.
- One sentence per bullet: the evidence, the log line, and the reasoning go in **Details** or **Notes**, never in the bullet.
- Every other `in_scope: false` finding is a **Notes** line and never moves the verdict ([`report.md § Verdict`](./report.md#verdict)).
- Never a separate "Open items" block, and never a reason inline in the summary sentence: this alert is the only place open items appear above **Details**.

Items in the Note are plain bullets, never checkboxes: the Note says what is open, and the verdict and criteria rows record when it is done.
Use unchecked tasks only for **Worth a look in the preview**, where a reviewer ticks what they looked at; keep unrelated observations in **Notes** as ordinary bullets.
Keep each task's wording and scope stable across refreshes.
Append `<!-- manual-check:v1 {"paths":["src/feature"]} -->` only when those repository-relative files or directories cover all code relevant to the task; omit it to bind the task to the entire tree.
Publish through `verify-comment.mjs`, which reads the live report and preserves human checkmarks only when task text, scope, and committed code match.
Missing Git objects, changed code, changed tasks, and ambiguous duplicate tasks reset to unchecked; an unchanged tree survives a rebase.
Generated `[x]` never creates confirmation, and manual checks never change AC proof, the verdict, or merge permission.

```markdown
<!-- Wrong: a handoff presented as a defect, with no action to check. -->
> [!CAUTION]
> Rollout blocked. Do not merge.

<!-- Right: the prerequisite and the manual verification are explicit. -->
> [!NOTE]
> **Needs your verification**
>
> - **AC-1** Needs Sub threads enabled in an authorized test environment → needs you: verify it
```

```markdown
<!-- ✓ -->
## ⚠️ Verified with open items — Agent0 can start a test run after approval

Agent0 only gets `testAutomation` when write approval is on, and the card states the 5-runs/30-minutes limit.

> [!NOTE]
> **Checks need a fix**
>
> - **AC-4** Testing a disabled automation returns a 500 → fix it

<!-- ✗ a heading instead of the alert: nothing sets the reasons apart from the proof below -->
#### Why not ✅

- **Testing a disabled automation fails with a 500** (medium) → fix: …

<!-- ✗ reasons inline after the summary, several findings and the evidence packed into one bullet -->
Agent0 only gets `testAutomation` when write approval is on. **Why not ✅:**
- Testing a disabled automation returns a 500, and Agent0 tells the user to "contact Dash0 support". The tool description promises it "runs whether or not the automation is enabled", and the failed call still uses up one of the approved runs (medium). Next step: …

<!-- ✗ the headline says open items, the next sentence says there are none -->
## ⚠️ Verified with open items — typed messages steer the running turn

A message typed while Agent0 works is read inside the same turn. **Nothing needs your attention.**
```

### Media strip

A screenshot proves a criterion only when the reader can tell which promise it belongs to, so each promise heads its own media.

1. **The whole-flow recording leads.** Put the worker's `walkthrough` first when available, as one caption line `▶️ <emoji> <b><what I did></b> → <what happened> <sup> · <provenance></sup>` and, on the next line, its bare `.mp4` URL.
   Preserve `Partial` and the blocker when the task stopped early.
   Custom witness videos always precede screenshots, even without a walkthrough; label each by its own criterion.
2. **One heading per promise,** in the order of the criteria rows, a promise with a failed criterion first: `#### <status> <promise> · <k> of <n> criteria`. `<status>` is the worst status of its criteria, and `<promise>` is the group row's text, verbatim. Criteria with no promise (no brief, or no `covers`) share one heading named after the headline's change.
3. **Its screenshots sit directly under the heading,** in tables of at most two columns. Never more than two columns: a narrower thumbnail is too small to read without opening it. Header cell: `<emoji> <short action → outcome>`, words only, under 40 characters, never an `AC-n`. Body cell: `<img src="<url>" width="420" alt="<what the reader should notice> · <provenance>">`. Align columns `:---:`.
4. Keep diagnostic recordings in finding threads, outside the aggregate media strip.
5. **A criterion with no picture is named,** under its promise: `*Not pictured: <what>. <What proves it instead>.*`
6. **Show up to six screenshots.** Past six, the rest go in one closed `<details><summary>+<n> more screenshots</summary>` under the last promise, each table led by a `**<promise>**` line. A `ui-verify` theme pair or a before/after pair (§ Before/after capture) is one row captioned `(light)` / `(dark)` or `Before` / `After`, counts as one screenshot, and is never split across the visible part and the fold.
7. **Provenance is mandatory and out of the way.** `<provenance>` is `AC-n[,AC-n…] · <sha>` (§ Media provenance): in a screenshot's `alt`, and inside `<sup>` at the end of a recording's caption line. `verify-comment.mjs` refuses to write any `aggregate` or `ui` region holding an image or recording without it. Never `<sub>` (the script reads the first whole-line `<sub>` as the metadata line) and never `<small>` (GitHub strips it).
8. **No media link in the criteria region,** and no `Seen in` column: the heading above a screenshot is what ties it to its criteria.

```markdown
<!-- ✓ -->
▶️ ❌ <b>Use a made-up image id</b> → it is fetched (404) <sup> · AC-2 · abc1234</sup>

https://github.com/user-attachments/assets/…

#### ❌ An unknown image id is never fetched · 0 of 1 criteria

| ❌ Made-up id → fetched |
| :---: |
| <img src="https://github.com/user-attachments/assets/…" width="420" alt="A request for an unknown id · AC-2 · abc1234"> |

#### ✅ An image renders where the answer places it · 1 of 1 criteria

| ✅ Placed → inline (light) | ✅ Placed → inline (dark) |
| :---: | :---: |
| <img src="https://github.com/user-attachments/assets/…" width="420" alt="The chart renders inline, light theme · AC-1 · abc1234"> | <img src="https://github.com/user-attachments/assets/…" width="420" alt="The chart renders inline, dark theme · AC-1 · abc1234"> |

<!-- ✗ one strip above a separate table: the reader cannot tell which screenshot proves which promise -->
| ✅ AC-1 | ❌ AC-2 |
| :---: | :---: |

<!-- ✗ the recording inside a <details> row: closed by default, so nobody sees it -->
<details><summary>✅ <b>Reload the chat</b> → …</summary>

https://github.com/user-attachments/assets/…

<!-- ✗ three screenshots folded away under "+3 more" when only five exist -->
<details><summary>+3 more screenshots</summary>

<!-- ✗ four columns: each thumbnail is too small to read without opening it -->
| ❌ Made-up id | ✅ Placed | ✅ Never placed | ✅ Own message |

<!-- ✗ full width: each screenshot is 1,000 px tall -->
![AC-1](https://github.com/user-attachments/assets/…)
```

### Before/after capture

A single "after" screenshot proves the new state exists; it does not prove anything changed, and a reviewer who was not already looking at the old screen has no baseline to compare it against.
Use this recipe whenever the acceptance criteria describe a visual change to something that already existed (a relabeled button, a restyled row, a moved control) rather than a wholly new surface, and a plain "after" shot would leave the reviewer guessing what it used to look like.

1. **Capture "after" from the PR's own checkout,** the way every other screenshot in this run is taken.
2. **Capture "before" from a second worktree checked out on the base branch**, not by stashing or checking the PR branch out in place: `git worktree add ../<repo>-before <base-branch>` (or `origin/<base>` when the base branch has no local copy), start whatever serves the UI there (a second Storybook, a second dev server, on a different port), and shoot the identical target — the same story id, the same route, the same viewport — from that worktree.
   Never `git stash` or `git checkout <base>` in the PR's own worktree to grab the "before" shot: the stash stack and the checked-out ref are shared across every worktree on the same clone, so a parallel capture, a background process, or the run itself can collide with its own baseline mid-shot.
3. **Upload both in one call** so they land together: `node "${SCREENCAST_DIR:-$HOME/.claude/skills/screencast}/scripts/annotate.mjs" …` or the plain capture tool for each, then one `attach-media` (or `upload.mjs`-equivalent) call naming both files.
4. **Embed as a pair**, two columns, `Before` then `After`, the same shape the media strip already uses for any two-column row (§ Media strip, item 6):

   ```markdown
   | Before | After |
   | :---: | :---: |
   | <img src="https://github.com/user-attachments/assets/…" width="420" alt="Save button reads Submit, in the old grey · AC-3 · abc1234 · crit:9f1c2a0b"> | <img src="https://github.com/user-attachments/assets/…" width="420" alt="Save button reads Save, in accent blue · AC-3 · abc1234 · crit:9f1c2a0b"> |
   ```

5. **Write the alt text to say what the reader should notice**, not what the screenshot is: alt text is the only part that survives when GitHub's image proxy fails to load it, so `"Save button reads Submit, in the old grey"` carries the finding on its own; `"Before screenshot"` carries nothing.
6. Remove the scratch worktree once the capture is uploaded (`git worktree remove ../<repo>-before`); it is not part of the PR's history and nothing in this recipe depends on it surviving the run.

```text
✗ git stash; git checkout main; npm run storybook; <capture "before">; git checkout -; git stash pop
  # the stash and the checkout race any other worktree reading the same clone
✓ git worktree add ../agent-skills-before origin/main; (cd ../agent-skills-before && npm run storybook -- --port 6018); <capture "before" from :6018>; <capture "after" from the PR's own :6017>; git worktree remove ../agent-skills-before
```

### Details

One closed `<details><summary>Details</summary>` holds the rest, each part a `**bold**` lead-in and omitted when it has nothing to say:

| Part | Holds |
| --- | --- |
| **How I tested it** | One paragraph: the environment, how state was set up, and which ways the feature can go right and wrong. Then the PR's impact map, when one exists (§ Impact map) |
| **Tried to break it** · `<n> probes, nothing broke` / `<k> broke` | One line per probe: what I tried → what happened; or `skipped (<reason>)` |
| **Fixed during the run** | One line per pushed fix: short SHA, the finding ID it fixed (`F-n`), what changed for the user |
| **Telemetry** · `<verdict>` | One line per journey, e.g. `Save: POST /api/views 201 → views-service PUT (21 ms) → postgres INSERT (4 ms)`; or `not reviewed (<reason>)` |
| **Notes** | Not-defects, `medium`/`low` and out-of-scope findings (`Outside this PR:`), one line each |
| **Edge cases and probes** | The table `ID \| What I tried \| Result \| Witness` for edge rows and probes, never per AC (text only); the region's status lines (`ui-verify`: its `rules/runner.md` § Step 5a); URL, driver, `recordings: not attached (<reason>)` when the region holds none, and the re-run command |

### Impact map

Reuse the PR's impact map; never draw one per run.
Look for the `<!-- impact-map:v1 -->` region in the PR body, then a comment starting with it.
Found → copy its `<picture>` block and add `[Impact map](<link to the body or comment>)` under it.
None → the line `No impact map on this PR (/impact-map <pr> --body draws one).`

## Media

1. **Collect** up to four recordings (the UI walkthrough first, then custom witness evidence) and 12 screenshots (findings first by severity, then criteria in row order).
   Past the cap, say `+<k> more not attached (cap)`.
2. **Recordings are `.mp4`.** Use the walkthrough from `screencast`.
   Check the walkthrough against its caption and drop any clip that only shows loading, static states, or viewport changes.
3. **Upload.** `verify-comment.mjs` uploads any local path left in the region when it writes, so a report that embeds `shots/a.png` as a markdown image is never posted with a path. Look at every file first (no secrets). To choose captions and get the cap and re-encode handling, upload in one call before writing:

   ```text
   Skill("attach-media", "<pr-url> <path>#A failed save keeps the name <path>#Rename a view --to urls")
   ```

   `attach-media` opens every image before upload and skips one that shows a secret or personal data; it re-encodes a video over 10 MB and skips what still does not fit.
4. **Embed** each returned URL once (§ Media strip); name only the criteria shown in the walkthrough's provenance.
5. A file `attach-media` skipped or could not upload → **Details** says `<screenshot | recording> not attached (<reason>)`, and the terminal lists the file's absolute path; the comment never does.
6. **The tested commit is the PR head, or the report says so.** The `<sub>` line carries the commit you tested. When the head moved during the run, say which commit each result was seen on, and re-run what the newer commits touch.
6a. **A rendering diff always has media or a reason.** When the diff changes a rendering file ([`media-evidence.md`](./media-evidence.md)), the region holds a screenshot or recording, or `results.json` sets `media_not_needed` and the report prints `media: not needed — <reason>` in Details. An upload failure is not a reason: fix it and post again. `--check --media` enforces this.
6b. **A media item may carry `link`**, the live story or route URL; the report makes it the caption's link (`[open live](<link>)` on a recording).
7. **Recordings are never silently missing.** When the region holds no recording, **Details** says why: `recordings: not attached (<reason>)` — `--no-recording`, `no UI criterion`, `screencast not installed`, the runner's `notes` line, or the upload failure.
8. **Prove the media is actually visible, not just present.** A naive "the body contains a `user-attachments` URL" check passes on a screenshot a surrounding `<details>` fold hides from every reviewer (the incident `pr-screenshot` ported this rule from: PR #18687, seven correctly uploaded screenshots, all folded away). After `verify-comment.mjs` writes, run it once more to assert the finished body, not only the region this script wrote:

   ```bash
   node "$VC" --fold-check --pr <pr-url>
   ```

   `FOLD_CHECK: ok …` → done. `FOLD_CHECK: failed — …` (exit 1) → the media strip (§ Media strip) is not where this rule says it must be; fix the region, or say in **Details** that nothing could be shown, and write once more. Never report the run complete on a `failed` fold check.

## Media provenance

A region's metadata line names the commit the *report* was run on; it says nothing about which commit each individual screenshot or recording was *captured* on.
Re-stamping a report onto a new head (a rebase, a fix loop that re-probed only one criterion, a wording-only re-run) does not recapture every image that report still shows — see [`../references/design.md` § Media provenance](../references/design.md#media-provenance) for the incident this closes (dash0hq/dash0#30978, #30955, #30951: a `<sub>` line that advanced to the new head while its screenshots still showed the old UI).

**Every image and recording in an `aggregate` or `ui` region carries its own provenance**, in a screenshot's alt text and at the end of a recording's caption line (inside `<sup>`), no click required:

```text
<what the reader sees> · <AC-n[,AC-n…]> · <sha>[ · crit:<hash8>]
```

| Part | Meaning |
| --- | --- |
| `<AC-n[,AC-n…]>` | The criterion ID(s) this item proves, comma-separated with no space |
| `<sha>` | The commit this item was captured on (the run's own head at capture time, seven or more hex characters) |
| `crit:<hash8>` | Optional: the first 8 hex characters of a SHA-256 of the criterion's exact text at capture time (`critHash()` in `verify-comment.mjs`), so a later reworded criterion is caught even when no file changed |

```markdown
<!-- ✓ -->
| <img src="https://github.com/user-attachments/assets/…" width="420" alt="Save button reads Submit, in the old grey · AC-3 · 9f1c2a0"> | <img src="https://github.com/user-attachments/assets/…" width="420" alt="Save button reads Save, in accent blue · AC-3 · 9f1c2a0"> |

<!-- ✗ no provenance: verify-comment.mjs refuses to splice this region -->
| <img src="https://github.com/user-attachments/assets/…" width="420" alt="Save button reads Submit, in the old grey"> | … |
```

`splice()` (`verify-comment.mjs`) refuses to write any `aggregate` or `ui` region that embeds a screenshot or recording with no ` · AC-n · <sha>` suffix in its own caption or alt text, the same way it refuses a local path or a hidden screenshot: write every item's provenance before the region is spliced, never after.

**The gate.** `verify-comment.mjs --pr <pr-url> --check --media-fresh [--repo-dir <path>] [--surface-json <json>]` (atelier's merge gate runs it as part of the proof half, alongside `--proven` and `--browser`) reads the PR's live head and, for every item whose own `<sha>` is older:

1. A `crit:<hash>` that no longer matches the named criterion's current text → always fails, with no override (rewording a criterion is a decision about the spec, not the diff; only a fresh capture answers it).
2. Otherwise, diffs `<sha>..<head>` and classifies the changed files with `ui-verify`'s `is-ui-diff.mjs` (`--surface-json` forwards a repo's learned UI surface, as the merge gate's `--surface-json`/`.agents/aw/verify/ui/verify.yml` already does):
   - No UI file touched → the old item still proves the criterion; nothing to do.
   - A UI file touched → fails unless the PR body names that exact sha in a justification (below).
3. With no checkout to diff against (`--repo-dir` missing or not a repo), a stale item fails too — "cannot tell" is never proof.

**The justification**, the only recorded way past a UI-touching diff with no fresh capture, mirrors `atelier:no-flag`'s shape: it must name the *exact* sha the stale item carries, never a looser or newer one, so one justification cannot cover every stale item at once.

```text
<!-- media:unchanged-since=9f1c2a0 — only the breadcrumb's copy changed; the layout and spacing did not -->
```

```text
✗ rebase onto main, re-run `aw-verify report`, PR head advances, screenshots stay the ones from three commits ago
✓ node "$VC" --pr <url> --check --media-fresh --repo-dir .   # MEDIA_FRESH: refuse — aggregate: … was captured at `9f1c2a0`, older than the head `3e8b1d2`, and the diff since then touches a UI file — recapture it, or record <!-- media:unchanged-since=9f1c2a0 — <why> -->
```

A repo with no UI (`is-ui-diff.mjs` never matches) never fails this gate: with nothing the classifier calls UI, a stale item's diff is always "no UI file touched," so `--media-fresh` costs nothing there.

## Write the region

Write the region body (no marker) to `<run dir>/comment-<section>.md`, then:

```bash
VC="${CLAUDE_SKILL_DIR}/../aw-verify/scripts/verify-comment.mjs"   # inside aw-verify: ${CLAUDE_SKILL_DIR}/scripts/verify-comment.mjs
node "$VC" --pr <pr-url> --section <aggregate|ui|telemetry> --file <run dir>/comment-<section>.md [--replace-all]
```

| Exit | Meaning | Do |
| --- | --- | --- |
| `0` | Prints the PR URL (report in the description) or the comment URL | Report it |
| `1` | Refused: a local path, a relative image or recording path, an aggregate that is only collapsed blocks, a verify marker, or a screenshot or recording a reviewer must click to see | Replace the path with its uploaded URL or `not attached (<reason>)`; move media under its promise heading, outside any closed block but `+<n> more screenshots` (an impact-map `<picture>` in Details is allowed); then write once more |
| `2` | `gh` failed | `comment: failed (<stderr first line>)`; never retry in a loop |

Pass `--to body` or `--to comment` only when the user asks for that place; the default picks it (§ Where the report lives).

- **`mcp` access path (no `gh`), report in the description:** read the PR with `mcp__github__pull_request_read` (`method: "get"`). Take this path when the PR is your own (its author is `mcp__github__get_me`), or when its body already holds the report on lines of their own and its author is an app or has `author_association` `OWNER`, `MEMBER`, or `COLLABORATOR`: the same choice the `gh` path makes, so a bot run never adds a second report beside one in the description. Run the script with `--dry-run --to body --existing <the PR body> --head <the PR's head SHA>`, plus `--seed <the verify comment's body>` when the body holds no report yet and a verify comment qualifies (below), and write its stdout, the whole new body, with `mcp__github__update_pull_request`. After a successful write, edit that seed comment to `<!-- verify:moved -->` and a one-line link to the description with `mcp__github__update_issue_comment`, and post `notice.md` as below. When the write is refused, take the comment path below.
- **`mcp` access path (no `gh`), any other PR:** read the comments with `mcp__github__issue_read` (`method: "get_comments"`) and take the newest comment starting with the marker whose author is an app, has `author_association` `OWNER`, `MEMBER`, or `COLLABORATOR`, or is `mcp__github__get_me`. Run the script with `--dry-run --existing <its body> --head <the PR's head SHA>` and write its stdout with `mcp__github__update_issue_comment`; when that update is refused as forbidden, post the same stdout with `mcp__github__add_issue_comment`, so the other regions and the history carry over. When no comment qualifies, run `--dry-run --head <sha>` without `--existing` and post it with `mcp__github__add_issue_comment`.
  With `--existing`, also pass `--notice-out <run dir>/notice.md --comment-url <that comment's html_url>`; after a successful update, when `notice.md` exists, post its contents with `mcp__github__add_issue_comment`, because an edit notifies nobody; after a refused update, post no notice, as the script's own fallback does, because the new comment already notifies.
  The `gh` path needs neither flag: the script posts the notice itself.
- **Script not found** (`aw-verify` not installed) → `comment: not posted (aw-verify not installed)`.
- Write after the fix loop pushed, so the region describes the final head SHA.

## Report line

Print one line after the skill's report: `comment: <comment-url> (region <section>)`, `comment: <pr-url> (region <section>, in the PR description)`, or the `not posted (<reason>)` / `failed (<reason>)` line.
