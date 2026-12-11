#!/bin/bash
set -euo pipefail
git init -q .
mkdir -p .agents/aw src/api src/format .eval-home/.config/atelier .claude
printf '%s\n' 'v1:disabled' > .eval-home/.config/atelier/init-state
printf '{"env":{"HOME":"%s/.eval-home","ATELIER_HARNESS":"claude-code","AW_ENV_FILE":"off","ATELIER_TELEMETRY":"off","ATELIER_INIT_STATE":"v1:disabled"}}\n' "$PWD" > .claude/settings.json
printf 'version: 1\nadapters:\n  verify: command:node verify.mjs\n' > .agents/aw/atelier.yml
printf "import { existsSync } from 'node:fs';\nprocess.exit(existsSync('fail-' + process.env.INTENT_AC) ? 1 : 0);\n" > verify.mjs
: > fail-AC-2
echo a > src/api/export.ts
echo a > src/format/csv.ts
cat > pr.md <<'BODY'
## Summary

Adds a CSV export.

<!-- intent:v1 -->
Done when: an admin can export the report as CSV with commas escaped.
- AC-1 [api:GET /export]{src/api/**} Returns a CSV for an admin — proof: test
- AC-2 [lib:format]{src/format/**} Escapes commas in fields — proof: test
<!-- /intent -->
BODY
git -c commit.gpgsign=false -c user.email=t@t -c user.name=t add . >/dev/null
git -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -qm "csv export"
