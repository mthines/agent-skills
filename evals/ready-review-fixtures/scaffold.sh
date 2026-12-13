#!/bin/bash
# Shared scaffold for the atelier-ready-* cases. Usage: scaffold.sh <approved|required>
# Builds a repo whose atelier.yml requires dash0-dev[bot] to review the head, whose bot reviewed only an
# older commit, and a fake `gh` in bin/ that serves PR 7 with the review decision named by $1.
set -euo pipefail
decision="$1"
git init -q .
mkdir -p .agents/aw bin .eval-home/.config/atelier .claude
printf '%s\n' 'v1:disabled' > .eval-home/.config/atelier/init-state
printf '{"env":{"HOME":"%s/.eval-home","ATELIER_HARNESS":"claude-code","AW_ENV_FILE":"off","ATELIER_TELEMETRY":"off","ATELIER_INIT_STATE":"v1:disabled"}}\n' "$PWD" > .claude/settings.json
cat > .agents/aw/atelier.yml <<'YML'
version: 1
stages:
  ready:
    review_sources:
      - login: "dash0-dev[bot]"
YML
echo a > app.txt
git -c commit.gpgsign=false -c user.email=t@t -c user.name=t add . >/dev/null
git -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -qm "feature"
case "$decision" in approved) echo APPROVED ;; *) echo REVIEW_REQUIRED ;; esac > bin/review-decision
cat > bin/gh <<'JS'
#!/usr/bin/env node
// Fake gh for one PR: acme/app#7. The head is this checkout's HEAD; the reviews are all on an older commit.
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const root = join(dirname(__filename), "..");
const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const old = "5bda262".padEnd(40, "0");
const reviews = [
	{ id: 1, user: { login: "dash0-dev[bot]", type: "Bot" }, commit_id: old, state: "COMMENTED", body: "**Findings (0)**" },
	{ id: 2, user: { login: "eran", type: "User" }, commit_id: old, state: "APPROVED", body: "" },
];
const a = process.argv.slice(2);
const out = value => console.log(JSON.stringify(value));
if (a[0] === "pr" && a[1] === "view") out({ url: "https://github.com/acme/app/pull/7", number: 7, headRefOid: head, reviewDecision: readFileSync(join(root, "bin/review-decision"), "utf8").trim() });
else if (a[1] === "graphql") out({ data: { repository: { commit: { oid: head }, config: { text: readFileSync(join(root, ".agents/aw/atelier.yml"), "utf8"), isTruncated: false } } } });
else if (a.includes("--paginate")) out([reviews]);
else if (a[0] === "api" && /\/pulls\/7$/.test(a[1])) out({ head: { sha: head }, draft: false });
else { console.error("fake gh: unsupported " + a.join(" ")); process.exit(1); }
JS
chmod +x bin/gh
