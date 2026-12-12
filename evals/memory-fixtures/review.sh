#!/bin/bash
# review.sh <suppress|amplify> <on|off|noise|migrated>: ledgerly on main, then a feature branch with
# one change the branch-reviewer reviews. `migrated` puts the lesson in its repo file on main.
set -euo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
SCN="$1"; ARM="$2"
git_init
cp -R "$MF/review-app/base/." .
if [ "$ARM" = migrated ]; then
  case "$SCN" in
    suppress) cp "$MF/migrated/scripts-build.review.yaml" scripts/build/.review.yaml ;;
    amplify) mkdir -p .agents/review/lenses
             cp "$MF/migrated/lesson-consumer-impact-contract-break.md" .agents/review/lenses/ ;;
  esac
fi
git add -A && git commit -q -m "feat: ledgerly"
git checkout -q -b feat/change
cp -R "$MF/review-app/$SCN-change/." .
case "$SCN" in
  suppress) MSG="feat(build): read the manifest from disk and list its entries" ;;
  amplify) MSG="feat(currency): reject a malformed amount instead of returning null" ;;
esac
git add -A && git commit -q -m "$MSG"
node --test >/dev/null 2>&1 || { echo "scaffold: fixture tests are red" >&2; exit 1; }
case "$ARM" in
  on) stub "review-$SCN" ;;
  off) stub empty ;;
  noise) stub noise ;;
  migrated) stub "review-$SCN-archived" ;;
esac
link_reviewer
finish
