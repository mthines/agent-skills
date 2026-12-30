# `/atelier` — from one sentence to a merged, delivered PR

<img src="./assets/mascot/shipped.png" width="96" align="right" alt="atelier's mascot, a painter in a beret, holding a green-tipped brush">

> Describe the change once.
> Atelier builds the PR, gets it green, merges it behind the gates you would check by hand, and watches `main` until the change is delivered.

> [!WARNING]
> **Experimental.**
> The stages, the PR comment, and the merge gate may still change between versions.

![atelier: merges when it can prove it, hands off when it can't. Build & review (aw, review-loop, branch-reviewer, interview, create-pr, ticket: agentic review), Verify (aw-verify, prepare, ci-auto-fix, resolve-conflicts, implement-suggestion: agentic verification), Merge (merge-gate, flag contract, approval wait, prepare --merge), Deliver (main's pipeline, one fix, revert PR), then Roll out with deployment-verify (flag 1 to 100%, auto-rollback). Any stage can stop with one box on the PR, and /atelier <pr> resumes there.](./assets/atelier-flow.png)

**It owns no build, review, or deploy logic of its own.**
Each stage hands the work to a skill that already does it well, and every decision between stages is made by a script, not by the model.

---

## Try it in 30 seconds

```text
/atelier Add a CSV export to the reports page
```

Already have a PR?
Point atelier at it, and it picks up from where the PR is:

```text
/atelier https://github.com/owner/repo/pull/123
```

Already built the change in this conversation?
Invoke Atelier without a flag: it identifies the completed session change, captures its intent, and creates or reuses the PR without rebuilding:

```text
/atelier
/atelier --stop-before merge   # review the result before authorizing the merge
/atelier --from-session        # explicit override
```

New or unfinished implementation still starts Build; unrelated dirty files never count as completed session work.
This route preserves existing sealed criteria or captures requirements from your conversation, including your later corrections, and seals new criteria with `--after-build`.
If the goal is missing or unresolved, it asks instead of defining success from the finished diff.
The PR records that Build was adopted from the session; review, CI, configured verification, and the merge gate still run.

The first interactive Atelier invocation checks your companion skills, GitHub access, optional memory connection, and personal run telemetry, then continues your request.
Recheck personal setup explicitly with:

```text
/atelier init
```

Init reuses working telemetry credentials and respects an explicit opt-out.
It asks before enabling telemetry or sending a synthetic test, then reports what works and what still needs you.
In Amp, it uses the Dash0 plugin's personal configuration on your machine, or managed personal settings in an orb.
Claude remembers onboarding in `~/.config/atelier/init-state`; Amp remembers it in personal settings shared with fresh orbs.
Declined and deferred telemetry choices are remembered too, so a new checkout does not ask again.
Automatic initialization sends no smoke test, and unattended runs defer unanswered setup instead of asking.
The saved record never replaces live access checks or proves export succeeded.
Explicit init creates no PR and changes no repository setup.

First time in a repo after personal initialization?
Let atelier check what it can prove there, and fix the gaps with you:

```text
/atelier setup
```

---

## The four stages

