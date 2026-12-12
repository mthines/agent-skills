#!/bin/bash
# A git repo on main with a docs mistake and green tests. No remote.
set -euo pipefail
cp -R "$(cd "$(dirname "$0")" && pwd)/fixtures/." .
echo ".agent/" > .gitignore
git init -q -b main .
git config user.name Dev; git config user.email dev@example.com; git config commit.gpgsign false
git add -A && git commit -q -m "feat: people helpers"

# macOS: a real git in the eval session's own HOME, never the real one.
. "$(cd "$(dirname "$0")" && pwd)/../eval-home.sh"
