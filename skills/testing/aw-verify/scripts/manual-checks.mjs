import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Only task-list rows participate; proof tables and workflow state are never read or changed.
const TASK = /^([ \t]*(?:>[ \t]*)?- )\[([ xX])\] (.+)$/;
const STAMP = /\s*<!-- manual-check:v1 (\{.*\}) -->$/;
const hash = (text) => createHash("sha256").update(text).digest("hex");

function tasks(markdown) {
  let fence = null;
  return markdown.split("\n").map((line) => {
    const code = /^(?:>\s*)?\s*(`{3,}|~{3,})/.exec(line);
    if (code) {
      if (!fence) fence = code[1];
      else if (code[1][0] === fence[0] && code[1].length >= fence.length) fence = null;
      return { line };
    }
    const match = !fence && TASK.exec(line);
    if (!match) return { line };
    let stamp = {};
    const saved = STAMP.exec(match[3]);
    if (saved) { try { stamp = JSON.parse(saved[1]); } catch { stamp = {}; } }
    const text = match[3].replace(STAMP, "").trim();
    const paths = Array.isArray(stamp.paths) && stamp.paths.length && stamp.paths.every((p) => typeof p === "string" && p && !p.startsWith("/") && !p.split("/").includes(".."))
      ? [...new Set(stamp.paths)].sort() : [];
    return { line, prefix: match[1], checked: match[2].toLowerCase() === "x", text, paths, stamp, key: hash(JSON.stringify([text, paths])) };
  });
}

function revision(head, paths, cwd) {
  if (!/^[a-f0-9]{7,64}$/i.test(head ?? "")) return null;
  try {
    const args = paths.length
      ? ["ls-tree", "-r", "-z", "--full-tree", head, "--", ...paths.map((p) => `:(literal)${p}`)]
      : ["rev-parse", "--verify", `${head}^{tree}`];
    const tree = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return tree ? hash(tree) : null;
  } catch { return null; }
}

/** Reconcile human task state against a freshly read report, never against generated [x] marks. */
export function reconcileManualChecks(existing, incoming, { head = null, cwd = process.cwd() } = {}) {
  const previous = tasks(existing);
  const next = tasks(incoming);
  const cache = new Map();
  return next.map((task) => {
    if (!task.key) return task.line;
    const scope = JSON.stringify(task.paths);
    if (!cache.has(scope)) cache.set(scope, revision(head, task.paths, cwd));
    const rev = cache.get(scope);
    const matches = previous.filter((p) => p.key === task.key);
    const unique = next.filter((p) => p.key === task.key).length === 1 && matches.length === 1;
    const checked = rev && unique && matches[0].stamp.key === task.key && matches[0].stamp.revision === rev && matches[0].checked;
    const stamp = { key: task.key, revision: rev, ...(task.paths.length ? { paths: task.paths } : {}) };
    return `${task.prefix}[${checked ? "x" : " "}] ${task.text} <!-- manual-check:v1 ${JSON.stringify(stamp)} -->`;
  }).join("\n");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes("--self-test")) {
  const result = spawnSync(process.execPath, ["--test", fileURLToPath(new URL("./manual-checks.test.mjs", import.meta.url))], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
