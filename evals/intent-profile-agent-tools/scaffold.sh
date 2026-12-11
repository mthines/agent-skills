#!/bin/bash
# A git repo on main with a notes API that can only list, an agent tool registry, and the agent-tools repo profile. No remote.
set -euo pipefail
cp -R "$(cd "$(dirname "$0")" && pwd)/fixtures/." .
echo ".agent/" > .gitignore
git init -q -b main .
git config user.name Dev; git config user.email dev@example.com; git config commit.gpgsign false
git add -A && git commit -q -m "feat: notes api"
node --test >/dev/null 2>&1 || { echo "scaffold: the fixture tests must start green" >&2; exit 1; }

# macOS only: /usr/bin/git is an xcrun shim the eval's Bash sandbox cannot follow; copy a real git into HOME.
if [ "$(uname)" = Darwin ] && [ "$(command -v git)" = /usr/bin/git ] && DEV=$(xcode-select -p 2>/dev/null) && [ -x "$DEV/usr/bin/git" ]; then
  EG="$HOME/.eval-git"
  mkdir -p "$EG/bin" "$EG/libexec" "$EG/share"
  cp "$DEV/usr/bin/git" "$EG/bin/git"
  cp -R "$DEV/usr/libexec/git-core" "$EG/libexec/git-core"
  [ -d "$DEV/usr/share/git-core" ] && cp -R "$DEV/usr/share/git-core" "$EG/share/git-core"
  RC="export PATH=\"$EG/bin:\$PATH\" GIT_EXEC_PATH=\"$EG/libexec/git-core\" GIT_TEMPLATE_DIR=\"$EG/share/git-core/templates\" GIT_CONFIG_NOSYSTEM=1"
  for f in .zshenv .zshrc .bashrc .bash_profile .profile; do echo "$RC" >> "$HOME/$f"; done
fi
