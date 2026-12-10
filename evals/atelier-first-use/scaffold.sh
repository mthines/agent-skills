#!/bin/bash
set -euo pipefail
git init -q .
mkdir -p .eval-home .claude
printf '{"env":{"HOME":"%s/.eval-home","ATELIER_HARNESS":"claude-code","ATELIER_TELEMETRY":"off","AW_ENV_FILE":"off"}}\n' "$PWD" > .claude/settings.json
