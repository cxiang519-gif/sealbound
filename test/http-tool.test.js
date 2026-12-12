import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Sealbound } from "../src/core.js";

// Local mock external API: accounts + customers, own state.
async function mockApi(t) {
  const accounts = { acct_ops: { id: "acct_ops", balance_cents: 100_000 } };
  const customers = { cust_ada: { id: "cust_ada", name: "Ada Lovelace", tier: "standard" } };
  const api = createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : {};
    let m;
    if (req.method === "GET" && (m = req.url.match(/^\/accounts\/(\w+)$/))) {
      return accounts[m[1]] ? send(200, { data: accounts[m[1]] }) : send(404, { error: "unknown account" });
    }
    if (req.method === "POST" && req.url === "/payouts") {
      const acct = accounts[json.account_id];
      if (!acct) return send(404, { error: "unknown account" });
      if (typeof json.amount_cents !== "number") return send(400, { error: "amount_cents must be a number" });
      acct.balance_cents -= json.amount_cents;
      return send(201, { status: "paid" });
    }
    if (req.method === "GET" && (m = req.url.match(/^\/customers\/(\w+)$/))) {
      return customers[m[1]] ? send(200, customers[m[1]]) : send(404, { error: "unknown customer" });
    }
    if (req.method === "PATCH" && (m = req.url.match(/^\/customers\/(\w+)$/)) && customers[m[1]]) {
      Object.assign(customers[m[1]], json);
      return send(200, customers[m[1]]);
    }
    return send(404, { error: "not found" });
  });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  t.after(() => api.close());
  return { base: `http://127.0.0.1:${api.address().port}`, accounts, customers };
}

function payoutConfig(base) {
  return {
    risk: "approval",
    label: "Issue payout",
    preview: { method: "GET", url: `${base}/accounts/{account_id}`, fields: { balance_cents: "data.balance_cents" } },
    execute: { method: "POST", url: `${base}/payouts`, body: { account_id: "{account_id}", amount_cents: "{amount_cents}", payee: "{payee}" } },
    verify: { method: "GET", url: `${base}/accounts/{account_id}`, expect: { balance_cents: "before.balance_cents - args.amount_cents" } },
  };
}

test("http tool: pure-JSON config runs propose -> approve -> tamper rejected -> verified", async (t) => {
  const { base, accounts } = await mockApi(t);
  const gate = new Sealbound({ secret: "s" });
  gate.registerHttpTool("issue_payout", payoutConfig(base));

  const { proposal } = await gate.propose({
    tool: "issue_payout",
    args: { account_id: "acct_ops", amount_cents: 25_000, payee: "vendor-42" },
    agent: "demo-agent",
  });
  assert.deepEqual(proposal.expected_effect.before, { balance_cents: 100_000 });
  assert.deepEqual(proposal.expected_effect.expected, { balance_cents: 75_000 });

  const seal = await gate.approve(proposal.id, "finance-lead");
  const tampered = await gate.executeApproved({
    seal_id: seal.id, tool: "issue_payout",
    args: { account_id: "acct_ops", amount_cents: 250_000, payee: "vendor-42" },
  });
  assert.equal(tampered.status, "rejected");
  assert.equal(accounts.acct_ops.balance_cents, 100_000);

  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.status, "executed"); // body template kept amount_cents numeric
  assert.equal(done.verification.verdict, "verified");
  assert.equal(accounts.acct_ops.balance_cents, 75_000);
  assert.equal((await gate.verifyReceipt(done.receipt, { secret: gate.secret })).valid, true);
  assert.deepEqual(gate.state().registered_tools, [{ name: "issue_payout", risk: "approval", label: "Issue payout", http: true }]);
});

test("http tool: second tool via config only (update_customer, literal + args expect)", async (t) => {
  const { base, customers } = await mockApi(t);
  const gate = new Sealbound({ secret: "s" });
  gate.registerHttpTool("update_customer", {
    risk: "approval",
    label: "Update customer",
    preview: { method: "GET", url: `${base}/customers/{customer_id}`, fields: { tier: "tier", name: "name" } },
    execute: { method: "PATCH", url: `${base}/customers/{customer_id}`, body: { tier: "{tier}" } },
    verify: { method: "GET", url: `${base}/customers/{customer_id}`, expect: { tier: "args.tier", name: "before.name" } },
  });
  const { proposal } = await gate.propose({
    tool: "update_customer", args: { customer_id: "cust_ada", tier: "premium" }, agent: "a",
  });
  assert.deepEqual(proposal.expected_effect.expected, { tier: "premium", name: "Ada Lovelace" });
  const seal = await gate.approve(proposal.id, "lead");
  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.verification.verdict, "verified");
  assert.equal(customers.cust_ada.tier, "premium");
});

test("http tool: preview failure aborts the proposal, nothing sealed", async (t) => {
  const { base } = await mockApi(t);
  const gate = new Sealbound({ secret: "s" });
  gate.registerHttpTool("issue_payout", payoutConfig(base));
  await assert.rejects(
    gate.propose({ tool: "issue_payout", args: { account_id: "acct_nope", amount_cents: 1, payee: "x" }, agent: "a" }),
    /HTTP 404/);
  assert.equal(gate.proposals.size, 0);
});

