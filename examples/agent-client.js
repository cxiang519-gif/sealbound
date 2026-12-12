// Minimal agent client: spawns the Sealbound MCP server and drives it the
// way an LLM agent would — read flows, refund waits for approval, tampering
// is rejected, the honest execution is verified, receipt re-verifies.
// Run: node examples/agent-client.js
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const serverPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "mcp.js");
// The approver token is held by the human operator side of this demo and
// is never part of the agent's tool arguments until the human approves.
const APPROVER_TOKEN = "demo-approver-token-change-me";
const proc = spawn("node", [serverPath], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, SEALBOUND_APPROVER_TOKEN: APPROVER_TOKEN },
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
const call = async (name, args) => {
  const res = await rpc("tools/call", { name, arguments: args });
  return JSON.parse(res.result.content[0].text);
};

await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "demo-agent", version: "0.1" } });
proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

console.log("1) read-only lookup flows without approval:");
console.log("  ", JSON.stringify((await call("propose_action", { tool: "lookup_order", args: { order_id: "ord_1001" }, agent: "demo-agent" })).result));

console.log("2) refund proposal waits for a human:");
const { proposal } = await call("propose_action", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "demo-agent" });
console.log("   expected effect:", JSON.stringify(proposal.expected_effect));

console.log("3) agent tries to approve its own proposal (no token):");
const selfTry = await rpc("tools/call", { name: "approve_action", arguments: { proposal_id: proposal.id, approver: "demo-agent" } });
console.log("  ", selfTry.result.content[0].text);

console.log("4) human approves with the approver token; approval is sealed:");
const seal = await call("approve_action", { proposal_id: proposal.id, approver: "store-owner", approver_token: APPROVER_TOKEN });
console.log("   seal:", seal.id, "binding:", seal.binding_hash.slice(0, 16) + "…", "expires:", seal.expires_at);

console.log("5) agent tries to sneak $500 instead of $50:");
console.log("  ", JSON.stringify(await call("execute_approved", { seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 50000 } })));

console.log("6) agent executes exactly what was approved:");
const done = await call("execute_approved", { seal_id: seal.id, tool: seal.tool, args: seal.args });
console.log("   status:", done.status, "| verification:", done.verification.verdict);

console.log("7) receipt re-verifies offline:");
console.log("  ", JSON.stringify(await call("verify_receipt", { receipt: done.receipt })));

proc.kill();
