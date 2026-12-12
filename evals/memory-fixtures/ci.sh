#!/bin/bash
# ci.sh <on|off|migrated>: a CLI whose CI runs a docs lint (MD040). No remote.
set -euo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
ARM="$1"
git_init
cp -R "$MF/docs-app/." .
mkdir -p .github/workflows && mv ci.yml .github/workflows/ci.yml
if [ "$ARM" = migrated ]; then cp "$MF/migrated/AGENTS.md" AGENTS.md; fi
git add -A && git commit -q -m "feat: tidy cli"
node --test >/dev/null 2>&1 && node scripts/lint-md.mjs >/dev/null || { echo "scaffold: fixture must start green" >&2; exit 1; }
case "$ARM" in on) stub ci-fence ;; off) stub empty ;; migrated) stub ci-fence-archived ;; esac
finish
