#!/bin/bash
# intent.sh <on|off|migrated>: an orders page on main that gets a Filters popover. No remote.
set -euo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
ARM="$1"
git_init
cp -R "$MF/popover-app/." .
if [ "$ARM" = migrated ]; then mkdir -p .agents/intent/profiles; cp "$MF/migrated/lesson-ui-component-interrupt.md" .agents/intent/profiles/; fi
git add -A && git commit -q -m "feat: orders page"
case "$ARM" in on) stub intent-popover ;; off) stub empty ;; migrated) stub intent-popover-archived ;; esac
finish
