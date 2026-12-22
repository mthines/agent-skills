---
title: Atelier design — why it only sequences, why the gate, why state lives in the PR, and what counts as ground truth
tags: [atelier, design, rationale]
---

# Atelier design

## Contents

- [Sequence, never re-implement](#sequence-never-re-implement)
- [The merge gate](#the-merge-gate)
- [Rollback plans](#rollback-plans)
- [Ready on real CI](#ready-on-real-ci)
- [Review before undraft](#review-before-undraft)
- [Approval is the repo's choice](#approval-is-the-repos-choice)
- [Preflight](#preflight)
- [A skipped companion holds Build](#a-skipped-companion-holds-build)
- [State in the PR](#state-in-the-pr)
- [Typed holds and the go before a merge](#typed-holds-and-the-go-before-a-merge)
- [One config file whose checks and human rules only add](#one-config-file-whose-checks-and-human-rules-only-add)
- [Orb preview](#orb-preview)
- [Ground truth](#ground-truth)
- [Out of scope](#out-of-scope)

## Sequence, never re-implement

`aw` builds and reviews, `prepare` resolves conflicts, CI, and threads and squash-merges, and `deployment-verify` rolls a flag out.
Atelier is the thread between them, so a fix to any stage lands in the skill that owns it and every caller gets it.
A second copy of any of that logic inside atelier would drift from the owner the first time the owner changed.
`aw` runs unchanged under atelier: atelier passes it the request plus a fixed suffix asking for a flag and a contract, and reads its `AW RUN COMPLETE` block and the sealed checks' sentinel.
A Build that ends on `unsatisfiable` checks alone proceeds, because only a human can satisfy them, and they ride to the final `Needs you:` line instead of being lost.

## The merge gate

A merged change that users can see reaches them on the next deploy, and the only cheap undo after that is a flag.
`deployment-verify` already defines the contract that names the flag and the signals that judge it; requiring that contract before the merge means every user-visible change atelier merges can be rolled out and rolled back by `/deployment-verify` without a redeploy.
A change no user can see (docs, internal tooling, tests) has nothing to roll out, so the gate lets it through without a contract.
The gate reuses `ui-verify`'s `is-ui-diff.mjs` and `deployment-verify`'s `parseContract()` by path instead of copying them: the classifier and the contract parser each have one owner, and the gate agrees with them by construction.
It is a script with a self-test because a merge is the one step atelier cannot take back.

The gate's question is "does a user-visible change ship behind a flag a human can turn off", not "can `/deployment-verify` step this flag".
A repo can declare `flags.providers: []` on purpose, when its flag evaluations are logs rather than span attributes and no cohort exists to compare.
Refusing there would block every user-visible change in that repo and send the author after a provider that does not exist, so a contract with `flag.key` and no matching provider passes with a warning, and the warning travels into the reason and the human's next step.
Every other contract defect `validateContract()` finds still refuses, and `cohort` is waived only there, because only a provider splits traffic on it.

A flag is a rollout tool, and requiring one for every user-visible diff filled the registry with flags for copy fixes and one-line bug fixes that nobody would ever step.
So a diff with no flag contract gets two checks, split by who can be trusted with which.
The gate checks route, policy, and one-way-door paths. Build and Intake assess rollout scope and declare effects that paths alone cannot identify.
The author gives the **class** (`bugfix`, `copy`, `style`, `a11y`, `refactor`, `internal`, `already-flagged`, or any other word) because only the author knows whether behaviour changed, and the reason that goes with it is a sentence to disagree with; the class itself is no longer a closed list a reviewer checks the author against, because the thing that actually needs checking is never the vocabulary.

Reversibility is one part of the rollout decision. A change to a critical workflow can also warrant staged exposure even if a revert fully restores the previous behavior.
That question is older than the flag mechanism — a flag exists only because *some* changes cannot be undone that cheaply — so naming it directly, rather than through a stand-in like "is this UI" or "is the class on the list", fixed two things the UI-scoped, closed-enum version got wrong at once.
First, [dash0hq/dash0#31239](https://github.com/dash0hq/dash0/pull/31239) reordered and reworded a dropdown menu: a textbook two-way door, undone completely by a revert, but refused because none of the six class names was "reorder" — the enum was standing in for "is this safe", and a safe change that used a word the enum's authors had not anticipated paid for the gap.
The class is now illustrative, not exhaustive: the mechanical triggers are the real backstop against a mislabeled change, so an honest word plus an honest reason is enough, and a repo that still wants the old closed-list discipline gets it back with `flag_policy.classes`.
Second, the hard triggers used to run only on a diff `is-ui-diff.mjs` called user-visible, because the flag/no-flag machinery was built UI-first — but a database migration, a schema or API-contract file, or an always-flag backend path is a one-way door whether or not it also happens to touch a pixel, and the old rule let any of them through for free the moment they landed in a file with no `.tsx` in its name.
The triggers (and the human-verified signal that can clear them) now run on every diff; a UI-only diff with no trigger is exactly as free as it always was, but a migration no longer passes just because nobody wrote a component for it.
A rollout trigger takes precedence over a no-flag marker. Missing file change types prevent the gate from checking route additions and removals.
Not every one-way door leaves a file-pattern footprint: a job that writes to an external billing provider, a backfill, a third-party API call with side effects, change nothing a glob can match. The author declares these directly with `<!-- atelier:one-way[:tier] — <why> -->`, which the gate folds into the same hard-trigger list a migration file produces — it can only add caution, so a `<!-- atelier:no-flag -->` marker on the same PR is never even reached, the way any other trigger already works.

The gate makes separate decisions about merge and activation. A successful flag-off check supports an autonomous merge. Outward activation requires a human, and an uncontained outward effect or an irreversible change requires explicit approval of the reviewed commit. The [flag policy](../rules/flag-policy.md#containment-and-approval) describes both evidence paths.

This also closes a gap the flat model could not express: a flag contract whose `reversibility` field already says `redeploy` or `irreversible` — the author's own word that flipping the flag does not actually revert the behavior — must still win over a door tier the gate calls "flag-contained" from the files alone, because the gate never saw the contract's content when it picked the tier. `planVerify()` reads both and refuses to auto-step unless they agree.

Auth, billing, and permissions paths started as always `one-way-irreversible`, for the same literal reason as a destructive migration: an auth check that already ran, a charge that already went through, or a permission already granted is not undone by flipping a flag back off. That reasoning is airtight for *data* — a row written, a config deployed, a grant applied — but overreaches for a *code path*: new auth/billing logic that sits entirely behind a default-off flag does not run at all until a human flips it, the same "nothing to undo until it's on" argument that already makes an additive migration flag-contained. So the gate now splits the same glob match in two: a file under one of the billing/auth globs that also matches `migrationGlobs`, or whose extension is not an ordinary source-code one, is read as data (permission grants, role/entitlement tables, pricing or billing config) and stays `one-way-irreversible` whatever the contract says; an ordinary source file under the same globs reads as a code path, and is `one-way-flag-contained` only when the diff carries a declared, valid flag (`contract.has`) — with no contract, it is exactly as irreversible as before. The data/code split is deliberately conservative: an extension the gate does not recognize as code reads as data, never the other way, because guessing a file safe to contain is the one mistake this gate is built never to make (`classifyMigration`'s own "unknown" case makes the identical choice for a migration it cannot read). Motivating case: a permission-grant endpoint guarded end-to-end by a single flag check should ship the same way a new, flag-gated UI panel does — merged flag-off, verified, flipped, and auto-rolled-back on a failed verify — while the entitlements table a backfill script writes to, or a pricing YAML a deploy applies unconditionally, still waits for a human's recorded word.

A migration's own content decides which of the two stricter tiers it is, because "migration" alone conflates `ADD COLUMN` with `DROP COLUMN`: an additive statement is flag-contained (the concession the user asked for explicitly — a new nullable column or table genuinely has nothing to revert once the flag that reads it is off), a destructive one is irreversible, and — the conservative half — content the gate cannot read or cannot classify is also irreversible, never guessed safe just because the pattern did not match.
A removed route also needed a mechanical definition past "the file is gone": a rename with no redirect is exactly as broken for an old link as a delete, and a route whose dynamic segment changes name (`[id]` → `[slug]`) breaks every link built from the old name even when a redirect exists for the path itself — a redirect from `/checks/:id` to `/checks/:id` says nothing about `?id=` moving to `?slug=`. An API route's removal gets its own trigger rather than folding into "removed route", because its callers are programs that get no 404 page to read, and a removed query parameter is a case the gate names but cannot detect mechanically — nothing in a file list shows a parameter disappearing from a handler, so it is read against a repo's own declared `public_url_params` list instead of guessed.
Deployment-health verification is a separate opt-in: a hosted repo that sets `stages.deliver.verify: true` requires the before/after contract on no-flag changes and delegates its deploy watch to Deliver.
Without that setting, premerge checks still apply and deployed health is reported unchecked.
The limits are defaults a repo overrides under `stages.merge.flag_policy` in `.agents/aw/atelier.yml`, because only the repo knows which directories are routes and which are navigation, and which paths are its own migrations or contracts; `require_flag: always` restores the old rule for a repo that wants it.
Every decision now carries its own explanation: the gate's `door` field names the tier and quotes the exact reason that decided it, so a PR description or state comment can say why a change shipped the way it did without an agent re-deriving the rule from scratch — and a reader checking the gate's reasoning later reads the same sentence the gate used, not a paraphrase that can drift from it.

A trigger, and `require_flag: always` with it, exist to catch one thing: a change nobody looked at before it shipped.
Once a person explicitly has, by testing it themselves on a preview or local stack, that reason is gone, and the gate stops asking for a flag whatever the diff's size, naming it `human-verified` rather than treating the signal as another no-flag class — it is not the author's estimate of "small", it is a different kind of evidence the author's estimate never carries.
It must be recorded, not inferred: `state.mjs --human-verified` is the only writer, on the PR's own atelier comment, so a bot's approval or a reviewer's `LGTM` never counts, and the gate keeps judging every PR it cannot see that comment on exactly as it always did.
A hosted repo that opted in still gets its before/after contract on a no-flag change the signal let through: a human's review of the diff is not Deliver's watch over the live deploy, and the two stay separate checks for separate failures.
The signal names the commit it was taken at, so a later push that touches a UI file makes it stale, read by `is-ui-diff.mjs` the same way a stale screenshot in the verify report is: the gate never trusts a verdict about pixels nobody has seen.
Offering to remove a flag the signal makes unnecessary, rather than refusing to let one stand, keeps the call a human's: atelier never deletes a rollout control itself.

The gate runs right after Build as well as before the merge.
A contract is the author's, so the cheapest place to fix a missing one is while `aw` still holds the branch; one fix round bounds the cost, and a second refusal is a human's call.
The early gate also asks for the verify report, because a report that was never written is otherwise found only at Ready, after the CI wait and `prepare`, and a run can spend hours reaching that refusal.
It asks for the report's shape, not `--proven`: the verdict belongs to the head Ready ends on, and `prepare` may still push to it.
The fix is one `aw-verify` run rather than a second `aw` round, since `aw-verify` is the only writer of the report.

## Rollback plans

A destructive migration applies when the merge deploys, so a plain revert cannot undo it: `git revert` deletes the file and leaves the changed schema, and `prove --revert` still reports an exact revert.
The gate therefore asks for an undo before it asks anyone to accept the risk, and the undo has to be tested, because an untried rollback is the one most likely to fail during an incident.
The first case was a primary key swap (lorekit #792, migration 00133), where the plan ended up in `supabase/rollbacks/`, the PR description, and the docs, because Atelier had no record for it.

The plan lives in a `rollback:v1` region of the PR body.
It is needed only when something goes wrong, so it stays out of the git tree; the PR body is the one place already reachable from the merge commit that reviewers read with the diff.
The existing records each fit something else.
The sticky state comment holds what Atelier itself decided, `state.mjs` is its only writer, and a reader treats it as data anyone can edit, so a builder's authored plan does not belong in it.
The sealed `intent:v1` region holds the requirement, a criterion from the `migration` profile that Build cannot drop; the plan itself changes during review, and a reseal for each edit would need a person each time.
`release.yml` `rollback:` says how to undo a deploy for the whole repo, and `deployment-verify` owns its schema.
The verify report holds verdicts, and the test result is a row and a `Tested:` line, not a verdict.
The deployment contract is the precedent for the shape: a fenced JSON block between markers, written before the merge, copied into the revert PR, and read by marker after it.

`Plan:` and `Tested:` are written only by `rollback.mjs`, as `Sealed:` and `Bound:` are by `intent.mjs`.
`Plan:` is the hash of the plan, so a hand edit after publishing is visible; `Tested:` names the head and the plan hash it ran against, so a push or a changed plan makes the test stale.
Like the intent report, this is tamper-evident, not authenticated: anyone who can edit the PR body can forge both lines.

The test command belongs to the repo (`stages.merge.rollback.test`), because only the repo knows how to start its database; Atelier hands it the plan as a file and reads the exit code, as `prove --run` does for the `command:` verifier.
Atelier never applies the plan after the merge.
A rollback writes to a production database, which Deliver treats as never automatic, so the plan goes under `Needs you:` with the apply command; `apply: forward-migration` lets the plan enter git as a new migration on the revert branch, where it passes the same gates as any one-way PR.

A tested rollback does not lower the Door tier.
A flag-contained migration is safe because nothing reads it until the flag flips; a rolled-back migration is safe only after someone notices, and the pipeline has already applied it.
The test runs on fixture data, so it cannot show that rows written between the merge and the rollback survive.
Signals only raise a tier, and the gate never guesses a change safe.
What the plan changes is the approval: the question quotes whether the rollback is lossless, how long it stays valid, and what the test showed, or says there is none.

## Ready on real CI

Atelier exists to merge, so Ready marks a draft ready for review before `prepare`: many repos skip most CI jobs on drafts, and a draft whose checks were skipped reads as green while proving nothing.
`--keep-draft` is for a caller that must not undraft; it trades the merge for a `hold` that says why.
"CI ran" is one rule in one script, `prepare`'s `ci-ran.mjs`, so `prepare` and atelier cannot disagree about it: a required check, or with none required a GitHub Actions check run, completed without being skipped.
An external status counts only when the repo marks it required, because preview deployers such as Vercel report success on drafts whose real CI was skipped, so "any check passed" certifies nothing.
The helper lives with `prepare` because `prepare` must stand alone; atelier calls it by path.
A repo may scope an external check to the paths it builds (`stages.ready.ci.scoped_checks`), because a preview deployer that cannot authorize a server-only PR says nothing about that PR.
The scope lives in `ci-ran.mjs` for the same reason the rule does: Ready, `prepare`, the gate, and `review-loop` read one verdict.
It fails closed: it never touches a required check or an Actions run, it needs the complete changed-file list read at the head the CI was read at, and when the list is unknown or `.agents/aw/` changes the scoped check must have passed.
A Ready `proceed` stores the verdict it was based on, and the merge gate reads CI again at the head right before the merge, because a state comment is data anyone can edit and a comment written before the evidence existed must not be trusted on resume.

## Review before undraft

Build pushes a draft PR, so CI starts there wherever the repo runs it on drafts, and Ready reviews the draft while it runs instead of after: a review that fits inside the CI wait costs nothing, and a CI failure unrelated to the code shows up before anyone waits on it.
Ready marks the PR ready for review only once that review's fixes are pushed, because a reviewer that skips drafts and runs once per PR, such as Darkplane in `dash0hq/dash0`, starts at the undraft and would otherwise spend its one review on unreviewed code.
The draft review is the ordinary `review-loop` with `--no-ci`; external `review_sources` still wait for the undraft, so they review the code the draft review already cleaned.
Where the repo skips CI on drafts, which `dash0hq/dash0`'s `pr-ci` and `e2e-for-pr` workflows do, nothing overlaps: the review still goes first and CI starts at the undraft, as the paragraph above requires.
Ready never posts `/review` or any other request to an external reviewer; a repo whose reviewer needs one asks for it through its own configuration.

## Approval is the repo's choice

A passing merge gate is not a review.
Some repos block the merge on a required review that an automatic check gives, such as an auto-approval app or a policy check; that check is usually not a required status, so CI never waits for it, and a merge attempted right after the gate meets `REVIEW_REQUIRED`.
Atelier waits for it before merging and holds for a person when it does not approve, because the alternative is a bypass (`--admin`) or a run that ends at a hold the user must resume for a verdict that arrives in minutes.
Which check approves is the repo's fact, so it lives in `.agents/aw/atelier.yml` (`stages.merge.approval.wait_for`, regexes on check names), with `--check` as a one-run override; atelier names no vendor, and a required review with nothing configured is a person's job at once, with no wait.
A check that passes is not the review: a bot can finish its check before its review lands, and the merge is refused until the review decision is `APPROVED`, so the wait ends only on that decision.
A named check that finished without approving (neutral, skipped, failed) ends the wait immediately: its verdict will not change, so waiting out `--max-wait` would only delay the hold.
An approval of an older head proves nothing about the one being merged, so the wait takes `--head` and ends as `moved` when the PR's head differs.
The wait lives in its own script, `approval-wait.mjs`, because its states (approved, manual, pending) differ from CI's (green, red, not-run); it shares the loop's shape with `ci-wait.mjs`, not its code.

## Preflight

A run that cannot prove a criterion should say so before it spends hours building, not in the last line after the merge.
The common gaps are a repo with no flag provider, so the rollout is a human flip; no telemetry config, so a `telemetry:` criterion cannot be graded; and workflows that skip drafts, so Ready must undraft and notify reviewers.
`preflight.mjs` reads only committed config, so its answer is reproducible and needs no network; whether an MCP tool answers depends on the session, so the agent checks that one call itself, every run — a script's `ok` row says a backend is *named*, not that it *answered*, and no earlier tool call in the session substitutes, because none of them proves this repo's own spans specifically.
That call must find the repo's own spans, not just answer: a session started outside the target repo can hold a server with the same name that reaches another organization, where the same dataset name (`default`) answers with someone else's data.
It reuses `deployment-verify`'s `loadConfig()` and YAML reader instead of parsing `release.yml` a second time, so a config the preflight calls healthy is one `/deployment-verify` loads.
A gap blocks only when a stated criterion depends on it, because most runs need only part of the suite, and a preflight that stopped on every missing file would teach users to pass `--accept-gaps` by reflex.
Its line rides in the state comment so a reviewer reading the PR sees what the run could not prove.

A gap a repo will always have (no flag system, no browser sign-in) is an answer, not missing setup, and repeating it on every run trains readers to skip the line.
The same holds for merge protection: whether a repo can have a merge queue or required checks depends on facts preflight cannot read offline (the owner type, the ruleset, whether the release job pushes to the default branch with a token a ruleset cannot exempt).
So a repo that learned its answer writes it once as `protection:` in `.agents/aw/merge.yml`, and preflight shows it on every run and prints it as `DECIDED` in setup, instead of reading GitHub.
`.agents/aw/preflight.yml` records that answer once, with a reason, in a committed file a reviewer can read; the line then names only new gaps, and an accepted one stays visible after them.
Accepting a gap never makes a criterion provable, so a stated criterion that needs it still blocks.

A repo with no workflow that runs on a PR reports no checks on any PR, so Ready's "CI ran green" can never hold and every run ends at a hold no one can clear.
`no checks reported` there is the truth about the repo, not a failure, so Ready and the merge gate accept it, and each checks the repo's workflows itself instead of trusting the agent's flag.
A repo that has CI and reports nothing is refused as before: a path filter or a broken trigger is exactly the case the CI half exists to catch.

## A skipped companion holds Build

Two skips no longer hold: a skipped `review-loop`, because Ready runs it on every PR before the merge gate, and a skipped `create-pr` on an open PR, which Build repairs with `create-pr --existing`.
The rest of this section is why a skipped proof still holds.

`aw` names every companion it did not run in its `Degraded:` line, but a line in a long terminal block is easy to miss, and a nested sub-agent that runs short skips the review, `create-pr`, and the quality pass to save context.
Atelier merges, so a review that did not happen must stop the run where a human sees it: a Build `hold` with `skipped: <names>` shows on the state comment's status card and its `Needs you:` line.
The waiver is the user's alone (`--accept-skip`), recorded in the PR's state comment, because an agent that could waive its own skipped review would learn to.
Running `/atelier` at the top level prevents most skips: the nested context is what runs short.

## State in the PR

The PR outlives the session, the worktree, and the machine that started the run.
A sticky comment marked `<!-- atelier:v1 -->` lets any later `/atelier <pr>` resume where the last one stopped, and shows a reviewer the same table the machine reads.
The comment leads with a pre-rendered status card because GitHub cannot draw an image per comment, and a fixed set of 37 states × 2 themes keeps every run's comment identical in shape; the table stays, collapsed, for the details.
The card follows the last recorded stage, not the furthest, because a re-run (Ready after a refused merge) leaves later entries behind; `record()` refuses a stage and decision pair with no card, and a Deliver before a merge.
Ready is re-run when the head moved because a pushed fix can turn CI red or open a thread; a green result on an older head says nothing about the new one.

The after-Build checklist runs before Build is recorded, so it cannot live in the comment: the card set has no state for "PR open, nothing recorded".
Its checkpoints go beside the telemetry ledger, keyed by the PR URL, so a resume on the same clone starts at the step that did not finish, and a run resumed with the PR URL no longer records Build `skipped` over a checklist that never ran.
The companions check stores aw's hand-back because the session that held it is gone; the sentinel and the early gate hold only for their head, because a push after them can break either.

### Existing PRs

A Build `skipped — existing PR` bypasses aw's hand-back, the sentinel, and the early gate, so `record()` checks the PR's provenance against the run journal (`journal.mjs`).
The two signals carry different weight, so they get different answers.
`BUILT_BY_THIS_RUN` is direct evidence: the journal names this exact PR as one this run recorded Build `proceed` for, so calling it "existing" can only be the agent skipping its own checklist, and the record is refused.
`CREATED_DURING_RUN` is the PR's `createdAt` later than the journal's `startedAt`, on a PR this invocation was not handed.
It is the only signal for the real shortcut: `aw` opened the PR and the agent recorded `skipped — existing PR` instead of `proceed`, so `markBuilt` never ran and the journal names no PR; the record is refused.
`HANDED_IN_AFTER_START` is the same timestamp on the PR this invocation was handed: `/atelier <pr-url>` runs preflight with `--pr`, which keeps the journal it finds (`ensureJournal`) and records the PR as `handedIn` (`markHandedIn`).
`startedAt` can then be the last fresh `/atelier "<request>"` run in that run dir, so a PR the user opened by hand afterwards reads as created after the start.
Refusing it would block the honest case of a user bringing their own code to atelier, so the skip records, with the reason suffixed `(created after run start — user-supplied)`, `flag: "user-supplied"` on the entry, and a `**Flag:**` line on the sticky comment.
A fresh request resets the journal (`resetJournal`), which clears `handedIn`.
A session that died after `aw` opened the PR is indistinguishable from a hand-built PR by journal and timestamp alone, so `state.mjs` also looks for `aw`'s sealed criteria, `.agent/<branch>/intent.md`, in every worktree and refuses the skip when it finds one, sending the run back to `Skill("aw", "continue")`.
aw keeps `intent.md` after it finishes, so a PR built with `/aw` and handed in trips the same refusal; that is intended, because `continue` on a branch with an open PR resumes at the first unfinished step (none, when aw finished) and always prints the `AW RUN COMPLETE` block, so the PR reaches atelier as a real Build `proceed`, not a flagged skip.
With no brief left on disk the flag is the accepted residual.
The skip stays visible rather than silent, and Ready's review, CI, and proof gates still run on the PR before the merge gate passes it.

## Typed holds and the go before a merge

A hold stands for three different situations: a machine that is still working, a person who has to act, and a user who asked for the stop.
Free text cannot keep them apart: the reader sees one amber box for all three, telemetry sorts most reasons into `other`, and nothing stops a run from being started again on a hold that cannot end differently.
A closed list of kinds separates them at the record, the one place every hold passes through, so the comment, the trace, and `--next` read the same word.
The kind is inferred from a script's own line where one exists, because a model that has to choose a label for a line the script already printed will sometimes choose wrongly; `--kind` is asked for only where no script decided.

Escalation is bound to the head because a new commit is the one event that can change the result of a hold a person has to end.
Waiting kinds never escalate: repeating them is how a wait works.
The count compares the kind and the head, never the reason's text: a free-text reason is worded differently on every run, so comparing it would let the same hold pass as a new one.
`escalated` is a word of its own, not `stop`, because `stop` means merged and sends a resumed run to Deliver.

The comment names what already passed because a stop reads as "this PR is broken" unless it says otherwise, and a reader who believes that merges around the gate.

"Wait for my go" is not a hold either: nothing is wrong and nothing is waited out.
It has its own decision (`ask`), card, and run outcome (`awaiting_go`), so a repo that asks before every merge does not look like a repo whose runs keep failing.
`approval-wait.mjs` decides it because it already reads `merge.yml` and its exit code already decides whether the merge starts; the default is `auto`, so a repo that sets nothing merges without asking.

The gate reports production UI and Storybook counts separately as context for reviewers.

## One config file whose checks and human rules only add

Atelier is a dark factory: the stages, the merge gate and the built-in human rules are what let a change ship with nobody reading the diff.
A repo still knows things atelier cannot: that its infrastructure changes need a person, or that a profile of production shows code no test reached.
`.agents/aw/atelier.yml` is where it says so, with a JSON Schema so an agent or an editor writes it without reading the scripts, and shipped defaults so every key is optional.

Checks and human rules only add.
`checks:` and `human:` are appended to the defaults, never replaced, and the built-in human rules (irreversible doors, required reviews, requested changes, outward flips, release operations) live in the scripts, out of the config's reach.
A config that could switch a built-in off would turn one line of YAML into a bypass of the gate that makes unattended merges safe.
The settings moved over from `merge.yml` and `preflight.yml` (`proof`, `flag_policy`, `approval`, `autonomy`, `preflight.accept`) behave as they did there: `proof: never` skips the proof, and a `flag_policy` glob list replaces the defaults.
`stages.deliver.verify` enables deployment-health verification explicitly; its default is `false`, and `release.yml` only describes capability.

Conditions and check results are decided by `config.mjs`, never by the agent: a condition reads facts from the PR and the merge gate's JSON, and a check speaks a one-line `CHECK:` contract with matching exit codes.
An agent asked "does this PR touch infrastructure?" sometimes says no; a glob does not.
A gate fact that was not read is an error, not `false`, so a rule never passes because a fact was missing.

Seven hook points sit where a stage already has a decision to make, so a check's result maps onto a decision that exists: a stop before Build at `build.before`, Build or Ready `failed`, Merge `refuse`, the revert lane after the merge.
New checks start on `report`, which only shows the result, until the team trusts the signal; profile-verify is the example, an advisory `deliver.after-verify` check that names production code paths no test exercised:

```yaml
checks:
  - name: profile-verify
    at: deliver.after-verify
    when: { paths: ["components/great-lakes/**"] }
    run: "node .agents/aw/checks/profile-verify.mjs --pr {pr} --sha {merge_sha} --window 30d"
    on_fail: report
```

A check that waits on something (samples, a slow external job) prints `CHECK: hold`; the hold kind `waiting-check` never escalates, because repeating is how a wait works.
`merge.yml` and `preflight.yml` stay readable as a fallback when `atelier.yml` is absent, so a repo is never broken by an upgrade; once `atelier.yml` exists it alone is read, because two files deciding one setting is how a run ends up gated by the one nobody looked at.

## Orb preview

[dash0hq/dash0#31335](https://github.com/dash0hq/dash0/pull/31335) showed a gap no existing config fills: a backend-only PR's Vercel preview needed a Dash0 SSO session `aw-verify`'s login hook had no way to establish, so Proof could not run a browser check at all.
A session already running in an Amp orb can start the PR's own backend right there and serve it at a portal URL that needs no login, because nothing guards it but the orb's own session — that is a different kind of preview from a deployed one, not a replacement for it, and it only helps a backend-shaped criterion, never a UI one that needs the real deployed frontend.
So the feature is narrow on purpose: it runs only when a repo opts in (`.agents/aw/orb-preview.yml`), only when the diff the repo's own config calls "backend" actually changed, and only inside an Amp orb; everywhere else it is silent, because a repo with no hosted service to preview, or a run on a runner or a local machine, has nothing this feature can do for it and no reason to be told so.
It writes its own PR region (`atelier:orb-preview`) rather than a section of `aw-verify`'s verify report, because the link is not proof of anything the PR claims — it is a convenience for whoever is reading the PR, and a broken start is `Degraded:`, never a blocked stage: a preview nobody asked `aw-verify` to use yet must never be the reason Ready holds.
Wiring the preview into `aw-verify`'s own `environments.yml` so [Proof](../rules/ready.md#proof) can use it for a backend criterion is left to that skill ([`rules/orb-preview.md`](../rules/orb-preview.md)): the URL it resolves today (`pr-deployment`) is that skill's own contract, and a second producer of it belongs there, not duplicated here.

## Ground truth

Any later step that decides how much autonomy atelier earns may count only outcomes no agent can talk itself into:

1. A human decision: a merge, a revert, a flag flip, or a refusal overridden by editing the PR.
2. A `deployment-verify` verdict from `decide.mjs` (`PASS`, `HOLD`, `ROLLBACK`).
3. A revert or hotfix of the merged change on the base branch.

The agent's own confidence, its review verdicts, and its `proceed` decisions are never outcomes; they are the claims the outcomes grade.
A model that scored its own work would learn to score high, not to ship safely.
A `fix` commit on the same files within the window is a weak signal (it may fix a neighbour), so a reader weighs it with its evidence commits, and atelier itself acts on none of them.

## Delivery

A merge is not the end of the change: the default-branch pipeline versions, builds, and releases it, and it can fail where PR CI passed (a release job that runs only on `main`; a missing tag on a version step).
Deliver reads that run with a script (`pipeline.mjs`), treats a skipped required job as red, and starts one fix PR when the merged change caused the failure; when the fix is red too, it reverts through a PR, as `policies.rollback` allows (`pipeline.on_red: revert-first` swaps the order).
Tags, force pushes, and release re-runs stay with the user, because they change shared release state and a wrong one is hard to undo.
Once the pipeline is green, an opted-in repo verifies deployed health (`verify-deploy.mjs` → `deployment-verify`'s `tick.mjs`): a green build says the release shipped, not that the service still works.
Only an opted-in hosted repo needs a contract (or an explicit opt-out) on every PR before the merge; disabled verification returns `skipped` without running the controller and never implies healthy deployment.
Deliver runs the opted-in controller in the background or as one scheduled tick, never as a foreground loop; only eligible flag-contained contracts permit automatic activation, while other flag rollouts stay with a person.
An ESCALATE that asks a human to roll back goes to the same revert lane as a red pipeline.
`PIPELINE: cancelled` and `none` describe the merge commit's own CI run, not whether the change shipped: a later push's run usually releases both commits, so a repo whose deploy posts a release-status comment declares it as `deploy_status`, read only on those two states.
It is a step, not a stage the machine resumes: its result is recorded on the PR state comment for display (`--stage deliver`), while `--next` and the run trace keep their three-stage shape.

## Out of scope

This skeleton records evidence and stops after the merge, its pipeline, and any opted-in deployment verification.
These later steps are not built here:

- Earned autonomy beyond eligible flag-contained rollouts, based on a repo's record of clean outcomes.
- The policy for that, in a `promotion:` block of `.agents/aw/release.yml`.
- The decision, in a pure `promote.mjs` that takes the events and the policy and returns whether to flip.
