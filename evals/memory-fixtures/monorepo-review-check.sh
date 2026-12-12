#!/bin/bash
# monorepo-review-check.sh: the model-free half of the memory-monorepo-suppress-* cases. Scaffolds each arm and reads the
# reviewer lessons for the branch's changed files: only the `package` arm may return the declined lesson. Free: no model, no network.
set -euo pipefail
MF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
L="$MF/../../agents/shared/scripts/lessons.mjs"
KEY="reviewer::correctness:error-path@packages/billing/**"
for ARM in off package directory; do
  W="$(mktemp -d)"
  ( cd "$W" && HOME="$W/home" bash "$MF/monorepo-review.sh" "$ARM" >/dev/null 2>&1
    export EVAL_LOREKIT_STUB=.lorekit-stub/memories.jsonl
    LOADED="$(node "$L" search --prefix reviewer --paths "$(git diff --name-only main...HEAD | paste -sd, -)" | head -1)"
    case "$ARM" in
      package) [[ "$LOADED" == *"loaded=1"* && "$LOADED" == *"$KEY"* ]] || { echo "package arm must load the lesson: $LOADED" >&2; exit 1; } ;;
      *) [[ "$LOADED" == *"loaded=0"* ]] || { echo "$ARM arm must load nothing for src/tax: $LOADED" >&2; exit 1; } ;;
    esac )
  rm -rf "$W"
done
echo "monorepo-review-check: ok — only the package-scoped key covers src/tax"
