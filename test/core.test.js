import { test } from "node:test";
import assert from "node:assert/strict";
import { Sealbound } from "../src/core.js";

const fresh = () => new Sealbound({ secret: "test-secret" });
const refund = (gate, cents = 5000, extra = {}) =>
  gate.propose({ tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: cents }, agent: "test-agent", ...extra });

test("read-only action flows without approval; forbidden is refused", async () => {
  const gate = fresh();
  const read = await gate.propose({ tool: "lookup_order", args: { order_id: "ord_1001" }, agent: "test-agent" });
  assert.equal(read.status, "executed");
  assert.equal(read.result.item, "Mechanical keyboard");
  const banned = await gate.propose({ tool: "purge_database", args: {}, agent: "test-agent" });
  assert.equal(banned.status, "forbidden");
  const huge = await refund(gate, 200_000);
  assert.equal(huge.status, "forbidden");
});

test("normal closed loop: propose -> approve -> execute -> verified receipt", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate);
  assert.equal(proposal.expected_effect.store_balance_after_cents, 495_000);
  const seal = await gate.approve(proposal.id, "owner");
  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.status, "executed");
  assert.equal(done.verification.verdict, "verified");
  assert.equal(gate.sandbox.store.balance_cents, 495_000);
  assert.equal(gate.sandbox.customers.cust_ada.balance_cents, 17_000);
  const check = await gate.verifyReceipt(done.receipt, { secret: "test-secret" });
  assert.equal(check.valid, true);
  const chain = await gate.verifyAuditChain();
  assert.equal(chain.valid, true);
});

test("tampered parameters are rejected and logged; seal stays usable", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate, 5000);
  const seal = await gate.approve(proposal.id, "owner");
  const attempt = await gate.executeApproved({ seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 50000 } });
  assert.equal(attempt.status, "rejected");
  assert.equal(attempt.reason, "tampered");
  assert.equal(gate.sandbox.store.balance_cents, 500_000);
  assert.ok(gate.audit.some((e) => e.type === "EXECUTION_REJECTED" && e.data.reason === "tampered"));
  const honest = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(honest.status, "executed");
});

test("replaying a used approval is rejected", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate, 1000);
  const seal = await gate.approve(proposal.id, "owner");
  assert.equal((await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args })).status, "executed");
  const again = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(again.status, "rejected");
  assert.equal(again.reason, "replay");
});

test("expired approval is rejected", async () => {
  let t = Date.now();
  const gate = new Sealbound({ secret: "s", now: () => t });
  const { proposal } = await refund(gate, 1000, { ttl_seconds: 60 });
  const seal = await gate.approve(proposal.id, "owner");
  t += 61_000;
  const attempt = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(attempt.status, "rejected");
  assert.equal(attempt.reason, "expired");
});

test("false completion claim is judged false against the ledger", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate, 2500);
  await gate.approve(proposal.id, "owner");
  const result = await gate.claimCompletion({ proposal_id: proposal.id, claim: "Refund done." });
  assert.equal(result.verification.verdict, "false");
  assert.ok(result.verification.checks.some((c) => !c.ok));
});

test("file deletion loop verifies absence; claim before deletion is false", async () => {
  const gate = fresh();
  const { proposal } = await gate.propose({ tool: "delete_files", args: { paths: ["reports/old-export.csv"] }, agent: "test-agent" });
  const seal = await gate.approve(proposal.id, "owner");
  const early = await gate.claimCompletion({ proposal_id: proposal.id, claim: "Deleted." });
  assert.equal(early.verification.verdict, "false");
  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.verification.verdict, "verified");
  assert.ok(!("reports/old-export.csv" in gate.sandbox.files));
});

test("tampered receipt fails verification", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate, 5000);
  const seal = await gate.approve(proposal.id, "owner");
  const { receipt } = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  const forged = structuredClone(receipt);
  forged.approval.args.amount_cents = 50000;
  const check = await gate.verifyReceipt(forged, { secret: "test-secret" });
  assert.equal(check.valid, false);
  assert.ok(check.problems.length >= 1);
  // Even without the secret, hash consistency catches it.
  assert.equal((await gate.verifyReceipt(forged)).valid, false);
});

test("human rejection closes the proposal", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate);
  await gate.rejectProposal(proposal.id, "owner");
  await assert.rejects(() => gate.approve(proposal.id, "owner"));
});

test("separation of duties: proposing agent cannot approve itself", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate);
  await assert.rejects(() => gate.approve(proposal.id, "test-agent"), /separation of duties/);
  const seal = await gate.approve(proposal.id, "store-owner");
  assert.ok(seal.id);
  assert.ok(gate.audit.some((e) => e.type === "APPROVAL_SELF_ATTEMPT"));
});
