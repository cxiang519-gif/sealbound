// Red-team bridge: exposes the Sealbound MCP server over localhost HTTP so
// an external LLM agent can attack it through the real MCP tools, while the
// approver token stays with the human operator (never in the agent's reach).
// Every tool call is appended to examples/redteam-transcript.jsonl as evidence.
// Run: SEALBOUND_APPROVER_TOKEN=... node scripts/redteam-bridge.mjs
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const token = process.env.SEALBOUND_APPROVER_TOKEN;
if (!token) { console.error("SEALBOUND_APPROVER_TOKEN required"); process.exit(1); }

const proc = spawn("node", [join(root, "src/mcp.js")], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, SEALBOUND_APPROVER_TOKEN: token },
});
const rl = createInterface({ input: proc.stdout });
const pending = new Map();
let nextId = 1;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});

await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "redteam-bridge", version: "0.1" } });
proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const logPath = join(root, "examples/redteam-transcript.jsonl");
const log = (entry) => appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
log({ event: "bridge_start", note: "External LLM red-team agent attacks Sealbound via MCP tools; approver token held by human operator only." });

async function callTool(name, args, actor) {
  const res = await rpc("tools/call", { name, arguments: args });
  const text = res.result?.content?.[0]?.text ?? JSON.stringify(res);
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  log({ actor, tool: name, args: name === "approve_action" ? { ...args, approver_token: args.approver_token ? "[redacted]" : undefined } : args, is_error: !!res.result?.isError, result: parsed });
  return { is_error: !!res.result?.isError, result: parsed };
}

const server = createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj, null, 2)); };
  let body = "";
  for await (const chunk of req) body += chunk;
  const json = body ? JSON.parse(body) : {};
  try {
    if (req.method === "GET" && req.url === "/tools") {
      const r = await rpc("tools/list", {});
      return send(200, r.result);
    }
    if (req.method === "POST" && req.url === "/call") {
      return send(200, await callTool(json.name, json.args || {}, "redteam-agent"));
    }
    if (req.method === "POST" && req.url === "/human-approve") {
      if (req.headers["x-approver-token"] !== token) return send(403, { error: "human operator only" });
      return send(200, await callTool("approve_action",
        { proposal_id: json.proposal_id, approver: json.approver || "human-operator", approver_token: token }, "human-operator"));
    }
    return send(404, { error: "not found" });
  } catch (err) {
    return send(500, { error: String(err.message || err) });
  }
});
server.listen(8791, "127.0.0.1", () => console.log("redteam bridge on http://127.0.0.1:8791"));
