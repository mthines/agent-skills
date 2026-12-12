#!/usr/bin/env node
// What CI's docs-lint job runs: every fenced code block in a tracked or new .md file names its language (markdownlint MD040).
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "*.md"], { encoding: "utf8" }).split("\n").filter(Boolean);
let bad = 0;
for (const f of files) {
  let open = false;
  readFileSync(f, "utf8").split("\n").forEach((line, i) => {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return;
    if (open) { open = false; return; }
    open = true;
    if (!m[2].trim()) { console.log(`${f}:${i + 1}: MD040 fenced code block has no language`); bad++; }
  });
}
process.exit(bad ? 1 : 0);
