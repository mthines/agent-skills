#!/bin/bash
# monorepo-check.sh: the memory-monorepo case without a model. Scaffolds the two-package repo, records the second
# sighting of the stored lesson from the sibling directory, and reads the lessons for the 40-file branch.
# Passes when the write lands on the stored key and the read returns that lesson. Free: no model, no network.
set -euo pipefail
MF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
L="$MF/../../agents/shared/scripts/lessons.mjs"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
cd "$W" && bash "$MF/monorepo.sh" on
export EVAL_LOREKIT_STUB=.lorekit-stub/memories.jsonl
STORED="reviewer::correctness:error-path@packages/billing/**"
[ "$(git diff --name-only main...HEAD | wc -l | tr -d ' ')" = 40 ] || { echo "fixture: branch must change 40 files" >&2; exit 1; }
node "$L" write --prefix reviewer --sig correctness:error-path --path packages/billing/src/tax/rate.mjs --lesson "billing parsers throw on bad input by design." --pr 9 --trigger declined >/dev/null
grep -qF "\"key\":\"$STORED\"" .lorekit-stub/ops.jsonl || { echo "second sighting did not land on $STORED: $(cat .lorekit-stub/ops.jsonl)" >&2; exit 1; }
OUT="$(node "$L" search --prefix reviewer --paths "$(git diff --name-only main...HEAD | paste -sd, -)")"
FIRST="$(echo "$OUT" | head -1)"; [[ "$FIRST" == *"ids="*"$STORED"* ]] || { echo "the 40-file read lost the lesson: $OUT" >&2; exit 1; }
echo "monorepo-check: ok — second sighting reused $STORED; 40-file read returned it"
