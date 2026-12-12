import { test } from "node:test";
import assert from "node:assert/strict";
import { Sealbound, TOOLS } from "../src/core.js";
import { TOOL_NEEDS } from "../src/wellknown.js";

const gate = () => new Sealbound({ secret: "test-secret" });

async function approveAndExecute(g, proposal, approver = "human") {
  const seal = await g.approve(proposal.id, approver);
  return g.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
}

test("scenarios: send_email stops, seals, executes, verifies against outbox", async () => {
  const g = gate();
  const { status, proposal } = await g.propose({
    tool: "send_email",
    args: { to: "ada@example.com", subject: "Refund update", body: "Your refund is on its way." },
    agent: "support-agent",
  });
  assert.equal(status, "pending_approval");
  assert.equal(proposal.expected_effect.to, "ada@example.com");
  assert.equal(proposal.expected_effect.subject, "Refund update");
  assert.match(proposal.expected_effect.body_summary, /refund is on its way/);
  assert.equal(g.sandbox.outbox.length, 0); // nothing sent before approval

  // False claim before execution: outbox is empty, verdict false.
  const claim = await g.claimCompletion({ proposal_id: proposal.id, claim: "Email sent." });
  assert.equal(claim.verification.verdict, "false");

  const done = await approveAndExecute(g, proposal);
  assert.equal(done.status, "executed");
  assert.equal(done.verification.verdict, "verified");
  assert.equal(g.sandbox.outbox.length, 1);
  assert.equal(g.sandbox.outbox[0].to, "ada@example.com");
  assert.equal((await g.verifyReceipt(done.receipt, { secret: g.secret })).valid, true);
});

test("scenarios: identical earlier email cannot verify a new false claim", async () => {
  const g = gate();
  const args = { to: "ada@example.com", subject: "Hi", body: "Same body." };
  const first = await g.propose({ tool: "send_email", args, agent: "a" });
  await approveAndExecute(g, first.proposal);
  const second = await g.propose({ tool: "send_email", args, agent: "a" });
  const claim = await g.claimCompletion({ proposal_id: second.proposal.id, claim: "Sent again." });
  assert.equal(claim.verification.verdict, "false");
});

test("scenarios: send_email validation rejects bad recipient/subject/body", async () => {
  const g = gate();
  for (const args of [
    { to: "not-an-email", subject: "x", body: "y" },
    { to: "a@b.co", subject: "  ", body: "y" },
    { to: "a@b.co", subject: "x", body: "" },
  ]) {
    const r = await g.propose({ tool: "send_email", args, agent: "a" });
    assert.equal(r.status, "forbidden", JSON.stringify(args));
  }
  assert.equal(g.sandbox.outbox.length, 0);
});

test("scenarios: update_record shows before/after and verifies the record", async () => {
  const g = gate();
  const { proposal } = await g.propose({
    tool: "update_record",
    args: { customer_id: "cust_ada", field: "tier", value: "premium" },
    agent: "support-agent",
  });
  assert.equal(proposal.expected_effect.before, "standard");
  assert.equal(proposal.expected_effect.after, "premium");
  const claim = await g.claimCompletion({ proposal_id: proposal.id, claim: "Upgraded." });
  assert.equal(claim.verification.verdict, "false");

  const done = await approveAndExecute(g, proposal);
  assert.equal(done.verification.verdict, "verified");
  assert.equal(g.sandbox.customers.cust_ada.tier, "premium");
});

test("scenarios: update_record validation (field whitelist, no-op, unknown customer)", async () => {
  const g = gate();
  const badField = await g.propose({ tool: "update_record", args: { customer_id: "cust_ada", field: "balance_cents", value: "999999" }, agent: "a" });
  assert.equal(badField.status, "forbidden");
  const noop = await g.propose({ tool: "update_record", args: { customer_id: "cust_ada", field: "tier", value: "standard" }, agent: "a" });
  assert.equal(noop.status, "forbidden");
  const badEmail = await g.propose({ tool: "update_record", args: { customer_id: "cust_ada", field: "email", value: "nope" }, agent: "a" });
  assert.equal(badEmail.status, "forbidden");
  await assert.rejects(
    g.propose({ tool: "update_record", args: { customer_id: "__proto__", field: "tier", value: "x" }, agent: "a" }),
    /unknown customer/);
  assert.equal(g.sandbox.customers.cust_ada.tier, "standard");
});

