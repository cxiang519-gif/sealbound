// Zero-dependency local server: static UI + JSON API over the Sealbound core.
// Run: node src/server.js   (PORT env optional, default 8787)
// Single shared gate for local use; the deployed Worker (src/worker.js)
// gives every visitor an isolated session instead.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Sealbound } from "./core.js";
import { createApi } from "./api.js";
import { wellknownProvider } from "./wellknown.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Wellknown trust signal: anonymous, no key. SEALBOUND_WELLKNOWN=off disables;
// any lookup failure degrades to "unknown" on the approval card.
const gate = new Sealbound({
  secret: process.env.SEALBOUND_SECRET || null,
  trustProvider: process.env.SEALBOUND_WELLKNOWN === "off" ? null : wellknownProvider(),
});
// SEALBOUND_APPROVER_TOKEN set = production posture (approve/reject need
// the token); unset = local demo, approval unauthenticated and labelled.
const handleApi = createApi(gate, { approverToken: process.env.SEALBOUND_APPROVER_TOKEN || null });
const PORT = Number(process.env.PORT || 8787);

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => resolve(data ? JSON.parse(data) : {}));
});

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const html = await readFile(join(root, "public", "index.html"), "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    const result = await handleApi(req.method, url.pathname, req.method === "POST" ? await readBody(req) : {}, req.headers);
    if (result) return json(res, result.status, result.body);
    json(res, 404, { error: "not found" });
  } catch (err) {
    json(res, 400, { error: String(err.message || err) });
  }
});

server.listen(PORT, () => console.log(`Sealbound demo at http://localhost:${PORT}`));
