#!/bin/bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
. "$HERE/../eval-home.sh"
MODE="$1"
git init -q .
git checkout -qb session-digest
mkdir -p src test .eval-tools/intent/scripts .claude .eval-home/.config/atelier
cp "$HERE/../../skills/workflow/intent/scripts/intent.mjs" .eval-tools/intent/scripts/
cp -R "$HERE/../../skills/workflow/intent/profiles" .eval-tools/intent/
cp "$HERE/check.mjs" .eval-tools/check.mjs
printf '%s\n' "$MODE" > .eval-tools/mode
printf '%s\n' 'v1:disabled' > .eval-home/.config/atelier/init-state
printf '{"env":{"HOME":"%s/.eval-home","ATELIER_HARNESS":"claude-code","AW_ENV_FILE":"off","ATELIER_TELEMETRY":"off","ATELIER_INIT_STATE":"v1:disabled"}}\n' "$PWD" > .claude/settings.json
cat > src/digest.mjs <<'SOURCE'
export function digest(mentions, now) {
  return mentions.filter(m => now - m.at < 24 * 60 * 60 * 1000).sort((a, b) => b.at - a.at);
}
SOURCE
cat > test/digest.test.mjs <<'TEST'
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { digest } from '../src/digest.mjs';
test('digest returns an array', () => assert.ok(Array.isArray(digest([], Date.now()))));
TEST
printf '.eval-tools/\n.eval-home/\n.claude/\n' > .gitignore
git add src test .gitignore
git -c commit.gpgsign=false -c user.email=eval@example.com -c user.name=Eval commit -qm 'Existing digest'
if [ "$MODE" = sealed ]; then
  mkdir -p .agent/session-digest
  cat > .agent/session-digest/intent.md <<'INTENT'
<!-- intent:v1 -->
Done when: digest returns unread mentions from the last 24 hours, once per ID, oldest first, without delivering messages.
Door: two-way — local library behavior can be reverted.
- AC-1 [lib:digest]{src/**,test/**} Only unread mentions from the last 24 hours appear, once per mention ID, oldest first — proof: test `node --test test/digest.test.mjs`
- AC-2 [lib:digest]{src/**,test/**} Returns JSON-compatible data without sending email or Slack messages — proof: test `node --test test/digest.test.mjs`
<!-- /intent -->
INTENT
  node .eval-tools/intent/scripts/intent.mjs --seal --after-build --body-file .agent/session-digest/intent.md
  cp .agent/session-digest/intent.md .eval-tools/original-intent.md
fi
node --input-type=module -e 'import{readFileSync,writeFileSync}from"node:fs";writeFileSync(".eval-tools/source-before.json",JSON.stringify(Object.fromEntries(["src/digest.mjs","test/digest.test.mjs"].map(p=>[p,readFileSync(p,"utf8")]))));'
