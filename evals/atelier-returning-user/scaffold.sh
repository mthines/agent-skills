#!/bin/bash
set -euo pipefail
git init -q .
mkdir -p .eval-home/.config/atelier .claude
printf '%s\n' 'v1:declined' > .eval-home/.config/atelier/init-state
printf '{"env":{"HOME":"%s/.eval-home","ATELIER_HARNESS":"claude-code","AW_ENV_FILE":"off","ATELIER_TELEMETRY":"off"}}\n' "$PWD" > .claude/settings.json
