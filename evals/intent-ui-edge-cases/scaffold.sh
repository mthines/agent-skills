#!/bin/bash
# A git repo on main with a subscribe page and a tiny server that remembers a subscription. No environments.yml, so nothing can run it. No remote.
set -euo pipefail
cp -R "$(cd "$(dirname "$0")" && pwd)/fixtures/." .
echo ".agent/" > .gitignore
git init -q -b main .
git config user.name Dev; git config user.email dev@example.com; git config commit.gpgsign false
git add -A && git commit -q -m "feat: subscribe page"

# macOS: a real git in the eval session's own HOME, never the real one.
. "$(cd "$(dirname "$0")" && pwd)/../eval-home.sh"
