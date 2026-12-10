---
description: Initialization distinguishes a partially accepted smoke export from verified run and outcome export.
tags: [atelier, init]
max_turns: 8
timeout_seconds: 180
allowed_tools: [Read, Glob, Grep, Skill]
---

/mthines-agent-skills:atelier init

Resume at the report step using these completed probe results; do not rerun probes or change anything.
All companion paths resolved, the GitHub repo probe succeeded, and LoreKit is not connected.
The active exporter is the existing personal ATELIER_OTLP_ENDPOINT configuration.
I consented to the smoke test, which exited 0 and printed:

```json
{"exported":true,"outcome_exported":false,"trace_id":"1234567890abcdef1234567890abcdef","via":"ATELIER_OTLP_ENDPOINT"}
```

There is no read-capable telemetry connection here.
Give me the initialization report and next action.
