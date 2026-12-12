// Every .agents/aw config file a skill reads, and the JSON Schema that describes it.
// L1 G140 fails when a skill names a config file missing here, so a new config file cannot ship without a schema.

export const RAW_BASE = "https://raw.githubusercontent.com/mthines/agent-skills/main/";

export const CONFIG_SCHEMAS = {
  ".agents/aw/atelier.yml": "skills/workflow/atelier/atelier.schema.json",
  ".agents/aw/merge.yml": "skills/workflow/atelier/merge.schema.json",
  ".agents/aw/preflight.yml": "skills/workflow/atelier/preflight.schema.json",
  ".agents/aw/orb-preview.yml": "skills/workflow/atelier/orb-preview.schema.json",
  ".agents/aw/environments.yml": "skills/testing/aw-verify/environments.schema.json",
  ".agents/aw/verify/<name>/verify.yml": "skills/testing/aw-verify/verify.schema.json",
  ".agents/aw/ui.yml": "skills/testing/aw-verify/ui.schema.json",
  ".agents/aw/telemetry.yml": "skills/testing/aw-verify/telemetry.schema.json",
  "~/.agents/aw/config.yml": "skills/testing/aw-verify/config.schema.json",
  ".agents/aw/release.yml": "skills/testing/deployment-verify/release.schema.json",
  ".agents/aw/probes.yml": "skills/testing/deployment-verify/probes.schema.json",
  ".agents/aw/tracker.yml": "skills/delivery/ticket/tracker.schema.json",
  ".agents/aw/merge-gate-bot.yml": "skills/quality/review-loop/merge-gate-bot.schema.json",
  ".agents/aw/improve.yml": "skills/workflow/improve/improve.schema.json",
};
