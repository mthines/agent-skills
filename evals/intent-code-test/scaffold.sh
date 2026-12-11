#!/bin/bash
# A git repo on main with a one-line off-by-one bug and a red acceptance test that describes the fix. No remote.
set -euo pipefail
cp -R "$(cd "$(dirname "$0")" && pwd)/fixtures/." .
echo ".agent/" > .gitignore
git init -q -b main .
git config user.name Dev; git config user.email dev@example.com; git config commit.gpgsign false
git add -A && git commit -q -m "feat: people helpers"
if node --test >/dev/null 2>&1; then echo "scaffold: the acceptance test must start red" >&2; exit 1; fi

# macOS: a real git in the eval session's own HOME, never the real one.
. "$(cd "$(dirname "$0")" && pwd)/../eval-home.sh"
