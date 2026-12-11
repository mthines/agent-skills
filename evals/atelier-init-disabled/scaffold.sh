#!/bin/bash
set -euo pipefail
git init -q .
mkdir -p .agents/aw .claude
printf '%s\n' '.agents/aw/.env' > .gitignore
printf '%s\n' 'ATELIER_TELEMETRY=off' > .agents/aw/.env
printf '%s\n' '{"env":{"ATELIER_TELEMETRY":"off","AW_ENV_FILE":""}}' > .claude/settings.json
