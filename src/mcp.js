// Minimal MCP server (stdio, JSON-RPC 2.0, newline-delimited) exposing the
// Sealbound gate as tools any MCP host/agent can call. Zero dependencies.
// Tool table + dispatch live in src/mcp-tools.js, shared with the remote
// POST /mcp endpoint (src/worker.js) so the two transports cannot drift.
// Run: node src/mcp.js
// Approval here always requires SEALBOUND_APPROVER_TOKEN: demoMode is off,
// so without the token approve_action refuses every call.
import { createInterface } from "node:readline";
import { Sealbound } from "./core.js";
import { wellknownProvider } from "./wellknown.js";
import { handleMcpRequest } from "./mcp-tools.js";

const gate = new Sealbound({
  secret: process.env.SEALBOUND_SECRET || null,
  trustProvider: process.env.SEALBOUND_WELLKNOWN === "off" ? null : wellknownProvider(),
});
const approverToken = process.env.SEALBOUND_APPROVER_TOKEN || null;

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const rl = createInterface({ input: process.stdin });

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const res = await handleMcpRequest(gate, req, { approverToken, demoMode: false });
  if (res) send(res);
});
