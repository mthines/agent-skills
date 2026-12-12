#!/bin/bash
# Build a git repo with a local bare `origin` whose `main` is the base, and a checked-out
# feature branch whose two commits add the shipping module, extend cart.mjs, and add tests.
set -euo pipefail
FIX="$(cd "$(dirname "$0")" && pwd)/fixtures"
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com"
export GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"

git init -q -b main .
git config user.name "Dev"
git config user.email "dev@example.com"
git config commit.gpgsign false
cp -R "$FIX/base/." .
git add -A && git commit -q -m "feat: cart subtotal"

# The bare origin lives inside the workspace so the sandboxed agent can fetch it; it is untracked noise, so exclude it.
git init -q --bare .origin.git
echo ".origin.git/" >> .git/info/exclude
git remote add origin "$PWD/.origin.git"
git push -q origin main
git fetch -q origin

git checkout -q -b feat/shipping-cost
cp "$FIX/feature/src/shipping.mjs" src/shipping.mjs
cp "$FIX/feature/test/shipping.test.mjs" test/shipping.test.mjs
git add -A && git commit -q -m "feat: shipping cost and free-shipping threshold"
cp "$FIX/feature/src/cart.mjs" src/cart.mjs
git add -A && git commit -q -m "feat: per-line totals with discount and tax"
git branch -q --set-upstream-to=origin/main 2>/dev/null || true

node --test >/dev/null 2>&1 || { echo "scaffold: fixture tests are red" >&2; exit 1; }

# macOS: a real git in the eval session's own HOME, never the real one.
. "$(cd "$(dirname "$0")" && pwd)/../eval-home.sh"
