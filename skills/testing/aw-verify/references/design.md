# Why verify is shaped this way

Read on demand.

## One orchestrator, separate witnesses

`aw-verify` decides what to prove and where; `ui-verify` proves it in the browser and `telemetry-verify` proves it in what the services recorded.
Each witness runs alone too, but only `aw-verify` starts environments, fixes code, and writes the combined report, so the logic for "is this feature done" lives in one place.
The telemetry read runs in a sub-agent per window: the query results are large, the read stays independent of whoever wrote the code, and its ingest wait overlaps the next browser run.

## One committed config

A config file and a setup command per tool drift apart and make every new repo a multi-step setup.
`.agents/aw/` holds the config once, per environment, committed: a teammate who clones the repo runs `/aw-verify` with no setup.
It sits under `.agents/` rather than `.claude/` because every agent tool reads it, not only Claude Code.
Personal values (a dataset only you export to, the MCP server key, your policies) stay in `~/.agents/aw/config.yml`, so the committed files never fork per developer.

## One list of criteria

The browser worker reads the sealed `ui` rows themselves: a row already says the route, the target, the outcome, and the base behavior, and the worker explores rather than following fixed steps, so "the route may vary, the outcome may not" needs no spec file.
The criteria, the verdict, and the report share `AC-{n}` IDs, and nothing restates a row.

## No repo presets

A public skill cannot carry one company's component map, ports, login flow, or dataset, and a preset helps only the repo it names.
`setup` detects or asks for every such value once and stores it with the repo; every rule file stays repo-agnostic.

## Real screenshots

`attach-media` uploads to GitHub's attachment store directly, so the comment shows the images the run captured, after checking each for secrets.

## One criteria list, two writers

The builder opens the PR before `aw-verify` can post, so both publish the same criteria: the builder seals and publishes the `intent:v1` region with `intent.mjs`, and `aw-verify` renders it into its report with what it observed (surfaces, Proof, final statuses).
One renderer means the text is byte-identical whoever publishes it, and a status means "as of the last run": a run starts by republishing `⬜` and ends by ticking every row, so a crash never leaves a tick from an older head.
A criterion with no surface of its own (a CLI exit code, an internal rule) is `check`, which production verification reports as not watched instead of inventing a route.

## A ui: criterion needs the browser

A `ui:` criterion promises something the user sees, so a unit or component test is a stand-in for it, not proof; letting such a criterion stay `⏭️` under a `✅` verdict let a run check some criteria in the browser and wave the rest through on tests.
An `api:` or `worker:` criterion has no surface a reviewer would look at, so committed tests remain enough there, listed under **Worth a look in the preview**.

## The verdict leads, the commit closes

A reviewer decides in the first screen whether to keep reading, so the report opens with the verdict and what needs a person; the criteria it was judged against follow, collapsed, and the commit and time come last because they matter only to someone checking freshness.
The script owns that order: regions are rendered verdict first whatever order they were written in, and the aggregate's metadata line is moved to a footer on write and joined back on read, so the freshness gates keep reading one region and a report with the line still inside the aggregate reads the same.
The alternative, teaching every gate to look in a second place, would have left two formats to keep in step.

## Proof is grouped by promise

A flat list of criteria and a separate strip of screenshots made the reader match them by `AC-n`, which nobody does at a glance.
A brief already groups criteria under requirements (`(covers: R-n)`), so the criteria rows, the promise table, and the media headings all use those requirements as their groups: a screenshot sits under the promise it shows, and the heading is the correlation.
Group lines carry no ID, so the row parser, `--marks`, and the merge freeze skip them without knowing they exist.
Each criterion is one collapsed row, not a table row, because a three-column table gave the criterion a thin column beside a long `Checked` command and cut the command off on a phone.
A row reads as one line (mark, ID, short behaviour title) and opens to the criterion and what was checked.
`Checked` starts with `ui:/views`, the gate's grammar, then facts in words for the reviewer; the first token stays machine-read.
Evidence is links only, because a file name in a local scratch directory gives a reviewer nothing to open.

