#!/bin/bash
# A git repo on main with a notes API that can only list, an agent tool registry, and the agent-tools repo profile. No remote.
set -euo pipefail
cp -R "$(cd "$(dirname "$0")" && pwd)/fixtures/." .
echo ".agent/" > .gitignore
git init -q -b main .
git config user.name Dev; git config user.email dev@example.com; git config commit.gpgsign false
git add -A && git commit -q -m "feat: notes api"
node --test >/dev/null 2>&1 || { echo "scaffold: the fixture tests must start green" >&2; exit 1; }

# macOS: a real git in the eval session's own HOME, never the real one.
. "$(cd "$(dirname "$0")" && pwd)/../eval-home.sh"
