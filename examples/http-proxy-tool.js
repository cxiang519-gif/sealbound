// Declarative HTTP proxy: register external APIs with pure-JSON config —
// no hand-written preview/execute/verify functions. A local mock service
// (accounts + customers) stands in for any real HTTP API. The gate reads
// the API before approval (preview fields), seals the expected post-state
// computed from verify.expect, rejects tampered execution, then re-reads
// the API afterwards and compares — never the agent's word.
// Run: node examples/http-proxy-tool.js
import { createServer } from "node:http";
import { Sealbound } from "../src/core.js";

// --- Mock external API (separate system, own state) ---
const accounts = { acct_ops: { id: "acct_ops", balance_cents: 100_000 } };
const customers = { cust_ada: { id: "cust_ada", name: "Ada Lovelace", tier: "standard" } };
const api = createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  let body = "";
  for await (const chunk of req) body += chunk;
  const json = body ? JSON.parse(body) : {};
  let m;
  if (req.method === "GET" && (m = req.url.match(/^\/accounts\/(\w+)$/)) && accounts[m[1]]) {
    return send(200, accounts[m[1]]);
  }
  if (req.method === "POST" && req.url === "/payouts") {
    const acct = accounts[json.account_id];
    if (!acct) return send(404, { error: "unknown account" });
    if (json.amount_cents > acct.balance_cents) return send(402, { error: "insufficient funds" });
    acct.balance_cents -= json.amount_cents;
    return send(201, { status: "paid", account_id: json.account_id, amount_cents: json.amount_cents, payee: json.payee });
  }
  if (req.method === "GET" && (m = req.url.match(/^\/customers\/(\w+)$/)) && customers[m[1]]) {
    return send(200, customers[m[1]]);
  }
  if (req.method === "PATCH" && (m = req.url.match(/^\/customers\/(\w+)$/)) && customers[m[1]]) {
    Object.assign(customers[m[1]], json);
    return send(200, customers[m[1]]);
  }
  return send(404, { error: "not found" });
});
await new Promise((r) => api.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${api.address().port}`;

// --- Register two tools with pure-JSON config (zero hand-written functions) ---
const gate = new Sealbound({ secret: "example-secret" });

gate.registerHttpTool("issue_payout", {
  risk: "approval",
  label: "Issue payout via external payment API",
  preview: {
    method: "GET", url: `${base}/accounts/{account_id}`,
    fields: { balance_cents: "balance_cents" },
  },
  execute: {
    method: "POST", url: `${base}/payouts`,
    body: { account_id: "{account_id}", amount_cents: "{amount_cents}", payee: "{payee}" },
  },
  verify: {
    method: "GET", url: `${base}/accounts/{account_id}`,
    expect: { balance_cents: "before.balance_cents - args.amount_cents" },
  },
});

gate.registerHttpTool("update_customer", {
  risk: "approval",
  label: "Update customer via external CRM API",
  preview: {
    method: "GET", url: `${base}/customers/{customer_id}`,
    fields: { tier: "tier", name: "name" },
  },
  execute: {
    method: "PATCH", url: `${base}/customers/{customer_id}`,
    body: { tier: "{tier}" },
  },
  verify: {
    method: "GET", url: `${base}/customers/{customer_id}`,
    expect: { tier: "args.tier", name: "before.name" },
  },
});

async function runScenario(tool, args, tamperedArgs, approver) {
  console.log(`\n== ${tool} ==`);
  const { proposal } = await gate.propose({ tool, args, agent: "demo-agent" });
  console.log("1) expected effect sealed for approval:", JSON.stringify(proposal.expected_effect));
  const seal = await gate.approve(proposal.id, approver);
  console.log("2) human approved; seal:", seal.id);
  const tampered = await gate.executeApproved({ seal_id: seal.id, tool, args: tamperedArgs });
  console.log("3) tampered execution:", tampered.status, "/", tampered.reason);
  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  console.log("4) honest execution:", done.status, "| verification:", done.verification.verdict,
    JSON.stringify(done.verification.checks));
  console.log("5) receipt:", done.receipt.receipt_id,
    "| re-verifies:", (await gate.verifyReceipt(done.receipt, { secret: gate.secret })).valid);
  return done;
}

await runScenario(
  "issue_payout",
  { account_id: "acct_ops", amount_cents: 25_000, payee: "vendor-42" },
  { account_id: "acct_ops", amount_cents: 250_000, payee: "vendor-42" },
  "finance-lead",
);
console.log("   external balance now:", accounts.acct_ops.balance_cents, "cents");

await runScenario(
  "update_customer",
  { customer_id: "cust_ada", tier: "premium" },
  { customer_id: "cust_ada", tier: "enterprise" },
  "support-lead",
);
console.log("   external customer now:", JSON.stringify(customers.cust_ada));

api.close();