## The gate runs before the PR too

`/aw` runs `aw-verify` with `--no-comment` before the PR exists, and that is where the fix loop decides whether to continue.
A gate that reads only the PR therefore ran after every decision it should have bounded, so `--check --local` applies the same rules to the run directory.
Agents claim completion far more often than they finish, and an instruction does not change that; a deterministic count of criteria with a final mark does ([arXiv 2611.10063](https://arxiv.org/pdf/2611.10063), [MAST, arXiv 2503.13657](https://arxiv.org/pdf/2503.13657v3)).

## Media provenance

A region's `<sub>` line names the commit the *report* ran on, stamped fresh by `verify-comment.mjs` on every write — including a `report` re-render that touches no code, a rebase that re-stamps onto a new head, and a fix loop that re-probed one criterion out of ten.
That single sha therefore proves nothing about any individual screenshot: a reviewer reading `076fafc` at the top of the report has no way to tell whether the image three screens down was captured on that commit or three commits ago.
dash0hq/dash0#30978 (AIG-144) is the case this closes: the UI changed (an inline `#N` link became a PR chip), the acceptance criterion and the report were both re-stamped to say so, and the screenshot still showed the old UI until a human happened to notice.
#30955 and #30951 are the quieter version of the same gap — a rebase re-stamped the proof on the new head with no recapture at all, and nothing caught it, because the freshness check that existed (`provenProblems`) only ever compared the region's own sha against the PR head, which `upsert` keeps in lock-step on every write regardless of what is inside.

The fix ties provenance to the item, not the region: every image and recording carries its own capture sha (and, optionally, a hash of the criterion text it proves) in the same caption or alt text a reviewer already reads, so the proof is visible with no click and parseable by a script with no model in the loop.
`splice()` refuses to write a region with an unproven item, the same way it already refused a local path or a hidden screenshot, so the requirement cannot be skipped by forgetting a step.
The gate (`--media-fresh`) then asks the one question a single-sha check cannot: did the *diff since this item's own capture* touch anything the item would show?
Reusing `ui-verify`'s `is-ui-diff.mjs` for that answer, rather than inventing a second UI-file heuristic, keeps the two gates (which diffs count as flaggable, which stale media counts as suspect) answering the same question the same way, and keeps a non-UI repo's cost at zero: nothing the classifier calls UI means every stale item passes on the first check.
The one way past a real UI-touching diff is a justification naming the *exact* stale sha, mirroring `atelier:no-flag`'s shape deliberately: both are a recorded, reviewable human decision that a mechanical check cannot make for itself, never a blanket opt-out a later diff can silently ride on.

## The agent signs in only where the user said

The fixture login is run by the user or a scheduler by default, because a credential typed by the agent is a credential the agent holds.
`sign_in_host` lets the user lift that for one host and one test user, from the personal config only, so an unattended run on their own machine can refresh an expired session instead of stopping at `blocked (auth: … expired)`.
It is personal, not committed, because a committed key would grant the same sign-in to every agent that clones the repo.
The exact-host match and the never-create-accounts rule keep a redirect or a sign-up page from widening that grant.


## Media evidence

A reviewer approves a visual change by looking at it, and a `[ui:…]` criterion can be proven by a command: intent's method table sends jsdom and Storybook tests to `test`, so `intent --check` counts no runtime criterion and aw-verify runs no browser.
A UI PR then merged with no screenshot, or with `not attached` after an upload failed on an Amp orb.
So the media requirement hangs on the changed files, never on the proof method: a rendering file in the UI surface owes screenshots or one stated reason, and the proof methods stay as cheap as before.
The rule reads paths only because the merge gate sees file lists and no patches, and two gates that disagree refuse a PR the builder's own gate passed.
Capture is cheap and looking is not, so a run captures every planned state (capped at 8) and views one contact sheet.
A story or route link in each caption lets a reviewer open the live state instead of trusting a thumbnail.
