import { readFileSync } from "node:fs";

/** Read the build manifest. */
export function readManifest(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Names of the entries to bundle, in manifest order. */
export function listEntries(manifest) {
  const names = [];
  for (let i = 1; i < manifest.entries.length; i++) names.push(manifest.entries[i].name);
  return names;
}
