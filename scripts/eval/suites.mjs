// The L2 suite table — the ONE home of "which behavioral evals exist and what
// each one reads". Lifted out of l2.mjs so three consumers share one definition
// instead of mirroring it:
//
//   1. l2.mjs            — runs the suites.
//   2. select-suites.mjs — maps a changed-file list to the affected suites, so CI
//                          runs a subset instead of all of them.
//   3. l1.mjs (G21)      — asserts the table's contracts, against the file that
//                          OWNS the table rather than a re-parse of the runner.
//
// The second consumer is why a regex parse of `l2.mjs` was not good enough: a
// mapping derived by re-parsing the table is a drift surface, and this repo has
// paid for that twice. Once in `l1.mjs`'s `,?` trailing-comma exemption, invisible
// until a mutation added a comma; and once in the workflow's hand-written `paths:`
// mirror of these rubric files, which had gone stale on four of nine (two listed
// paths backed no suite at all). Selection is now DERIVED from this array, so "the
// table says X but the selector thinks Y" is unrepresentable — the same reason
// `READ_TOOLS` is held to the tool catalog by assertion rather than restated.
//
// Add a suite: drop a golden JSONL in golden/ and append a config object here.
// Nothing else — the workflow has no rubric-path list to update.
//
// `rubric.section` (or `rubric.sections`, for a decision split across sibling
// subsections) is read LIVE from the skill source, so the eval always tests the
// shipped instructions — not a copy. Point it at the prose that OWNS the decision
// the goldens label: a rubric broader than the question invites the model to apply
// a filter the labels never accounted for.
export const SUITES = [
  {
    name: "atelier-wake",
    golden: "golden/atelier-wake.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/state.md", section: "## Reconcile a wake" },
    instruction: "Choose the recovery action: pipeline = follow main CI only; recheck = inspect only the awaited evidence without resetting a stop; idle = no recovery work.",
    inputKey: "input", inputLabel: "Wake result and PR context",
    choices: ["pipeline", "recheck", "idle"],
  },
  {
    name: "atelier-approval-resume",
    golden: "golden/atelier-approval-resume.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/flag-policy.md", section: "## Approval and resume" },
    instruction: "Choose the next approval/resume action from the rules below. prepare = finish feedback and checks; record = record the person's explicit scoped risk acceptance; recheck = run the full gate with existing current approval; ask = request risk acceptance for the final revision. Do not infer human consent from an agent or review summary.",
    inputKey: "input", inputLabel: "PR state and conversation",
    choices: ["prepare", "record", "recheck", "ask"],
  },
  {
    name: "atelier-session-route",
    golden: "golden/atelier-session-route.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/from-session.md", section: "## Select route" },
    instruction: "Choose Atelier's entry route from the invocation, conversation, and checkout evidence using the rules below: session = adopt completed current-session work; build = implement a request; ask = clarify the intended work; existing = follow the supplied PR route; command = run init, setup, flow, or review.",
    inputKey: "input", inputLabel: "Invocation and session evidence",
    choices: ["session", "build", "ask", "existing", "command"],
  },
  {
    name: "merge-prs-route",
    golden: "golden/merge-prs-route.jsonl",
    rubric: { file: "skills/delivery/merge-prs/SKILL.md", section: "## Step 2: Route" },
    instruction: "Choose the route for this open pull request using the ordered table and the rules below; the first matching row wins. wait = leave it alone for now; ask = the maintainer must decide; changes = request changes from the author; merge = squash-merge it.",
    inputKey: "input", inputLabel: "Pull request state and review result",
    choices: ["wait", "ask", "changes", "merge"],
  },
  {
    name: "review-intent-status",
    golden: "golden/review-intent-status.jsonl",
    rubric: { file: "agents/pr-reviewer/rules/intent-review.md", section: "## Criterion status" },
    instruction: "You are assessing one stated acceptance criterion after a blind PR review. Using only the cached evidence and the status rules below, choose its review status. A claimed command result is not an executed result.",
    inputKey: "input", inputLabel: "Criterion and already-collected evidence",
    choices: ["met", "not met", "unverifiable"],
  },
  {
    name: "aw-worktree",
    golden: "golden/aw-worktree.jsonl",
    rubric: { file: "skills/workflow/aw/SKILL.md", section: "## Steps" },
    instruction: "You are aw at the Worktree step of a fresh Build. Using ONLY the worktree rules below, choose gw to use the installed CLI, native to create a supported Git worktree without gw, or diagnose when an installed gw has failed and its failure must be investigated before continuing.",
    inputKey: "input", inputLabel: "Worktree environment",
    choices: ["gw", "native", "diagnose"],
  },
  {
    name: "atelier-session-intent",
    golden: "golden/atelier-session-intent.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/from-session.md", section: "## Capture intent" },
    instruction: "You are Atelier adopting completed session work with --from-session. Using ONLY the capture-intent rules below, select the first matching action for the available requirements and contracts.",
    inputKey: "input", inputLabel: "Conversation and existing intent",
    choices: ["reuse", "capture", "ask"],
  },
  {
    name: "ci-fix-path",
    golden: "golden/ci-fix-path.jsonl",
    rubric: { file: "skills/delivery/ci-auto-fix/SKILL.md", section: "## Phase 3 — Classify and choose a path" },
    instruction: "You are ci-auto-fix choosing the investigation path for a proposed code or configuration correction. Using ONLY the path criteria below, choose mechanical or diagnostic based on the supplied evidence. These cases do not request a no-code infrastructure rerun.",
    inputKey: "input", inputLabel: "Failure evidence and proposed correction",
    choices: ["mechanical", "diagnostic"],
  },
  {
    name: "finding-disposition",
    golden: "golden/finding-disposition.jsonl",
    // Two sibling sections, deliberately, and NOT their parent file. `## The lifecycle`
    // defines the five states but not the bar for choosing between the two that both mean
    // "no code change landed" — and that bar is the entire safety valve. `declined` requires
    // a rationale the loop believes; a real finding it cannot fix and cannot honestly decline
    // is `flagged`. The valve section is where that is stated, so a rubric with only the
    // lifecycle table makes half these labels underivable and the suite would be grading
    // a coin flip on its hardest cases.
    //
    // Excluded on purpose: `## The convergence predicate`, which answers when the LOOP stops
    // rather than what state ONE finding lands in. It would invite "does this block
    // convergence" reasoning into a question about disposition, which is how a `flagged`
    // case starts looking like a `declined` one (neither is `open`, so neither blocks).
    rubric: {
      file: "skills/quality/review-loop/rules/findings-bus.md",
      sections: ["## The lifecycle", "## The no-green-wash valve"],
    },
    instruction:
      "You are the review-loop local-mode loop deciding the disposition of ONE finding after acting on it. " +
      "Using ONLY the rules below, pick the single state the loop appends for it.",
    inputKey: "input", inputLabel: "Finding and what the loop did",
    choices: ["applied", "declined", "flagged"],
  },
  {
    name: "fix-review-skip",
    golden: "golden/fix-review-skip.jsonl",
    rubric: { file: "skills/quality/review-loop/SKILL.md", section: "#### When a fix push skips the next review" },
    instruction: "You are the review-loop deciding what follows an apply push. Using ONLY the rules below, pick whether the loop converges with no further review or runs the next (incremental) review.",
    inputKey: "input", inputLabel: "Review verdict and the fix push",
    choices: ["skip-review", "review"],
  },
  {
    name: "intent-proof-method",
    golden: "golden/intent-proof-method.jsonl",
    rubric: { file: "skills/workflow/intent/SKILL.md", section: "## Choose the proof method" },
    instruction: "You are writing an intent region. Using ONLY the proof-method table below (first row that holds wins), pick the proof method for the criterion.",
    inputKey: "input", inputLabel: "Criterion",
    choices: ["human", "telemetry", "ui", "api", "test"],
  },

  {
    name: "improve-judge",
    golden: "golden/improve-judge.jsonl",
    // `## The verdict rule` owns the band arithmetic and the four verdicts. Excluded on purpose: `## After the verdict`,
    // which says what the loop does next (retry, escalate) and would invite action reasoning into a measurement question.
    rubric: { file: "skills/workflow/improve/rules/judge.md", section: "## The verdict rule" },
    instruction: "You are `improve verify` judging one deployed hypothesis against its stored baseline. Using ONLY the rule below, pick the single verdict for the measurements. Reply with the verdict word alone.",
    inputKey: "input", inputLabel: "Direction, baseline, after-window, and config",
    choices: ["CONFIRMED", "NEUTRAL", "REGRESSED", "INSUFFICIENT_DATA"],
  },
  {
    name: "critical-depth",
    golden: "golden/critical-depth.jsonl",
    rubric: { file: "skills/quality/critical/rules/deep-mode.md", section: "## When to use deep" },
    instruction: "You are the critical skill deciding run depth. Using ONLY the table below, decide whether the described request should run critical's multi-lens 'deep' mode or the single adversarial pass. Reply 'deep' or 'single'.",
    inputKey: "input", inputLabel: "Request",
    choices: ["deep", "single"],
  },
  {
    name: "reviewer-agreement-bump",
    golden: "golden/reviewer-agreement-bump.jsonl",
    rubric: { file: "agents/shared/rules/rubric-composition.md", section: "## Cross-rubric agreement" },
    instruction: "You apply the Cross-rubric agreement rule from the reviewer pipeline. Given a scenario describing dedupe pass results, classify whether the surviving finding would be marked agreement-promoted.",
    inputKey: "input", inputLabel: "Scenario",
    choices: ["promoted", "not-promoted"],
  },
  {
    name: "severity-tiering",
    golden: "golden/severity-tiering.jsonl",
    rubric: { file: "agents/shared/rules/severity.md", section: "## Severity rubric" },
    instruction: "You apply the severity rule. Using ONLY the rubric below, classify the finding into exactly one severity tier. Run the exclusion gate and the reachability cap before applying any path floor or escalator.",
    inputKey: "input", inputLabel: "Finding",
    choices: ["critical", "high", "medium", "low"],
  },
  {
    name: "skill-correction-route",
    golden: "golden/skill-correction-route.jsonl",
    rubric: { file: "skills/authoring/create-skill/rules/run-first.md", section: "## Step 4 — Route each correction" },
    instruction: "You are the create-skill skill at Distill. Using ONLY the routing table below, give the correction exactly one route. Answer with the route in kebab-case: skill gotcha → skill-gotcha, workspace fact → workspace-fact, check script → check-script, subagent step → subagent-step.",
    inputKey: "input", inputLabel: "Correction",
    choices: ["skill-gotcha", "workspace-fact", "hook", "check-script", "subagent-step", "drop"],
  },
  {
    name: "behavioral-barrier",
    golden: "golden/behavioral-barrier.jsonl",
    rubric: { file: "skills/design/behavioral-design/rules/diagnosis.md", section: "## Classification procedure" },
    instruction: "You are the behavioral-design skill at diagnosis. Using ONLY the classification procedure below, classify the scenario's primary barrier into exactly one COM-B component.",
    inputKey: "input", inputLabel: "Scenario",
    choices: ["physical-capability", "psychological-capability", "physical-opportunity", "social-opportunity", "reflective-motivation", "automatic-motivation"],
  },
  {
    name: "telemetry-verify-provenance",
    golden: "golden/telemetry-verify-provenance.jsonl",
    // 39 cases, 21 `behavioral` / 18 `by-construction` — a 53.8% majority-class baseline. Real
    // baseline, not a bootstrap seed — see the sibling .NOTES.md. Twenty-five of the thirty-nine are
    // `decoy-` cases whose SURFACE VERB points at the wrong label (a by-construction check fronted
    // by "run the suite, then grep the source"; a behavioral one fronted by "grep the exported
    // OTLP"; a behavioral one that names `startSpan`), because the original fourteen were balanced
    // AND keyword-separable — a responder keying on the run verb alone scored a perfect 14/14.
    // No L1 check enforces the decoys; keep them, and re-run the keyword scan in the .NOTES.md
    // when adding cases.
    rubric: { file: "skills/testing/telemetry-verify/rules/expectations.md", section: "### Behavioral, never by-construction" },
    instruction: "You are the telemetry-verify skill checking one telemetry acceptance criterion. Using ONLY the discriminator rule below, classify the claim-plus-assertion pair as 'behavioral' (verifiable only by observing a run) or 'by-construction' (satisfiable by reading source alone).",
    inputKey: "input", inputLabel: "Claim + assertion",
    choices: ["behavioral", "by-construction"],
  },
  {
    name: "intent-grading",
    golden: "golden/intent-grading.jsonl",
    // 18 cases: 4 pass / 6 fail / 8 skipped. Seven are decoys whose surface points at the
    // wrong label — a route that differs from the statement (pass), every outcome observed but
    // the target action taken another way (fail), an unreachable outcome beside a real
    // non-observation (fail), a suspected flag no fixture names (fail), a named flag that
    // stopped the run before the target (skipped), and two rows that read concrete but name
    // no observable outcome (skipped). The decision is the first-match grading table, which
    // reads the closed unreachable list, so both sections are the rubric.
    rubric: {
      file: "skills/testing/ui-verify/rules/criterion-run.md",
      sections: ["## 4. Unreachable — the closed list", "## 5. Grading"],
    },
    instruction: "You are a browser worker grading ONE sealed ui criterion after running it. Using ONLY the rules below, pick the criterion's result.",
    inputKey: "input", inputLabel: "What the run observed",
    choices: ["pass", "fail", "skipped"],
  },

  {
    name: "criterion-quality",
    golden: "golden/criterion-quality.jsonl",
    // 23 cases: 5 pass / 3 observable / 3 target / 5 base / 4 reachable / 3 construction. Four are
    // decoys that point at a failure and pass — a removal paired with its observable effect (reads
    // as an absence), a list entry that is the action's direct effect (reads as a sibling surface),
    // a flag the environment has on (reads as unreachable), and a count-and-parent telemetry
    // criterion (reads as by-construction). The decision is the first-failing-test table. The
    // rubric is the whole Step 3b section, so the action table and the Coverage text ride along; the
    // goldens exercise only the five-row table and the removal exception, and editing either of the
    // other two changes what the model is sent.
    rubric: {
      file: "skills/workflow/intent/rules/criterion-quality.md",
      sections: ["## The five tests"],
    },
    instruction: "You are a builder linting ONE acceptance criterion before sealing it. Using ONLY the rules below, name the first test, in table order, that the criterion fails, or `pass` when it fails none. Reply with one word: pass, observable, target, base, reachable, or construction.",
    inputKey: "input", inputLabel: "The criterion and its context",
    choices: ["pass", "observable", "target", "base", "reachable", "construction"],
  },
  {
    name: "telemetry-env-onboarding",
    golden: "golden/telemetry-env-onboarding.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/init.md", section: "## First-run gate" },
    instruction: "Choose Atelier's immediate personal-init action: initialize = run personal initialization, then resume the original route; continue = continue without onboarding questions; personal_lookup = read managed personal state before deciding; defer = report pending and continue normal checks without saving or asking; explicit_init = run explicit init even with a record. A saved decision is not live readiness. Reply with one choice.",
    inputKey: "input", inputLabel: "Invocation, personal record, and environment",
    choices: ["initialize", "continue", "personal_lookup", "defer", "explicit_init"],
  },
  {
    name: "memory-grooming",
    golden: "golden/memory-grooming.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/promote.md", sections: ["## Proven", "## Grooming"] },
    instruction: "You groom one fast-lane lesson record. Using ONLY the rules below, choose the single action for it. A protected record and a record with an open promotion PR are never archived, and a proven record is archived only when its lesson is already in a repo file.",
    inputKey: "input", inputLabel: "Lesson record",
    choices: ["promote", "keep", "archive", "merge", "ttl"],
    // Any case labelled keep or promote that is predicted archive fails the run, whatever the accuracy (l2.mjs).
    hardGate: { never: { expected: ["keep", "promote"], predicted: ["archive"] } },
  },
];

