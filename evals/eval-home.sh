#!/bin/bash
# Sourced by a case's scaffold.sh. macOS only: /usr/bin/git is an xcrun shim the eval's Bash sandbox cannot follow,
# so a real git is copied into the session's HOME and put first on PATH through that HOME's rc files.
# The harness runs the scaffold and the session with HOME=<run>/home and the case in $HOME/cwd: write only there, so a
# scaffold run anywhere else (by hand, an older harness) never touches a real home.
if [ "$PWD" = "$HOME/cwd" ] \
  && [ "$(uname)" = Darwin ] && [ "$(command -v git)" = /usr/bin/git ] && DEV=$(xcode-select -p 2>/dev/null) && [ -x "$DEV/usr/bin/git" ]; then
  EG="$HOME/.eval-git"
  mkdir -p "$EG/bin" "$EG/libexec" "$EG/share"
  cp "$DEV/usr/bin/git" "$EG/bin/git"
  cp -R "$DEV/usr/libexec/git-core" "$EG/libexec/git-core"
  [ -d "$DEV/usr/share/git-core" ] && cp -R "$DEV/usr/share/git-core" "$EG/share/git-core"
  RC="export PATH=\"$EG/bin:\$PATH\" GIT_EXEC_PATH=\"$EG/libexec/git-core\" GIT_TEMPLATE_DIR=\"$EG/share/git-core/templates\" GIT_CONFIG_NOSYSTEM=1"
  for f in .zshenv .zshrc .bashrc .bash_profile .profile; do echo "$RC" >> "$HOME/$f"; done
fi
true