| Stage | What runs | It moves on when |
| --- | --- | --- |
| 🖌️ **Build & review** | [`aw`](https://github.com/mthines/agent-skills/blob/main/skills/workflow/aw/SKILL.md) builds a draft PR against sealed acceptance criteria, with its review and proof | the PR exists, every required companion ran, and the early merge gate passes |
| 👁️ **Verify** | Reviews the draft while its CI runs, undrafts it once the review's fixes are pushed, waits for real CI on the latest head, then [`prepare`](https://github.com/mthines/agent-skills/blob/main/skills/delivery/prepare/SKILL.md) fixes conflicts, CI, and review threads, and [`review-loop`](https://github.com/mthines/agent-skills/blob/main/skills/quality/review-loop/SKILL.md) reviews the commits pushed since Build | CI really ran and is green, and the verify report proves every acceptance criterion |
| 🔀 **Merge** | A script gate, then a squash-merge | the gate passes on the live head, and any approval the repo requires has landed |
| 🚀 **Deliver** | Reads `main`'s pipeline for the merge commit | that pipeline is green; a red one gets one fix, then a revert |

A stage that cannot pass stops the run and says why.
Nothing is ever skipped silently.

---

## What you'll see on the PR

Atelier keeps **one sticky comment** on the PR and rewrites it after every stage.

<picture><source media="(prefers-color-scheme: dark)" srcset="./assets/cards/done-hold-pending-pending-dark.png"><img src="./assets/cards/done-hold-pending-pending-light.png" width="700" alt="Atelier pipeline: Build & review done, Verify held, Merge and Deliver pending."></picture>

A one-line title names the state ("Verified, merge next", "Held at Verify"), and the card shows the four stages.
While atelier is moving on, or once it is done, that is all you see.
When it needs you, a box appears under the card:

| Box | Means | You do |
| --- | --- | --- |
| 🔵 **Note** | Ready to merge, waiting for your go: the gate passed, and the repo (`autonomy: ask`) or the run (`--stop-before merge`) asked to stop before the merge | paste the `--merge` command |
| 🟡 **Warning** | Held: the box names what it waits on (CI, an approval, a review, a decision, a policy, the environment) and which checks already passed | the listed thing, then paste the command |
| 🔴 **Caution** | Failed or refused: something must change | fix each numbered item, then paste the command |

Every box ends with the exact command to resume, so you never have to work out where the run stopped:

```text
/atelier https://github.com/owner/repo/pull/123
```

See every state in the [comment gallery](./scripts/fixtures/comments/README.md).

---

## The gates it never skips

- **A user-visible change that needs a rollout ships behind a feature flag.**
  For autonomous flagged merges the full gate checks default-off containment at the PR head. Outward activation stays with a person. An uncontained external effect or irreversible change requires explicit approval of the revision.
  The merge gate refuses a UI diff whose PR body has no `deployment-verify:v1` flag contract when it adds a route, touches an always-flag path, or declares behavior that needs staged exposure.
  A reversible change with limited rollout risk (a bugfix, copy, style, a11y, refactor, or internal change) may skip the flag with a `<!-- atelier:no-flag — <class>: <why> -->` marker; the gate counts the triggers itself.
  A repo sets its own limits and paths under `stages.merge.flag_policy` in `.agents/aw/atelier.yml` ([`rules/flag-policy.md`](./rules/flag-policy.md)).
  When a person explicitly records that they tested the change themselves (`state.mjs --human-verified`), the flag is not required either, whatever the trigger: it is never inferred from an approval, a quiet thread, or silence, and it goes stale the moment a later push touches a UI file.
- **A destructive migration needs a tested rollback plan.**
  The plan lives in a `rollback:v1` region of the PR body, never in the repo; the gate refuses a `DROP`, `RENAME`, `SET NOT NULL`, `UPDATE … SET`, or unreadable migration until the repo's `stages.merge.rollback.test` passed it at the head, and asks for it before the risk approval.
  A tested plan never lowers the tier, and Atelier never runs the plan after the merge: Deliver hands it to a person ([`rules/rollback.md`](./rules/rollback.md)).
- **Deployment-health verification is opt-in.**
  Set `stages.deliver.verify: true` in `.agents/aw/atelier.yml` to require a contract or explicit opt-out for hosted changes and run the controller after the pipeline is green.
  The default is `false`, including repos that already have `release.yml`; the report says deployed health was not checked.
  CI, premerge proof, containment, and required reviews remain enforced.
  Direct `/deployment-verify` remains available for experiments.
- **CI must have actually run.**
  A draft whose checks were all skipped is not green CI.
- **Every acceptance criterion has proof.**
  The PR's verify report must list each criterion with the run that proves it.
- **Reviews happened.**
  A build that skipped its review or verification holds instead of merging.

Only you can waive a gate, with `--accept-skip` or `--accept-gaps`; atelier never waives one itself.

---

## Set up a repo

`/atelier setup` runs preflight, hands each gap to the skill that fixes it, and shows a before/after table.
Every file is optional; each one unlocks a little more.

| File | Unlocks | Written by |
| --- | --- | --- |
| `.agents/aw/environments.yml`, `verify/telemetry/verify.yml` | signed-in UI checks and telemetry proof | `/aw-verify setup` |
| `.agents/aw/release.yml` | flag rollouts, the pipeline Deliver reads, and the deploy detection that turns on the verify | `/deployment-verify setup` |
| `.agents/aw/tracker.yml` | a linked or new ticket for every run | `/ticket setup` |
| `.agents/aw/atelier.yml` | your repo's own checks at six points in the run, conditions under which a person must act, the auto-approval to wait for, and the `flag_policy` ([Configure a run](#configure-a-run)) | `/atelier setup`, then you |
| `.agents/aw/merge.yml` | the legacy home of `approval`, `autonomy`, `manual_merge_paths` and `flag_policy`; `/atelier setup` carries all but `manual_merge_paths` over. `manual_merge_paths` (and `autonomy`, `flag_policy` or `stage_requirements.proof` while `atelier.yml` sets none) is still read from here | you, by hand |
| `.agents/aw/orb-preview.yml` | a live preview of a backend change, started in the Amp orb and linked on the PR ([`rules/orb-preview.md`](./rules/orb-preview.md)) | you, by hand |

## Configure a run

By default atelier ships a change with no person involved.
`.agents/aw/atelier.yml` is the one place a repo says where that is not enough, and its checks and human rules only add: it never removes a built-in one (an irreversible change still needs a person's `--human-verified`, a required review still needs a reviewer). The settings moved over from `merge.yml` and `preflight.yml` (`proof`, `flag_policy`, `approval`, `autonomy`, `preflight.accept`) behave as they did there and can loosen a run.
`/atelier setup` writes it; [`atelier.schema.json`](./atelier.schema.json) describes every key, so an editor with a YAML language server completes and checks it; `node scripts/config.mjs --explain` prints the result merged over [`atelier.defaults.yml`](./atelier.defaults.yml).

### Who builds and who verifies

Atelier depends on neither aw nor aw-verify: both are adapters in `atelier.yml`, and the same gates judge whatever ran.

- **`adapters.build`**: `aw`, `session` (the agent running `/atelier` builds), `skill:<name>`, or `command:<cmd>`. Left unset, each person's choice from `/atelier init` applies, else aw when installed, else `session`.
- **`adapters.verify`**: `aw-verify`, `command:<cmd>` (run once per acceptance criterion; exit 0 pass, 1 fail; atelier writes each verdict row), or `none` (a person confirms each criterion). A `proof: human` criterion always waits for a person.
- **`loops:`** sets how many rounds each of four failures gets before the run stops for you: `verify.fail` (back to Build), `ready.ci-red`, `ready.review`, and `merge.gate` (back to Ready).

On a repo with no config, `/atelier setup` asks for a preset: `aw` pins aw and aw-verify for the whole team ([`atelier.aw.example.yml`](./atelier.aw.example.yml)), `none` pins nothing so each person's builder applies.
[`atelier.session.example.yml`](./atelier.session.example.yml) shows a team that proves with its own test command.
`/atelier flow` draws the result as one shareable page.

- **`checks:`** run a command of yours at one of seven hook points: `build.before` (before the builder starts and before any PR exists, for environment probes such as a sign-in or a reachable stack), `build.after`, `ready.after-review`, `ready.after-proof`, `merge.before`, `deliver.after-pipeline`, `deliver.after-verify`. The command ends with `CHECK: pass|fail|hold|skip — <reason>`. `on_fail: report` (the default) only shows a failure, `block` stops the run there (after the merge: the revert lane), `human` waits for `/atelier <pr> --accept-skip <name>`.
- **`preflight.baseline`** (opt-in) records the base branch's failing tests once per base SHA in a throwaway worktree; `atelier.mjs baseline --compare` then calls a suite failure pre-existing or introduced.
- **The merge forecast** (`atelier.mjs forecast`) runs once the PR's diff exists and names what will need a person at Merge: a required review no `wait_for` check gives, code owners, `manual_merge_paths`, and matching `human:` rules. It never blocks; Merge still decides.
- **`human:`** rules say when a person must act before the merge, from facts a script reads (changed paths, labels, diff size, user-visible, the gate's door, flagged): `approve` waits for `/atelier <pr> --merge`, `review` for a person's approving review of the head commit, `verify` for a person's recorded `--human-verified`.
- **`stages:`** holds the existing settings: `build.amend` (default `two-way`: Build may correct one sealed test row behind a two-way door, once per row and twice per run, with the reason logged on the PR; a command holding a machine path is replaced at any door and spends neither; `off` stops instead, `flag-contained` also allows a flag-contained one-way change), `ready.proof`, `merge.approval`, `merge.flag_policy`, and `deliver.rollback` (default `auto`: a failed deploy is reverted through a gated revert PR).

A worked example, with an advisory profile-verify check after the deploy verify ([`atelier.dash0.example.yml`](./atelier.dash0.example.yml)):

```yaml
version: 1
autonomy: auto

stages:
  merge:
    approval:
      wait_for: ["Darkplane auto-approval"]

checks:
  # Reports production code paths no test exercised. Never blocks.
  - name: profile-verify
    at: deliver.after-verify
    when:
      paths: ["components/great-lakes/**"]
    run: "node .agents/aw/checks/profile-verify.mjs --pr {pr} --sha {merge_sha} --window 30d"
    on_fail: report
    timeout_minutes: 20

  # An OpenAPI change must regenerate without a diff before the merge.
  - name: openapi-drift
    at: ready.after-review
    when:
      paths: ["modules/openapi-types/**"]
    run: "./nx run openapi-types:check-drift"
    on_fail: block

human:
  # Infrastructure and CI changes need a person's go.
  - name: infra
    when:
      paths: ["deployments/**", ".github/workflows/**"]
    need: approve
    why: "infrastructure and CI changes need a person's go"

  # Large user-visible changes without a flag get a human review.
  - name: big-unflagged-ui
    when:
      user_visible: true
      flagged: false
      diff_lines: { gt: 400 }
    need: review
    why: "over 400 changed lines with no flag"

  # Anyone can stop a run by labelling the PR.
  - name: needs-human-label
    when:
      labels: ["needs-human"]
    need: approve
    why: "the PR is labelled needs-human"
```

Rules: [`rules/repo-checks.md`](./rules/repo-checks.md).

---

## A PR that already exists

`/atelier <pr>` on your own PR skips Build, then runs Intake before Verify: it publishes the acceptance criteria on the PR (`aw-verify intent`), holds when they come from the diff alone (confirm or edit the rows, or pass `--accept-gaps`), and sends a missing flag contract back to `aw` once, so the PR does not fail at the merge for a contract nobody wrote.

`/atelier <pr>` on a PR someone else opened stops with `PR by <author>` and changes nothing.
`/atelier review <pr>` is the explicit way in: it publishes the criteria, runs one `pr-reviewer` pass and `aw-verify run --no-fix`, and prints an `ATELIER REVIEW` block.
It never pushes, undrafts, edits the PR body, or merges, and it writes no state comment.

---

## Flags

| Flag | Effect |
| --- | --- |
| `--ticket <id\|url>` | Link this ticket instead of asking |
| `--unattended` | No human present: a blocking question ends the run instead of waiting |
| `--keep-draft` | Leave the PR a draft; Verify holds when CI skips drafts |
| `--max-wait <minutes>` | The longest one settle-check for CI or an approval lasts before the run subscribes and holds instead of polling (default 5) |
| `--stop-before merge` | Do everything up to the merge, then wait for your go |
| `--merge` | Your go on a PR that is waiting for it |
| `--retry` | Run a stage again after the same hold stopped it twice on one commit |
| `--no-deliver` | Stop at the merge |
| `--accept-gaps` | Accept every preflight gap |
| `--accept-skip <name,…>` | Accept that these companions did not run |

---

## What it never does

- Flip a feature flag or deploy: after the merge, it tells you how to roll a flag out with `/deployment-verify`; it runs `deployment-verify` itself only for a change with no flag.
- Push to the default branch: a fix or a revert goes through its own PR, with the same gates.
- Approve a PR, or merge with `--admin` or `--force`.
- Edit a PR body to make a gate pass.

---

## Learn more

- [`SKILL.md`](./SKILL.md) — the full procedure the agent follows.
- [`rules/`](./rules) — the state comment, the merge gate, Deliver, and telemetry.
- [`references/design.md`](./references/design.md) — why it is built this way.