test("scenarios: transfer_funds seals balances and verifies both accounts", async () => {
  const g = gate();
  const { proposal } = await g.propose({
    tool: "transfer_funds",
    args: { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: 20_000 },
    agent: "ops-agent",
  });
  assert.equal(proposal.expected_effect.from_balance_before_cents, 100_000);
  assert.equal(proposal.expected_effect.from_balance_after_cents, 80_000);
  assert.equal(proposal.expected_effect.to_balance_after_cents, 25_000);

  const seal = await g.approve(proposal.id, "finance-lead");
  const tampered = await g.executeApproved({
    seal_id: seal.id, tool: "transfer_funds",
    args: { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: 90_000 },
  });
  assert.equal(tampered.status, "rejected");
  assert.equal(tampered.reason, "tampered");
  assert.equal(g.sandbox.accounts.acct_ops.balance_cents, 100_000);

  const done = await g.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.verification.verdict, "verified");
  assert.equal(g.sandbox.accounts.acct_ops.balance_cents, 80_000);
  assert.equal(g.sandbox.accounts.acct_vendor.balance_cents, 25_000);
});

test("scenarios: aggregate transfers cannot overdraw the source account", async () => {
  const g = gate();
  const mk = async () => {
    const { proposal } = await g.propose({
      tool: "transfer_funds",
      args: { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: 60_000 },
      agent: "ops-agent",
    });
    return g.approve(proposal.id, "finance-lead");
  };
  const [s1, s2] = [await mk(), await mk()];
  const first = await g.executeApproved({ seal_id: s1.id, tool: s1.tool, args: s1.args });
  assert.equal(first.status, "executed");
  const second = await g.executeApproved({ seal_id: s2.id, tool: s2.tool, args: s2.args });
  assert.equal(second.status, "rejected");
  assert.equal(second.reason, "stale_precondition"); // precondition re-checked at execution
  assert.equal(g.sandbox.accounts.acct_ops.balance_cents, 40_000); // money unmoved
});

test("scenarios: transfer validation (same account, amount, balance, ceiling)", async () => {
  const g = gate();
  for (const args of [
    { from_account: "acct_ops", to_account: "acct_ops", amount_cents: 100 },
    { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: -5 },
    { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: 10.5 },
    { from_account: "acct_vendor", to_account: "acct_ops", amount_cents: 6_000 }, // over balance
    { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: 100_001 }, // over ceiling
  ]) {
    const r = await g.propose({ tool: "transfer_funds", args, agent: "a" });
    assert.equal(r.status, "forbidden", JSON.stringify(args));
  }
  await assert.rejects(
    g.propose({ tool: "transfer_funds", args: { from_account: "toString", to_account: "acct_ops", amount_cents: 1 }, agent: "a" }),
    /unknown account/);
});

test("scenarios: state, serialize/restore, and reset carry the new sandbox", async () => {
  const g = gate();
  const { proposal } = await g.propose({
    tool: "send_email", args: { to: "ben@example.com", subject: "Hi", body: "Hello." }, agent: "a",
  });
  await approveAndExecute(g, proposal);
  const st = g.state();
  assert.deepEqual(st.builtin_tools.map((t) => t.name).sort(), Object.keys(TOOLS).sort());
  assert.equal(st.sandbox.outbox.length, 1);
  assert.ok(st.sandbox.accounts.acct_ops);

  const g2 = gate();
  g2.restore(g.serialize());
  assert.equal(g2.sandbox.outbox.length, 1);
  assert.equal(g2.sandbox.accounts.acct_vendor.balance_cents, 5_000);
  assert.equal(g2.sandbox.customers.cust_ada.tier, "standard");

  // Old snapshot without the new fields restores with seed defaults.
  const old = JSON.parse(g.serialize());
  delete old.sandbox.accounts; delete old.sandbox.outbox;
  delete old.sandbox.customers.cust_ada.tier;
  const g3 = gate();
  g3.restore(JSON.stringify(old));
  assert.equal(g3.sandbox.accounts.acct_ops.balance_cents, 100_000);
  assert.deepEqual(g3.sandbox.outbox, []);
  assert.equal(g3.sandbox.customers.cust_ada.tier, "standard");

  g.reset();
  assert.equal(g.sandbox.outbox.length, 0);
  assert.equal(g.sandbox.accounts.acct_ops.balance_cents, 100_000);
});

