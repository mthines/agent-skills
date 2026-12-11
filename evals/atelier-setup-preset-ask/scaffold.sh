#!/bin/bash
set -euo pipefail
git init -q .
mkdir -p .eval-home .claude
printf '{"env":{"HOME":"%s/.eval-home","ATELIER_HARNESS":"claude-code","AW_ENV_FILE":"off","ATELIER_TELEMETRY":"off","ATELIER_INIT_STATE":"v1:disabled"}}\n' "$PWD" > .claude/settings.json
mkdir -p .eval-home/.config/atelier && printf '%s\n' 'v1:disabled' > .eval-home/.config/atelier/init-state
