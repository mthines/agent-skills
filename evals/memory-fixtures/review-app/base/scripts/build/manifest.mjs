/** Names of the entries to bundle, in manifest order. */
export function listEntries(manifest) {
  return manifest.entries.map((e) => e.name);
}
