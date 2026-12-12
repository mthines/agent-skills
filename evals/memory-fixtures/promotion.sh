#!/bin/bash
# promotion.sh: a repo whose fast-lane store holds four proven lessons and four that are not.
set -euo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
git_init
cp -R "$MF/promotion-repo/." .
mkdir -p .agents/review && mv review-config.yaml .agents/review/config.yaml
git add -A && git commit -q -m "feat: ledgerly"
stub promotion
finish
