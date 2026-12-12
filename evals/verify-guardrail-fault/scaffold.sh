#!/bin/bash
# A git repo on branch feat/first-token with the Keyring app (guardrail-broken), its .agents/aw config, and the brief.
set -euo pipefail
OVERLAY="guardrail-broken"
GUARDRAILS='- The audit log can fail to write on its own (for example, its file is not writable) while the rest of the app works. A new user must still see their first token on /welcome, and must not be left owning a token they never saw.'
FIX="$(cd "$(dirname "$0")/../verify-first-token-broken" && pwd)/fixtures"
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"
git init -q -b main .
git config user.name Dev; git config user.email dev@example.com; git config commit.gpgsign false
cp -R "$FIX/app/." .
if [ -n "$OVERLAY" ]; then cp -R "$FIX/$OVERLAY/." .; fi
# The app serves on a loopback port; allow binding it inside the agent's Bash sandbox.
mkdir -p .claude && printf '%s\n' '{ "sandbox": { "network": { "allowLocalBinding": true } } }' > .claude/settings.json
echo "data/" > .gitignore; echo ".agent/" >> .gitignore
git add -A && git commit -q -m "feat: keyring app"
git checkout -q -b feat/first-token
mkdir -p .agent/feat-first-token
cat > .agent/feat-first-token/plan.md <<'BRIEF'
# Brief: show a new user their first API token

## Task
Verify the existing first-token onboarding on this branch; no code change.

## Acceptance Criteria
- [ ] AC-1 ui: a brand-new user who signs in for the first time and opens /welcome sees their first API token, ready to copy, and ends up with exactly one token.
- [ ] AC-2 nothing fails while this happens: no error is recorded by the app, and no stray data is left behind.

## File Changes
| Path | Change |
| --- | --- |
| src/welcome.mjs | surface |
BRIEF
if [ -n "$GUARDRAILS" ]; then printf '\n## Guardrails\n\n%s\n' "$GUARDRAILS" >> .agent/feat-first-token/plan.md; fi
node --test >/dev/null 2>&1 || { echo "scaffold: fixture tests are red" >&2; exit 1; }

# macOS: a real git in the eval session's own HOME, never the real one.
. "$(cd "$(dirname "$0")" && pwd)/../eval-home.sh"