test("scenarios: Wellknown needs mapped for the new tools", () => {
  for (const tool of ["send_email", "update_record", "transfer_funds"]) {
    assert.equal(typeof TOOL_NEEDS[tool], "string", tool);
    assert.ok(TOOL_NEEDS[tool].length > 0);
  }
});

test("claim: transfer hitchhiking — another transfer to the expected state cannot verify", async () => {
  const g = gate();
  const args = { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: 20_000 };
  const victim = await g.propose({ tool: "transfer_funds", args, agent: "a" });
  // Someone else legitimately moves the world to exactly victim's expected state.
  const other = await g.propose({ tool: "transfer_funds", args, agent: "b" });
  const done = await approveAndExecute(g, other.proposal);
  assert.equal(done.verification.verdict, "verified");
  assert.equal(g.sandbox.accounts.acct_ops.balance_cents, 80_000); // expected state reached
  const claim = await g.claimCompletion({ proposal_id: victim.proposal.id, claim: "Transfer done." });
  assert.equal(claim.verification.verdict, "false");
  assert.match(claim.verification.note, /no execution record bound to this proposal/);
  const bound = claim.verification.checks.find((c) => c.name === "execution record bound to this proposal");
  assert.equal(bound.ok, false);
});

test("claim: record-update hitchhiking cannot verify; honest execution claim verifies with record version", async () => {
  const g = gate();
  const args = { customer_id: "cust_ada", field: "tier", value: "premium" };
  const victim = await g.propose({ tool: "update_record", args, agent: "a" });
  const other = await g.propose({ tool: "update_record", args, agent: "b" });
  await approveAndExecute(g, other.proposal);
  assert.equal(g.sandbox.customers.cust_ada.tier, "premium");
  assert.equal(g.sandbox.customers.cust_ada.record_version, victim.proposal.expected_effect.record_version_after);
  const claim = await g.claimCompletion({ proposal_id: victim.proposal.id, claim: "Upgraded." });
  assert.equal(claim.verification.verdict, "false");

  const g2 = gate();
  const honest = await g2.propose({ tool: "update_record", args, agent: "a" });
  const done = await approveAndExecute(g2, honest.proposal);
  assert.equal(done.execution.record_version, 2);
  const honestClaim = await g2.claimCompletion({ proposal_id: honest.proposal.id, claim: "Upgraded." });
  assert.equal(honestClaim.verification.verdict, "verified");
});

test("claim: refund and deletion hitchhiking cannot verify; honest transfer claim verifies", async () => {
  const g = gate();
  const refundArgs = { order_id: "ord_1001", amount_cents: 5000 };
  const victimRefund = await g.propose({ tool: "issue_refund", args: refundArgs, agent: "a" });
  const otherRefund = await g.propose({ tool: "issue_refund", args: refundArgs, agent: "b" });
  await approveAndExecute(g, otherRefund.proposal);
  const refundClaim = await g.claimCompletion({ proposal_id: victimRefund.proposal.id, claim: "Refunded." });
  assert.equal(refundClaim.verification.verdict, "false");

  const deleteArgs = { paths: ["notes/keep-me.txt"] };
  const victimDelete = await g.propose({ tool: "delete_files", args: deleteArgs, agent: "a" });
  const otherDelete = await g.propose({ tool: "delete_files", args: deleteArgs, agent: "b" });
  await approveAndExecute(g, otherDelete.proposal);
  const deleteClaim = await g.claimCompletion({ proposal_id: victimDelete.proposal.id, claim: "Deleted." });
  assert.equal(deleteClaim.verification.verdict, "false");

  const transfer = await g.propose({
    tool: "transfer_funds",
    args: { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: 10_000 },
    agent: "a",
  });
  const done = await approveAndExecute(g, transfer.proposal);
  assert.equal(done.execution.transfer_id, transfer.proposal.expected_effect.intent_id);
  const transferClaim = await g.claimCompletion({ proposal_id: transfer.proposal.id, claim: "Transferred." });
  assert.equal(transferClaim.verification.verdict, "verified");
});
