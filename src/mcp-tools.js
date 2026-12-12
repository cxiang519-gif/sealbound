// Shared MCP tool table + JSON-RPC dispatch over one Sealbound gate.
// Used by both transports so they can never drift apart:
//   - src/mcp.js    stdio (local host process)
//   - src/worker.js POST /mcp (remote, streamable-HTTP style JSON-RPC)
//   - src/server.js POST /mcp (local demo server)
//
// Approver authentication: approve_action is human-only. When an
// approverToken is configured it must be presented (x-approver-token
// header on HTTP, or the approver_token argument) — the token is held by
// the operator and never given to the agent. When no token is configured
// the caller decides the posture via demoMode: the public remote demo
// passes demoMode=true (approval unauthenticated inside the visitor's own
// cookie/session-isolated sandbox, disclosed in the result, matching the
// HTTP API demo posture); stdio passes demoMode=false, so without a token
// approve_action always refuses.

export const MCP_TOOLS = [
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
    description: "HUMAN-ONLY: approve a pending proposal. When an approver token is configured (SEALBOUND_APPROVER_TOKEN, held by the human operator and never given to the agent) it must be presented as the x-approver-token header (remote HTTP) or the approver_token argument; without it the tool refuses, so an agent cannot approve its own proposal. On the public remote demo (no token configured) approval is unauthenticated inside your own isolated sandbox and the result says so. Approval is sealed to exact parameters + expected effect, single-use, expiring.",
    inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, approver: { type: "string" }, approver_token: { type: "string" } }, required: ["proposal_id"] },
  },
  {
    name: "execute_approved",
    description: "Execute a sealed approval. Presented tool+args must match the sealed ones exactly; tampering, replay, expiry, and a moved precondition (stale_precondition) are rejected and written to the audit chain.",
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

function mcpTokenMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < presented.length; i++) diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export const MCP_DEMO_NOTE =
  "demo mode: approval unauthenticated in demo (your session-isolated sandbox); set SEALBOUND_APPROVER_TOKEN in production";

// One tool dispatcher bound to a gate. `headers` is a plain object with
// lowercase names (HTTP transports); stdio passes none.
export function createMcpTools(gate, { approverToken = null, demoMode = false } = {}) {
  async function callTool(name, args = {}, headers = {}) {
    switch (name) {
      case "propose_action":
        // Field whitelist: no smuggling internal options (forged trust signal).
        return gate.propose({ tool: args.tool, args: args.args, agent: args.agent, ttl_seconds: args.ttl_seconds });
      case "approve_action": {
        if (approverToken) {
          const presented = headers["x-approver-token"] ?? args.approver_token;
          if (!mcpTokenMatches(presented, approverToken)) {
            await gate.log("APPROVAL_TOKEN_REFUSED", { proposal_id: args.proposal_id ?? null, approver: args.approver || null, via: "mcp" });
            throw new Error("approver token required: approval is human-only and the token is never given to the agent");
          }
          const seal = await gate.approve(args.proposal_id, args.approver || "human");
          const { executing, ...pub } = seal;
          return pub;
        }
        if (!demoMode) {
          await gate.log("APPROVAL_TOKEN_REFUSED", { proposal_id: args.proposal_id ?? null, approver: args.approver || null, via: "mcp" });
          throw new Error("approver token required: approval is human-only and the token is never given to the agent");
        }
        const seal = await gate.approve(args.proposal_id, args.approver || "human");
        const { executing, ...pub } = seal;
        return { ...pub, demo_mode: true, warning: MCP_DEMO_NOTE };
      }
      case "execute_approved": return gate.executeApproved({ seal_id: args.seal_id, tool: args.tool, args: args.args });
      case "claim_completion": return gate.claimCompletion({ proposal_id: args.proposal_id, claim: args.claim });
      case "verify_receipt": return gate.verifyReceipt(args.receipt, { secret: gate.secret });
      case "get_state": return gate.state();
      default: throw new Error(`unknown tool ${name}`);
    }
  }
  return { tools: MCP_TOOLS, callTool };
}

// JSON-RPC 2.0 dispatch for one request object. Returns the response
// object, or null for notifications (no response owed). Tool failures are
// MCP-style isError results, not JSON-RPC errors, matching stdio behaviour.
export async function handleMcpRequest(gate, req, { approverToken = null, demoMode = false, headers = {} } = {}) {
  const { id, method, params } = req ?? {};
  const isNotification = id === undefined || id === null;
  try {
    if (method === "initialize") {
      return { jsonrpc: "2.0", id, result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sealbound", version: "0.1.0" },
        instructions: "Sealbound gates agent actions: propose_action, then a human approve_action (token-gated when configured), execute_approved with exactly the sealed parameters, claim_completion verified against world state. Tampering, replay, and false claims are rejected and audited.",
      }};
    }
    if (typeof method === "string" && method.startsWith("notifications/")) return null;
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }
    if (method === "tools/call") {
      const { callTool } = createMcpTools(gate, { approverToken, demoMode });
      const result = await callTool(params?.name, params?.arguments ?? {}, headers);
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (isNotification) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
  } catch (err) {
    if (isNotification) return null;
    return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String(err.message || err) }] } };
  }
}
