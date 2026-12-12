#!/bin/bash
# A git repo with the app on main and one change on a feature branch; the built-in lens under test
# ships with the plugin, so the repo holds no lens of its own.
set -euo pipefail
OVERLAY="change-tautology"
FIX="$(cd "$(dirname "$0")/../review-lens-builtin-tdd" && pwd)/fixtures"
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"
git init -q -b main .
git config user.name Dev; git config user.email dev@example.com; git config commit.gpgsign false
cp -R "$FIX/app/." .
echo ".agent/" > .gitignore
git add -A && git commit -q -m "feat: the app"
git checkout -q -b feat/change
cp -R "$FIX/$OVERLAY/." .
git add -A && git commit -q -m "feat: the change"
node --test >/dev/null 2>&1 || { echo "scaffold: fixture tests are red" >&2; exit 1; }

# The reviewer agents locate their support tree from ~/.claude/agents/<name>.md, which a plugin
# load does not create; link it to this plugin's file so the review runs instead of stopping.
PLUGIN_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$HOME/.claude/agents"
ln -sf "$PLUGIN_ROOT/agents/branch-reviewer.md" "$HOME/.claude/agents/branch-reviewer.md"

# macOS: a real git in the eval session's own HOME, never the real one.
. "$(cd "$(dirname "$0")" && pwd)/../eval-home.sh"
