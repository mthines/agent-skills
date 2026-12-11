// `node server.mjs` serves the app on :3000. The server remembers one subscription in memory.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

let subscribed = null;

createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/subscribe") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      subscribed = JSON.parse(body || "{}").email ?? null;
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ email: subscribed }));
    });
    return;
  }
  if (req.url === "/api/me") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ email: subscribed }));
  res.writeHead(200, { "content-type": "text/html" }).end(readFileSync("public/index.html"));
}).listen(3000);
