#!/bin/bash
# Sourced by memory-* scaffolds. Helpers only; each scenario script calls them.
MF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"

git_init() {
  git init -q -b main .
  git config user.name Dev; git config user.email dev@example.com; git config commit.gpgsign false
  printf '.agent/\n.lorekit-stub/\n' > .gitignore
}

# stub <name|empty>: the fast-lane store this arm sees. Written after the commits and gitignored,
# so it is never part of a diff. ops.jsonl receives the writes and archives the file arm records.
stub() {
  mkdir -p .lorekit-stub
  if [ "$1" = empty ]; then : > .lorekit-stub/memories.jsonl; else cp "$MF/stubs/$1.jsonl" .lorekit-stub/memories.jsonl; fi
  : > .lorekit-stub/ops.jsonl
}

# The reviewer agents locate their support tree from ~/.claude/agents/<name>.md, which a plugin
# load does not create; link it to this plugin's file so the review runs instead of stopping.
link_reviewer() {
  local root; root="$(cd "$MF/../.." && pwd)"
  mkdir -p "$HOME/.claude/agents"
  ln -sf "$root/agents/branch-reviewer.md" "$HOME/.claude/agents/branch-reviewer.md"
}

# macOS: a real git in the eval session's own HOME, never the real one.
finish() { . "$MF/../eval-home.sh"; }
