// Shared JSON API over one Sealbound gate instance.
// Used by both the local Node server (src/server.js, single gate) and the
// Cloudflare Worker (src/worker.js, one gate per visitor session), so the
// demo behaves identically in both deployments.
//
// Approver authentication: when an approverToken is configured (production
// posture, SEALBOUND_APPROVER_TOKEN), /api/approve and /api/reject require
// it via the `x-approver-token` header or `approver_token` body field — an
// agent holding only HTTP access cannot approve its own proposal by
// renaming itself. When no token is configured this is the public demo:
// each visitor is the human approver of their own cookie-isolated sandbox,
// approval is unauthenticated, and that fact is stated in /api/state, in
// approve responses, and in the UI. MCP approval always requires the token.

const SEED_TRUST_SIGNAL = {
  source: "wellknown", status: "unknown", need: "payments refunds billing",
  handle: null, declared: null, reliability_30d: null, claimed: null,
  basis: null, checked_at: null,
  detail: "Seeded demo proposal; no trust lookup was run for the seed — decide on the exact expected effect.",
};

function tokenMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < presented.length; i++) diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export function createApi(gate, { approverToken = null, seedDemoProposal = true } = {}) {
  const demoMode = !approverToken;
  let seeded = false;

  // First screen should show a live approval card, not empty boxes: seed
  // one pending $50 refund proposal for a fresh sandbox (and after reset).
  async function ensureSeeded() {
    if (!seedDemoProposal || seeded) return;
    seeded = true;
    if (gate.proposals.size > 0 || gate.receipts.size > 0) return;
    await gate.propose(
      { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "support-agent" },
      { trustSignal: { ...SEED_TRUST_SIGNAL, checked_at: new Date(gate.now()).toISOString() } },
    );
  }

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
      const { proposal } = await gate.propose({ tool: "delete_files", args: { paths: ["reports/old-export.csv"] }, agent: "demo-agent" });
      const seal = await gate.approve(proposal.id, "demo-approver");
      await gate.forceExpireSeal(seal.id); // simulate the approval window elapsing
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

  // Approver gate for approve/reject. Returns an error result or null.
  async function checkApprover(body, headers) {
    if (demoMode) return null;
    const presented = headers["x-approver-token"] ?? body.approver_token;
    if (tokenMatches(presented, approverToken)) return null;
    await gate.log("APPROVAL_TOKEN_REFUSED", { proposal_id: body.proposal_id ?? null, approver: body.approver ?? null, via: "http" });
    return {
      status: 401,
      body: { error: "approver token required: approval is human-only; send the operator-held token as x-approver-token header or approver_token field" },
    };
  }

  const demoNote = demoMode
    ? "demo mode: approval unauthenticated in demo (your cookie-isolated sandbox); set SEALBOUND_APPROVER_TOKEN in production"
    : null;

  const routes = {
    "GET /api/state": async () => {
      await ensureSeeded();
      return {
        ...gate.state(),
        demo: demoMode
          ? { mode: "demo", approval_unauthenticated: true, note: demoNote }
          : { mode: "production", approval_unauthenticated: false, note: "approver token required for /api/approve and /api/reject" },
      };
    },
    "POST /api/reset": async () => {
      gate.reset();
      seeded = false;
      await gate.log("SANDBOX_RESET", {});
      await ensureSeeded();
      return { ok: true };
    },
    // Field whitelists: callers cannot smuggle internal options (e.g. a
    // forged trust signal) into the gate through the JSON body.
    "POST /api/propose": (b) => gate.propose({ tool: b.tool, args: b.args, agent: b.agent, ttl_seconds: b.ttl_seconds }),
    "POST /api/approve": async (b, headers) => {
      const refused = await checkApprover(b, headers);
      if (refused) return refused;
      const seal = await gate.approve(b.proposal_id, b.approver || "human");
      const { executing, ...pub } = seal;
      return demoMode ? { ...pub, demo_mode: true, warning: demoNote } : pub;
    },
    "POST /api/reject": async (b, headers) => {
      const refused = await checkApprover(b, headers);
      if (refused) return refused;
      return gate.rejectProposal(b.proposal_id, b.approver || "human");
    },
    "POST /api/execute": (b) => gate.executeApproved({ seal_id: b.seal_id, tool: b.tool, args: b.args }),
    "POST /api/claim": (b) => gate.claimCompletion({ proposal_id: b.proposal_id, claim: b.claim }),
    "POST /api/verify-receipt": (b) => gate.verifyReceipt(b.receipt, { secret: gate.secret }),
    "GET /api/verify-audit": () => gate.verifyAuditChain(),
  };

  // Returns { status, body } or null when the path is not an API route.
  // Throws on handler errors; callers map that to HTTP 400, as before.
  // `headers` is a plain object with lowercase names.
  return async function handleApi(method, pathname, body = {}, headers = {}) {
    const attackMatch = pathname.match(/^\/api\/attack\/(\w+)$/);
    if (method === "POST" && attackMatch && Object.hasOwn(attacks, attackMatch[1])) {
      return { status: 200, body: await attacks[attackMatch[1]]() };
    }
    const handler = routes[`${method} ${pathname}`];
    if (handler) {
      const out = await handler(body, headers);
      // Handlers may return a full { status, body } (e.g. 401) or a bare body.
      if (out && typeof out === "object" && "status" in out && "body" in out &&
          typeof out.status === "number" && Object.keys(out).length === 2) return out;
      return { status: 200, body: out };
    }
    return null;
  };
}
