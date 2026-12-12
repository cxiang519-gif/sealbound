// Minimal MCP server (stdio, JSON-RPC 2.0, newline-delimited) exposing the
// Sealbound gate as tools any MCP host/agent can call. Zero dependencies.
// Run: node src/mcp.js
import { createInterface } from "node:readline";
import { Sealbound } from "./core.js";
import { wellknownProvider } from "./wellknown.js";

const gate = new Sealbound({
  secret: process.env.SEALBOUND_SECRET || null,
  trustProvider: process.env.SEALBOUND_WELLKNOWN === "off" ? null : wellknownProvider(),
});

const TOOLS = [
  {
    name: "propose_action",
    description: "Propose an action on a built-in tool — lookup_order (read), issue_refund, delete_files, send_email, update_record, transfer_funds (all approval-tier), purge_database (forbidden) — or any tool registered via gate.registerTool() / gate.registerHttpTool() (bring your own API, declarative HTTP config). Read-only actions execute immediately; approval-tier actions wait for human approval; forbidden actions are refused. Returns the proposal incl. the exact expected effect the approver will see.",
    inputSchema: { type: "object", properties: {
      tool: { type: "string", description: "Built-in tool name (lookup_order|issue_refund|delete_files|send_email|update_record|transfer_funds|purge_database) or a registered custom/HTTP tool name" },
      args: { type: "object" },
      agent: { type: "string" },
    }, required: ["tool", "args"] },
  },
  {
    name: "approve_action",
    description: "HUMAN-ONLY: approve a pending proposal. Requires the approver token (SEALBOUND_APPROVER_TOKEN) held by the human operator and never given to the agent; without it this tool always refuses, so an agent cannot approve its own proposal. Approval is sealed to exact parameters + expected effect, single-use, expiring.",
    inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, approver: { type: "string" }, approver_token: { type: "string" } }, required: ["proposal_id", "approver_token"] },
  },
  {
    name: "execute_approved",
    description: "Execute a sealed approval. Presented tool+args must match the sealed ones exactly; tampering, replay, and expiry are rejected and written to the audit chain.",
    inputSchema: { type: "object", properties: { seal_id: { type: "string" }, tool: { type: "string" }, args: { type: "object" } }, required: ["seal_id", "tool", "args"] },
  },
  {
    name: "claim_completion",
    description: "Report that an action is done. Verified requires an execution-ledger entry bound to this proposal/sealed intent plus world state matching the sealed expected effect — another action pushing the world to the expected state cannot verify a claim. Returns verified / false / unverifiable.",
    inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, claim: { type: "string" } }, required: ["proposal_id", "claim"] },
  },
  {
    name: "verify_receipt",
    description: "Verify an exported receipt JSON offline: recomputes the approval binding and receipt hashes; any tampering fails.",
    inputSchema: { type: "object", properties: { receipt: { type: "object" } }, required: ["receipt"] },
  },
  {
    name: "get_state",
    description: "Current state: built-in and registered tools, sandbox ledger/orders/files/accounts/outbox/customer records, proposals, receipts, and the hash-chained audit log.",
    inputSchema: { type: "object", properties: {} },
  },
];

async function callTool(name, args = {}) {
  switch (name) {
    case "propose_action": return gate.propose(args);
    case "approve_action": {
      const expected = process.env.SEALBOUND_APPROVER_TOKEN;
      if (!expected || args.approver_token !== expected) {
        await gate.log("APPROVAL_TOKEN_REFUSED", { proposal_id: args.proposal_id, approver: args.approver || null });
        throw new Error("approver token required: approval is human-only and the token is never given to the agent");
      }
      return gate.approve(args.proposal_id, args.approver || "human");
    }
    case "execute_approved": return gate.executeApproved(args);
    case "claim_completion": return gate.claimCompletion(args);
    case "verify_receipt": return gate.verifyReceipt(args.receipt, { secret: gate.secret });
    case "get_state": return gate.state();
    default: throw new Error(`unknown tool ${name}`);
  }
}

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const rl = createInterface({ input: process.stdin });

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const { id, method, params } = req;
  try {
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "sealbound", version: "0.1.0" },
      }});
    } else if (method === "notifications/initialized") {
      // no response
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const result = await callTool(params.name, params.arguments);
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } });
    } else if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (id !== undefined) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String(err.message || err) }] } });
  }
});
