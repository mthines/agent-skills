// `node scripts/build/build.mjs manifest.json` prints the entries the bundler will build.
import { readManifest, listEntries } from "./manifest.mjs";

for (const name of listEntries(readManifest(process.argv[2]))) console.log(name);
