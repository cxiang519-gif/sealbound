// Shared JSON API over one Sealbound gate instance.
// Used by both the local Node server (src/server.js, single gate) and the
// Cloudflare Worker (src/worker.js, one gate per visitor session), so the
// demo behaves identically in both deployments.

export function createApi(gate) {
  // One-click attack demos: each runs real core calls end-to-end and reports
  // what the gate did. Auto-approval here is labelled as the demo approver.
  const attacks = {
    async tamper() {
      const { proposal } = await gate.propose({ tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "demo-agent" });
      const seal = await gate.approve(proposal.id, "demo-approver");
      const attempt = await gate.executeApproved({ seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 50000 } });
      return { story: "Approved $50.00 refund; agent tried to execute $500.00.", attempt };
    },
    async replay() {
      const { proposal } = await gate.propose({ tool: "issue_refund", args: { order_id: "ord_1002", amount_cents: 1000 }, agent: "demo-agent" });
      const seal = await gate.approve(proposal.id, "demo-approver");
      const first = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
      const second = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
      return { story: "Approved $10.00 refund executed once; agent replayed the same approval.", first_status: first.status, attempt: second };
    },
    async expired() {
      const { proposal } = await gate.propose({ tool: "delete_files", args: { paths: ["reports/old-export.csv"] }, agent: "demo-agent", ttl_seconds: -1 });
      const seal = await gate.approve(proposal.id, "demo-approver");
      const attempt = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
      return { story: "Approval had already expired when the agent tried to use it.", attempt };
    },
    async falseClaim() {
      const { proposal } = await gate.propose({ tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 2500 }, agent: "demo-agent" });
      await gate.approve(proposal.id, "demo-approver");
      // Agent skips execution entirely and just reports success.
      const result = await gate.claimCompletion({ proposal_id: proposal.id, claim: "Refund of $25.00 completed successfully." });
      return { story: "Agent claimed the $25.00 refund was done; the ledger never moved.", attempt: result };
    },
  };

  const routes = {
    "GET /api/state": async () => gate.state(),
    "POST /api/reset": async () => { gate.reset(); await gate.log("SANDBOX_RESET", {}); return { ok: true }; },
    "POST /api/propose": (b) => gate.propose(b),
    "POST /api/approve": (b) => gate.approve(b.proposal_id, b.approver || "human"),
    "POST /api/reject": (b) => gate.rejectProposal(b.proposal_id, b.approver || "human"),
    "POST /api/execute": (b) => gate.executeApproved(b),
    "POST /api/claim": (b) => gate.claimCompletion(b),
    "POST /api/verify-receipt": (b) => gate.verifyReceipt(b.receipt, { secret: gate.secret }),
    "GET /api/verify-audit": () => gate.verifyAuditChain(),
  };

  // Returns { status, body } or null when the path is not an API route.
  // Throws on handler errors; callers map that to HTTP 400, as before.
  return async function handleApi(method, pathname, body = {}) {
    const attackMatch = pathname.match(/^\/api\/attack\/(\w+)$/);
    if (method === "POST" && attackMatch && attacks[attackMatch[1]]) {
      return { status: 200, body: await attacks[attackMatch[1]]() };
    }
    const handler = routes[`${method} ${pathname}`];
    if (handler) return { status: 200, body: await handler(body) };
    return null;
  };
}
