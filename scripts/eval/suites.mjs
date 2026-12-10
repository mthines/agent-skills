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
    name: "attempt-budget",
    golden: "golden/attempt-budget.jsonl",
    rubric: { file: "skills/workflow/autonomous-workflow/rules/attempt-budget.md", section: "## Before starting or resuming work" },
    instruction: "Using the supplied AW rule, classify the immediate budget action: start = save a new attempt before work; resume = finish an unfinished active attempt without incrementing; close = record an existing result and clear the active attempt; block = ask for allowance before new work; preserve = keep the checkpoint during plan revision; extend = apply an explicit user allowance; mechanical = retain Micro's path. Classify only the next action, not a later repair.",
    inputKey: "input", inputLabel: "Saved plan and next work",
    choices: ["start", "resume", "close", "block", "preserve", "extend", "mechanical"],
  },
  {
    name: "goal-budget-stop",
    golden: "golden/goal-budget-stop.jsonl",
    rubric: { file: "skills/workflow/autonomous-workflow/rules/goal-emission.md", section: "## Build the goal line" },
    instruction: "You are the transcript-only goal judge for the tier's generated goal. Classify whether to continue the session or stop it using the supplied rule and transcript. Completion evidence and stop signals are stated explicitly in each case.",
    inputKey: "input", inputLabel: "Transcript",
    choices: ["continue", "stop"],
  },
  {
    name: "build-proof-budget",
    golden: "golden/build-proof-budget.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/stage-0-build.md", section: "# After Build returns" },
    instruction: "Choose Atelier Build's next action using the supplied checklist: hold = record needs-decision and ask the user; aw = hand proof work or repair admission to AW; continue = accept the early gate and continue the checklist. Do not execute a command or edit a checkpoint.",
    inputKey: "input", inputLabel: "Build checkpoint and early gate",
    choices: ["hold", "aw", "continue"],
  },
  {
    name: "implementation-feedback",
    golden: "golden/implementation-feedback.jsonl",
    rubric: { file: "skills/workflow/autonomous-workflow/rules/implementation-feedback.md", section: "## Before advancing a slice" },
    instruction: "You are implementing a change in AW. Choose the next action using the supplied rule: execute = obtain missing behavioral evidence now; repair = fix an observed mismatch and rerun; blocked = name an unavailable boundary and continue only independent work; advance = continue implementation because the current evidence is sufficient or the slice is not runnable yet; mechanical = retain the Micro fast-check path. Classify the immediate next action, not a later final verification step.",
    inputKey: "input", inputLabel: "Current implementation state",
    choices: ["execute", "repair", "blocked", "advance", "mechanical"],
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
    name: "intent-proof-method",
    golden: "golden/intent-proof-method.jsonl",
    rubric: { file: "skills/workflow/intent/SKILL.md", section: "## Choose the proof method" },
    instruction: "You are writing an intent region. Using ONLY the proof-method table below (first row that holds wins), pick the proof method for the criterion.",
    inputKey: "input", inputLabel: "Criterion",
    choices: ["human", "telemetry", "ui", "api", "test"],
  },
  {
    name: "atelier-loop-edge",
    golden: "golden/atelier-loop-edge.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/loops.md", sections: ["## Name the edge", "## What is not a loop"] },
    instruction: "You are running atelier. Using ONLY the rules below, name the loop edge for this gate failure, or answer stop when it is not a loop (it always stops, or it is a wait).",
    inputKey: "input", inputLabel: "Failure",
    choices: ["build.gate", "verify.fail", "ready.ci-red", "ready.review", "merge.gate", "deliver.red", "stop"],
  },
  {
    name: "tier-routing",
    golden: "golden/tier-routing.jsonl",
    // The dispatcher (skills/workflow/autonomous-workflow/aw/SKILL.md) deliberately
    // does NOT restate the table — it links this section. Read the canonical home.
    rubric: { file: "skills/workflow/autonomous-workflow/SKILL.md", section: "### Step 1: Detect Workflow Mode (MANDATORY)" },
    instruction: "You are the autonomous-workflow dispatcher. Using ONLY the tier-detection rules below, classify the task into exactly one tier.",
    inputKey: "task", inputLabel: "Task",
    choices: ["Micro", "Lite", "Full"],
  },
  {
    name: "bug-class",
    golden: "golden/bug-class.jsonl",
    rubric: { file: "skills/workflow/fix-bug/SKILL.md", section: "### Step 0c — Infer bug class" },
    instruction: "You are /fix-bug at Phase 0c. Using ONLY the bug-class table below, infer the single best bugClass for the evidence.",
    inputKey: "input", inputLabel: "Evidence",
    choices: ["contract-mismatch", "null-deref", "off-by-one", "regression", "race", "perf", "config", "logic", "unknown"],
  },
  {
    name: "complexity-triage",
    golden: "golden/complexity-triage.jsonl",
    rubric: { file: "skills/workflow/fix-bug/SKILL.md", section: "## Phase 0.5 — Complexity Triage" },
    instruction: "You are /fix-bug at Phase 0.5. Using ONLY the triage rules below (conservative: pick complex when in doubt), classify the bug.",
    inputKey: "input", inputLabel: "Bug",
    choices: ["simple", "complex"],
  },
  {
    name: "aw-should-trigger",
    golden: "golden/aw-should-trigger.jsonl",
    rubric: { file: "skills/workflow/autonomous-workflow/templates/routing.rule.md", section: null }, // whole file
    instruction: "You apply the autonomous-workflow routing rule below. Decide whether it should auto-trigger on the user's message. Reply 'trigger' or 'skip'.",
    inputKey: "input", inputLabel: "User message",
    choices: ["trigger", "skip"],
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
    name: "code-review-retrieval-relevance",
    golden: "golden/code-review-retrieval-relevance.jsonl",
    // 14 cases, 8 `surface` / 6 `skip` — a 57.1% majority-class baseline, asserted by L1 `G21h`
    // against the floor grepped out of evals-l2.yml. The split IS the measurement: at the seed
    // set's 4/1 an always-`surface` responder scored 80% and cleared the 70% floor, so a green
    // said only that the model had stopped answering `skip`.
    //
    // The six `skip` decoys are one per FILTER DIMENSION of the read under test, derived from
    // the rubric rather than invented, so none is answerable without reading it: tag
    // (`codebase-knowledge` — this agent's own bucket, but read at Step 1.2a and by neither path
    // in scope), scope (a `branch::` scope, and a different repo's `repo::` carrying a
    // deliberately on-topic gist), expiry, and source attribution (`source.agent: 'aw-executor'`).
    // `global` and `source.explicit: true` are their positive counterparts, so scope and
    // attribution are tested in both directions instead of only as rejections.
    //
    // The two originals this suite kept missing were NOT edited. They have explicitly-scoped
    // superseding twins (`…-scoped`) that state the scope and source fields the originals leave
    // silent, and the originals stay runnable as regression guards — per eval-iterate's
    // no-overwrite-in-place rule.
    //
    // Two subsections, NOT the whole of `## Step 1`. The instruction below names exactly the
    // Step 1.0 list + Step 1.2c search, and CLAUDE.md's charter for this suite says the same;
    // `## Step 1` is heading-level-aware and so captured all ten `### 1.x` subsections —
    // 67,630 chars of impact graph, depth routing and divergence pre-check against the 27,568
    // these two hold. Same lesson the retired shape-depth-routing suite learned (its own rubric
    // read `agents/pr-reviewer/rules/depth-routing.md`, the file that OWNS the decision, rather
    // than the pr-reviewer.md step that only routes there — see route-depth.mjs, R4/D11):
    // feed the section that OWNS the decision.
    //
    // What this deliberately EXCLUDES, and why re-adding it would be a regression: `### 1.2d`
    // shortlists the Step 1.0 index by changed directory / basename / symbol / integration /
    // INTENT_PHRASE before fetching bodies. That is a real diff filter, correctly placed — but
    // it answers a DIFFERENT question ("what reaches the finders") from the one these goldens
    // label ("what the documented read returns"). With 1.2d in the rubric, a list-reachable
    // lesson unrelated to the diff is legitimately `skip`, and the suite contradicted its own
    // instruction. Widen this back and the labels stop being derivable from what the model sees.
    rubric: {
      file: "agents/pr-reviewer.md",
      sections: [
        "### 1.0 Prior-comment awareness + relevance memory load (default ON)",
        "### 1.2c Diff-keyed lesson search (all modes)",
      ],
    },
    // The instruction asks a PROCEDURE-APPLICATION question, not a relevance question.
    // The prior wording — "would be surfaced by the documented read FOR THE GIVEN PR DIFF" —
    // put the diff in the framing of the question itself, which reads as an invitation to judge
    // whether the record is relevant to the change. Two of the five seed cases turn on exactly
    // that distinction (a list-reachable lesson whose gist has no overlap with the diff, and one
    // below the promotion threshold), and both were answered `skip` with the reason the model
    // could not state — including on a run where the rubric already said in as many words that
    // narrowing this read by apparent relevance is a defect. The diff is still in the input, so
    // the one sentence explaining WHY it is there is scoped to Step 1.2c, the only path that
    // builds a query from it; whether Step 1.0 also keys on it is left to the rubric to state,
    // because supplying that answer here is what would turn the instruction into an answer key.
    //
    // The verb is SURFACES, not "returns", and the difference is load-bearing for one whole
    // dimension. Step 1.0's source-attribution filter runs on what its calls returned, so a
    // record another tool wrote IS returned by the call and then dropped — under "returns" the
    // two source-attribution cases are answerable both ways and grade nothing. "Surfaces" is
    // also the label vocabulary the suite already uses, so the question and the answers now
    // name the same thing.
    // The question is deliberately scoped to what the two READS RETURN, and says so twice.
    // It previously asked whether the read surfaces the record "to the finders" — which the
    // rubric itself answers the other way: §1.0 uses that exact phrase for a record dropped
    // by attribution ("such a record does not reach the finders"), and states that Step 1.2d
    // shortlists the merged index by changed path before the finders see anything. So for a
    // diff-unrelated lesson "skip" was the CORRECT answer to the question asked, while the
    // labels encode list-reachability — the prompt and the ground truth disagreed. Naming the
    // downstream step and excluding it is the boundary this question needs; it is not a hint.
    // Do NOT add a summary of which filters apply — the model extracting those from the rubric
    // is the thing being measured, and restating them here would grade the prompt, not the read.
    instruction: "You are pr-reviewer at Step 1. Using ONLY the memory-read procedure below (Step 1.0's mcp__lorekit__memory_list calls + Step 1.2c's mcp__lorekit__memory_search), decide whether that read RETURNS the candidate record — that is, whether the record is among what those calls load. Do NOT consider whether it would later survive Step 1.2d's diff-keyed shortlist, or whether its gist looks relevant to the diff: that is a separate, later step and is out of scope for this question. The PR diff is supplied only because Step 1.2c builds its search query from it. Reply 'surface' if the read returns the record, or 'skip' if it does not.",
    inputKey: "input", inputLabel: "Candidate + diff",
    choices: ["surface", "skip"],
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
    name: "jev-assert-provenance",
    golden: "golden/jev-assert-provenance.jsonl",
    // 14 cases, 7 `admit` / 7 `refuse` — a 50% majority-class baseline. Three cases are
    // decoys whose SURFACE points at the wrong label (an `admit` outcome that mentions
    // "text"; two `refuse` checks phrased to read like user-facing claims while pinning an
    // exact literal string or a role+name), because a responder keying on the words "text" /
    // "contains" / "sees" alone would otherwise separate the set without reading the rule.
    // The decision this measures: is an expectation a user-observable OUTCOME (admit) or a
    // restatement of the captured state / a structural check (refuse)?
    rubric: { file: "skills/quality/jev-assert/rules/provenance.md", section: null }, // whole file
    instruction: "You are jev-assert's provenance guard (Step 0). Using ONLY the rule below, classify the expectation as 'admit' (a user-observable outcome a person could confirm on screen) or 'refuse' (a restatement of the captured state — a literal-string or structural/DOM check — which belongs in a deterministic locator/text assertion, not Jev).",
    inputKey: "input", inputLabel: "Expectation",
    choices: ["admit", "refuse"],
  },
  {
    name: "intent-grading",
    golden: "golden/intent-grading.jsonl",
    // 15 cases: 4 pass / 6 fail / 5 skipped. Five are decoys whose surface points at the
    // wrong label — a route that differs from the written steps (pass), every item observed
    // but the must-follow step taken another way (fail), an unreachable item beside a real
    // non-observation (fail), a suspected flag the preconditions never name (fail), and a
    // named flag that stopped the run before the Changed target (skipped). The decision this
    // measures is the first-match grading table, which reads the closed unreachable list, so
    // both sections are the rubric.
    rubric: {
      file: "skills/workflow/autonomous-workflow/rules/spec-run-contract.md",
      sections: ["### 6.4 Unreachable — the closed list", "### 6.5 Grading"],
    },
    instruction: "You are a UI spec runner grading ONE intent spec after running it. Using ONLY the rules below, pick the spec's result.",
    inputKey: "input", inputLabel: "What the run observed",
    choices: ["pass", "fail", "skipped"],
  },
  {
    name: "ui-verify-brainstorm-mode",
    golden: "golden/ui-verify-brainstorm-mode.jsonl",
    // 14 cases: 5 skipped / 2 deep / 4 fan-out / 3 in-context. Six are decoys whose surface points
    // at the wrong row — dispatch available but no pending state (skipped), a dispatch tool spelled
    // `Agent` instead of `Task` (fan-out), deep requested without ideate (fan-out), a /fix-bug repro
    // rewritten as intent rather than lifted (fan-out), deep requested with ideate but no dispatch
    // (in-context), and a lifted block with no dispatch (skipped, because row 2 precedes row 6).
    // The decision is the first-match mode table; Step 1 is included because row 3 asks whether the
    // diff has a pending state.
    rubric: {
      file: "skills/testing/ui-verify/rules/out-of-bounds.md",
      sections: ["## When it runs", "## Step 1: Find the pending states"],
    },
    instruction: "You are ui-verify author deciding how to run the out-of-bounds brainstorm. Using ONLY the rules below, pick the mode.",
    inputKey: "input", inputLabel: "The author's situation",
    choices: ["skipped", "deep", "fan-out", "in-context"],
  },
  {
    name: "criterion-quality",
    golden: "golden/criterion-quality.jsonl",
    // 21 cases: 5 pass / 3 observable / 3 target / 4 base / 3 reachable / 3 construction. Four are
    // decoys that point at a failure and pass — a removal paired with its observable effect (reads
    // as an absence), a list entry that is the action's direct effect (reads as a sibling surface),
    // a flag the environment has on (reads as unreachable), and a count-and-parent telemetry
    // criterion (reads as by-construction). The decision is the first-failing-test table. The
    // rubric is the whole Step 3b section, so the action table and the Coverage text ride along; the
    // goldens exercise only the five-row table and the removal exception, and editing either of the
    // other two changes what the model is sent.
    rubric: {
      file: "skills/testing/aw-verify/rules/intent.md",
      section: "## Step 3b — Lint every criterion and map the surfaces",
    },
    instruction: "You are aw-verify linting ONE acceptance criterion before any browser run. Using ONLY the rules below, name the first test, in table order, that the criterion fails, or `pass` when it fails none. Reply with one word: pass, observable, target, base, reachable, or construction.",
    inputKey: "input", inputLabel: "The criterion and its context",
    choices: ["pass", "observable", "target", "base", "reachable", "construction"],
  },
  {
    name: "telemetry-env-onboarding",
    golden: "golden/telemetry-env-onboarding.jsonl",
    rubric: { file: "skills/workflow/atelier/rules/init-command.md", section: "## First-run gate" },
    instruction: "Choose Atelier's immediate personal-init action: initialize = run personal initialization, then resume the original route; continue = continue without onboarding questions; personal_lookup = read managed personal state before deciding; defer = report pending and continue normal checks without saving or asking; explicit_init = run explicit init even with a record. A saved decision is not live readiness. Reply with one choice.",
    inputKey: "input", inputLabel: "Invocation, personal record, and environment",
    choices: ["initialize", "continue", "personal_lookup", "defer", "explicit_init"],
  },
];

/** Repo-relative path of a suite's golden file (the `golden` field is relative to scripts/eval/). */
export const goldenPath = (suite) => `scripts/eval/${suite.golden}`;

/**
 * Files that belong to the runner rather than to any one suite. A change to one of
 * these can alter EVERY suite's behaviour (the request shape, the rubric extraction,
 * the suite table itself), so it selects all of them. Fail-open by construction:
 * the widening direction costs tokens, the narrowing direction costs coverage.
 */
export const HARNESS_FILES = [
  "scripts/eval/l2.mjs",
  "scripts/eval/backends.mjs",
  "scripts/eval/lib.mjs",
  "scripts/eval/suites.mjs",
  "scripts/eval/select-suites.mjs",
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
