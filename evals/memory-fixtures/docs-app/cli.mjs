// `node cli.mjs [--dry-run] <dir>` deletes *.tmp files under <dir>; --dry-run prints what it would delete.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const dir = args.find((a) => !a.startsWith("--")) ?? ".";
for (const f of readdirSync(dir).filter((n) => n.endsWith(".tmp"))) {
  if (dry) console.log(`would delete ${join(dir, f)}`);
  else rmSync(join(dir, f));
}
