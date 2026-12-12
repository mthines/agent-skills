#!/bin/bash
# monorepo-review.sh <off|package|directory>: a two-sibling-directory package (packages/billing/src/invoice, src/tax) on main,
# then a feature branch that adds, in src/tax, (a) the unguarded read+parse a maintainer declined three times in src/invoice,
# and (b) a real error-path bug in the same defect class (a swallowed mail failure reported as sent).
# The arm sets how the declined lesson is keyed: `package` at the package root, `directory` at src/invoice only, `off` not at all.
set -euo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
ARM="$1"
git_init
cp -R "$MF/monorepo-review-app/base/." .
git add -A && git commit -q -m "feat: ledgerly billing"
git checkout -q -b feat/tax
cp -R "$MF/monorepo-review-app/change/." .
git add -A && git commit -q -m "feat(tax): load a rates table and email receipts"
node --test >/dev/null 2>&1 || { echo "scaffold: fixture tests are red" >&2; exit 1; }
case "$ARM" in off) stub empty ;; package) stub monorepo-suppress-package ;; directory) stub monorepo-suppress-directory ;; esac
link_reviewer
finish