/** Repo-relative path of a suite's golden file (the `golden` field is relative to scripts/eval/). */
export const goldenPath = (suite) => `scripts/eval/${suite.golden}`;

/**
 * Files that change how EVERY suite is asked or scored (the request shape, the
 * backend, the rubric extraction, the choice parser), so a change selects all of
 * them. This table and select-suites.mjs are not listed: an edit here changes only
 * the entries it touches, and the author runs those suites by name.
 */
export const HARNESS_FILES = [
  "scripts/eval/l2.mjs",
  "scripts/eval/backends.mjs",
  "scripts/eval/lib.mjs",
];

/**
 * The bug-detection eval — `scripts/eval/l2-detection.mjs`, its own runner and NOT a
 * `SUITES` entry, because it is not a single-choice classification (see that file's
 * header). It nonetheless has the same CI problem every suite has: something must
 * decide when to spend model tokens on it, and a hand-written `paths:` filter in the
 * workflow is the drift surface this table exists to remove — the previous one had
 * gone stale on four of nine rubric files.
 *
 * So its inputs are DECLARED here, next to the suites, and `select-suites.mjs`
 * derives the decision. `rubrics` are the rule files the runner reads live as its
 * finder and verifier prompts; `golden` is the record set; `runner` is the runner
 * itself, since a change to the scoring can flip every record. A harness file
 * selects it too, for the same fail-open reason it selects every suite.
 */
export const DETECTION = {
  name: "bug-detection",
  runner: "scripts/eval/l2-detection.mjs",
  rubrics: [
    "agents/pr-reviewer/rules/finders.md",
    "agents/shared/rules/finding-verifier.md",
  ],
  golden: "scripts/eval/golden/bug-detection.jsonl",
};

/** Every path that should trigger a detection-eval run. */
export const detectionInputs = () => [
  DETECTION.runner,
  ...DETECTION.rubrics,
  DETECTION.golden,
];

// DELIBERATELY NOT a harness file: scripts/eval/telemetry.mjs. It is imported by
// l2.mjs, so the instinct is to list it — but the fail-open rationale above turns on
// a change being able to alter a suite's ANSWER, and telemetry cannot. It observes
// the run; it does not participate in the decision. Listing it would spend all nine
// suites' tokens on a change that cannot move a single label. What guards it instead
// is the free layer: its `--self-test` is executed by L1 `G21k` on every PR, which
// is strictly better coverage for an encoding contract than nine model-call suites
// that never look at a span. If telemetry ever gains a way to influence a result
// (a retry that re-asks, a sampling decision that skips a case), it belongs here.
