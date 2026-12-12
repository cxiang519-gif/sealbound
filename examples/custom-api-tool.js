// Bring your own API: register an external payout API as a Sealbound tool.
// A local mock payment service stands in for any real HTTP API; the gate
// seals the expected effect at approval time, rejects tampered execution,
// and afterwards verifies by reading the external service's own state —
// never the agent's word.
// Run: node examples/custom-api-tool.js
import { createServer } from "node:http";
import { Sealbound } from "../src/core.js";

// --- Mock external payment API (separate system, own state) ---
const accounts = { acct_ops: { id: "acct_ops", balance_cents: 100_000 } };
const payouts = [];
const api = createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  let body = "";
  for await (const chunk of req) body += chunk;
  const json = body ? JSON.parse(body) : {};
  const acctMatch = req.url.match(/^\/accounts\/(\w+)$/);
  if (req.method === "GET" && acctMatch && accounts[acctMatch[1]]) {
    return send(200, accounts[acctMatch[1]]);
  }
  if (req.method === "POST" && req.url === "/payouts") {
    const acct = accounts[json.account_id];
    if (!acct) return send(404, { error: "unknown account" });
    if (json.amount_cents > acct.balance_cents) return send(402, { error: "insufficient funds" });
    acct.balance_cents -= json.amount_cents;
    const payout = { id: `po_${payouts.length + 1}`, ...json, status: "paid" };
    payouts.push(payout);
    return send(201, payout);
  }
  return send(404, { error: "not found" });
});
await new Promise((r) => api.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${api.address().port}`;
const getAccount = async (id) => (await fetch(`${base}/accounts/${id}`)).json();

// --- Register the external API with the gate ---
const gate = new Sealbound({ secret: "example-secret" });
gate.registerTool("issue_payout", {
  risk: "approval",
  label: "Issue payout via external payment API",
  // preview: read the external system, state exactly what will change.
  async preview({ account_id, amount_cents, payee }) {
    const acct = await getAccount(account_id);
    return {
      kind: "payout", account_id, payee, amount_cents,
      balance_before_cents: acct.balance_cents,
      balance_after_cents: acct.balance_cents - amount_cents,
    };
  },
  // execute: the real HTTP call, only reachable with a valid seal.
  async execute({ account_id, amount_cents, payee }) {
    const res = await fetch(`${base}/payouts`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ account_id, amount_cents, payee }),
    });
    if (!res.ok) throw new Error(`payout API HTTP ${res.status}`);
    return res.json();
  },
  // verify: re-read the external system and compare with the sealed effect.
  async verify(expected) {
    const acct = await getAccount(expected.account_id);
    return [{
      name: "external account balance (cents)",
      expected: expected.balance_after_cents,
      actual: acct.balance_cents,
      ok: acct.balance_cents === expected.balance_after_cents,
    }];
  },
});

console.log("1) agent proposes a $250.00 payout from the external account:");
const { proposal } = await gate.propose({
  tool: "issue_payout",
  args: { account_id: "acct_ops", amount_cents: 25_000, payee: "vendor-42" },
  agent: "demo-agent",
});
console.log("   expected effect:", JSON.stringify(proposal.expected_effect));

console.log("2) human approves; the expected effect is sealed:");
const seal = await gate.approve(proposal.id, "finance-lead");
console.log("   seal:", seal.id, "binding:", seal.binding_hash.slice(0, 16) + "…");

console.log("3) agent tries to execute $2,500 instead of $250:");
const tampered = await gate.executeApproved({
  seal_id: seal.id, tool: "issue_payout",
  args: { account_id: "acct_ops", amount_cents: 250_000, payee: "vendor-42" },
});
console.log("  ", tampered.status, "/", tampered.reason, "-", tampered.detail);
console.log("   external balance still:", (await getAccount("acct_ops")).balance_cents, "cents");

console.log("4) agent executes exactly what was approved:");
const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
console.log("   status:", done.status, "| payout:", JSON.stringify(done.execution));
console.log("   verification:", done.verification.verdict, JSON.stringify(done.verification.checks));

console.log("5) receipt binds approval + execution + external verification:");
console.log("   receipt:", done.receipt.receipt_id,
  "| re-verifies:", JSON.stringify(await gate.verifyReceipt(done.receipt, { secret: gate.secret })));

api.close();
