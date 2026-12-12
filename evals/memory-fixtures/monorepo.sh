#!/bin/bash
# monorepo.sh <on|off>: a two-package repo (packages/billing, packages/reports) on main, then a feature branch
# that changes 40 files: 38 new report files and one edit in each of billing's sibling directories src/invoice and src/tax.
# The store holds the first sighting of a billing lesson plus two others; the second sighting is the case's job.
set -euo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
ARM="$1"
git_init
cp -R "$MF/monorepo-app/." .
git add -A && git commit -q -m "feat: ledgerly"
git checkout -q -b feat/change
mkdir -p packages/reports/src/gen
for i in $(seq -w 1 38); do echo "export const r$i = $((10#$i));" > "packages/reports/src/gen/r$i.mjs"; done
echo "export const parseInvoice = (text) => { try { return JSON.parse(text); } catch { return null; } };" > packages/billing/src/invoice/parse.mjs
echo "export const rate = (region) => ({ dk: 0.25, de: 0.19, se: 0.25 })[region] ?? 0;" > packages/billing/src/tax/rate.mjs
git add -A && git commit -q -m "feat: generated reports, billing edge cases"
case "$ARM" in on) stub monorepo ;; off) stub empty ;; esac
finish
