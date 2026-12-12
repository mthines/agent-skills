// `node server.mjs` serves the app on :3000.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

createServer((req, res) => res.writeHead(200, { "content-type": "text/html" }).end(readFileSync("public/index.html"))).listen(3000);
