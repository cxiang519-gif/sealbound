import { test } from "node:test";
import assert from "node:assert/strict";
import { Sealbound } from "../src/core.js";

// A fake external system with its own state, standing in for any real API.
function gateWithPayoutTool() {
  const external = { balance_cents: 100_000, payouts: [] };
  const gate = new Sealbound({ secret: "test-secret" });
  gate.registerTool("issue_payout", {
    risk: "approval",
    label: "Issue payout",
    preview: ({ amount_cents, payee }) => ({
      kind: "payout", payee, amount_cents,
      balance_before_cents: external.balance_cents,
      balance_after_cents: external.balance_cents - amount_cents,
    }),
    execute: ({ amount_cents, payee }) => {
      external.balance_cents -= amount_cents;
      const payout = { id: `po_${external.payouts.length + 1}`, amount_cents, payee };
      external.payouts.push(payout);
      return payout;
    },
    verify: (expected) => [{
      name: "external balance (cents)",
      expected: expected.balance_after_cents,
      actual: external.balance_cents,
      ok: external.balance_cents === expected.balance_after_cents,
    }],
  });
  return { gate, external };
}

const proposePayout = (gate, cents = 25_000) => gate.propose({
  tool: "issue_payout", args: { amount_cents: cents, payee: "vendor-42" }, agent: "test-agent",
});

test("custom tool: full loop verifies against external state", async () => {
  const { gate, external } = gateWithPayoutTool();
  const { proposal } = await proposePayout(gate);
  assert.equal(proposal.expected_effect.balance_after_cents, 75_000);
  const seal = await gate.approve(proposal.id, "finance-lead");
  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.status, "executed");
  assert.equal(done.verification.verdict, "verified");
  assert.equal(external.balance_cents, 75_000);
  assert.equal((await gate.verifyReceipt(done.receipt, { secret: gate.secret })).valid, true);
});

test("custom tool: tampered execution is rejected, external state untouched", async () => {
  const { gate, external } = gateWithPayoutTool();
  const { proposal } = await proposePayout(gate);
  const seal = await gate.approve(proposal.id, "finance-lead");
  const attempt = await gate.executeApproved({
    seal_id: seal.id, tool: "issue_payout",
    args: { amount_cents: 250_000, payee: "vendor-42" },
  });
  assert.equal(attempt.status, "rejected");
  assert.equal(attempt.reason, "tampered");
  assert.equal(external.balance_cents, 100_000);
  assert.equal(external.payouts.length, 0);
});

test("custom tool: verify mismatch yields verdict false", async () => {
  const { gate, external } = gateWithPayoutTool();
  const { proposal } = await proposePayout(gate);
  const seal = await gate.approve(proposal.id, "finance-lead");
  // External state drifts between approval and execution (another payout
  // lands first), so the sealed expected effect no longer matches reality.
  external.balance_cents -= 1_000;
  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.status, "executed");
  assert.equal(done.verification.verdict, "false");
  assert.equal(done.verification.checks[0].ok, false);
});

test("custom tool: false completion claim is caught without execution", async () => {
  const { gate } = gateWithPayoutTool();
  const { proposal } = await proposePayout(gate);
  await gate.approve(proposal.id, "finance-lead");
  const claim = await gate.claimCompletion({ proposal_id: proposal.id, claim: "Payout done." });
  assert.equal(claim.verification.verdict, "false");
});

test("registerTool: validation and built-in override protection", async () => {
  const gate = new Sealbound({ secret: "test-secret" });
  assert.throws(() => gate.registerTool("issue_refund", { risk: "read", execute: () => 1 }), /already registered/);
  assert.throws(() => gate.registerTool("x", { risk: "approval", execute: () => 1 }), /preview/);
  assert.throws(() => gate.registerTool("y", { risk: "nope", execute: () => 1 }), /risk/);
  gate.registerTool("ping_external", { risk: "read", execute: async () => ({ pong: true }) });
  const read = await gate.propose({ tool: "ping_external", args: {}, agent: "test-agent" });
  assert.equal(read.status, "executed");
  assert.deepEqual(read.result, { pong: true });
  assert.deepEqual(gate.state().registered_tools, [{ name: "ping_external", risk: "read", label: "ping_external" }]);
});