test("http tool: verify mismatch is false, verify network failure is unverifiable", async (t) => {
  const { base, accounts } = await mockApi(t);
  const gate = new Sealbound({ secret: "s" });
  gate.registerHttpTool("issue_payout", payoutConfig(base));

  // Someone else moves money between approval and execution: the sealed
  // before-state no longer holds, so execution is refused up front
  // (stale_precondition) and no payout happens at all.
  const p1 = await gate.propose({ tool: "issue_payout", args: { account_id: "acct_ops", amount_cents: 10_000, payee: "v" }, agent: "a" });
  const s1 = await gate.approve(p1.proposal.id, "lead");
  const beforeExternal = accounts.acct_ops.balance_cents;
  accounts.acct_ops.balance_cents -= 5_000; // external change the gate did not approve
  const done1 = await gate.executeApproved({ seal_id: s1.id, tool: s1.tool, args: s1.args });
  assert.equal(done1.status, "rejected");
  assert.equal(done1.reason, "stale_precondition");
  assert.equal(accounts.acct_ops.balance_cents, beforeExternal - 5_000); // payout never ran

  // State moves during/after execution instead: verifier catches it -> false.
  const gate3 = new Sealbound({ secret: "s" });
  const sabotage = async (url, opts) => {
    const res = await fetch(url, opts);
    if (String(url).includes("/payouts")) accounts.acct_ops.balance_cents -= 5_000;
    return res;
  };
  gate3.registerHttpTool("issue_payout", payoutConfig(base), { fetchImpl: sabotage });
  const p3 = await gate3.propose({ tool: "issue_payout", args: { account_id: "acct_ops", amount_cents: 1_000, payee: "v" }, agent: "a" });
  const s3 = await gate3.approve(p3.proposal.id, "lead");
  const done3 = await gate3.executeApproved({ seal_id: s3.id, tool: s3.tool, args: s3.args });
  assert.equal(done3.status, "executed");
  assert.equal(done3.verification.verdict, "false");

  // Verify endpoint unreachable after execution -> unverifiable, never verified.
  let calls = 0;
  const flaky = async (url, opts) => {
    calls++;
    if (calls > 3) throw new Error("connection refused"); // preview + precondition re-read + execute pass, verify fails
    return fetch(url, opts);
  };
  const gate2 = new Sealbound({ secret: "s" });
  gate2.registerHttpTool("issue_payout", payoutConfig(base), { fetchImpl: flaky });
  const p2 = await gate2.propose({ tool: "issue_payout", args: { account_id: "acct_ops", amount_cents: 1_000, payee: "v" }, agent: "a" });
  const s2 = await gate2.approve(p2.proposal.id, "lead");
  const done2 = await gate2.executeApproved({ seal_id: s2.id, tool: s2.tool, args: s2.args });
  assert.equal(done2.status, "executed");
  assert.equal(done2.verification.verdict, "unverifiable");
});

test("http tool: execute HTTP failure is execution_failed with receipt", async (t) => {
  const { base } = await mockApi(t);
  const gate = new Sealbound({ secret: "s" });
  const cfg = payoutConfig(base);
  cfg.execute.url = `${base}/payouts-missing`;
  gate.registerHttpTool("issue_payout", cfg);
  const { proposal } = await gate.propose({
    tool: "issue_payout", args: { account_id: "acct_ops", amount_cents: 1_000, payee: "v" }, agent: "a",
  });
  const seal = await gate.approve(proposal.id, "lead");
  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.status, "execution_failed");
  assert.equal(done.verification.verdict, "unverifiable");
  assert.ok(done.receipt.receipt_id);
});

test("http tool: config validation rejects bad configs at registration", async (t) => {
  const { base } = await mockApi(t);
  const gate = new Sealbound({ secret: "s" });
  const good = payoutConfig(base);
  assert.throws(() => gate.registerHttpTool("x1", { ...good, risk: "yolo" }), /risk must be/);
  assert.throws(() => gate.registerHttpTool("x2", { risk: "approval", execute: good.execute }), /preview config/);
  assert.throws(() => gate.registerHttpTool("x3", { ...good, preview: { method: "GET", url: `${base}/a` } }), /preview\.fields/);
  assert.throws(() => gate.registerHttpTool("x4", { ...good, execute: { method: "TELEPORT", url: `${base}/a` } }), /method must be/);
  assert.throws(() => gate.registerHttpTool("x5", { ...good, execute: { method: "POST", url: "ftp://example.com/a" } }), /http\(s\)/);
  assert.throws(() => gate.registerHttpTool("x6", {
    ...good, verify: { method: "GET", url: `${base}/accounts/{account_id}`, expect: { balance_cents: "process.exit(1)" } },
  }), /before\.\* and args\.\*/);
  assert.throws(() => gate.registerHttpTool("x7", {
    ...good, verify: { method: "GET", url: `${base}/accounts/{account_id}`, expect: {} },
  }), /verify\.expect/);
  assert.throws(() => gate.registerHttpTool("issue_refund", good), /already registered/);
  gate.registerHttpTool("issue_payout", good);
  assert.throws(() => gate.registerHttpTool("issue_payout", good), /already registered/);
});

test("http tool: read-risk config flows without approval; forbidden refuses", async (t) => {
  const { base } = await mockApi(t);
  const gate = new Sealbound({ secret: "s" });
  gate.registerHttpTool("get_account", {
    risk: "read", label: "Get account",
    execute: { method: "GET", url: `${base}/accounts/{account_id}` },
  });
  const read = await gate.propose({ tool: "get_account", args: { account_id: "acct_ops" }, agent: "a" });
  assert.equal(read.status, "executed");
  assert.equal(read.result.data.balance_cents, 100_000);

  gate.registerHttpTool("wipe_account", { risk: "forbidden", label: "Wipe account" });
  const refused = await gate.propose({ tool: "wipe_account", args: {}, agent: "a" });
  assert.equal(refused.status, "forbidden");
});
