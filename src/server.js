// Zero-dependency local server: static UI + JSON API + POST /mcp (remote
// MCP JSON-RPC, same shared tool table) over the Sealbound core.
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
import { handleMcpRequest, MCP_TOOLS, MCP_DEMO_NOTE } from "./mcp-tools.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Wellknown trust signal: anonymous, no key. SEALBOUND_WELLKNOWN=off disables;
// any lookup failure degrades to "unknown" on the approval card.
const gate = new Sealbound({
  secret: process.env.SEALBOUND_SECRET || null,
  trustProvider: process.env.SEALBOUND_WELLKNOWN === "off" ? null : wellknownProvider(),
});
// SEALBOUND_APPROVER_TOKEN set = production posture (approve/reject need
// the token); unset = local demo, approval unauthenticated and labelled.
const approverToken = process.env.SEALBOUND_APPROVER_TOKEN || null;
const handleApi = createApi(gate, { approverToken });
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
    if (url.pathname === "/mcp") {
      if (req.method === "GET") {
        return json(res, 200, {
          name: "sealbound",
          transport: "streamable-http (JSON-RPC 2.0 over POST, no server push)",
          endpoint: "POST /mcp",
          methods: ["initialize", "notifications/initialized", "tools/list", "tools/call", "ping"],
          tools: MCP_TOOLS.map((t) => t.name),
          approval: approverToken
            ? "approve_action requires the operator-held approver token (x-approver-token header or approver_token argument)."
            : MCP_DEMO_NOTE,
        });
      }
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed: POST JSON-RPC to /mcp" });
      const body = await readBody(req);
      const opts = { approverToken, demoMode: !approverToken, headers: req.headers };
      if (Array.isArray(body)) {
        const out = [];
        for (const r of body) {
          const one = await handleMcpRequest(gate, r, opts);
          if (one) out.push(one);
        }
        if (!out.length) { res.writeHead(202); return res.end(); }
        return json(res, 200, out);
      }
      const one = await handleMcpRequest(gate, body, opts);
      if (!one) { res.writeHead(202); return res.end(); }
      return json(res, 200, one);
    }
    const result = await handleApi(req.method, url.pathname, req.method === "POST" ? await readBody(req) : {}, req.headers);
    if (result) return json(res, result.status, result.body);
    json(res, 404, { error: "not found" });
  } catch (err) {
    json(res, 400, { error: String(err.message || err) });
  }
});

server.listen(PORT, () => console.log(`Sealbound demo at http://localhost:${PORT}`));
