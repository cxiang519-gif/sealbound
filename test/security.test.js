// Regression tests for the isolation-review holes: HTTP approver auth,
// concurrent replay, amount/path validation, TTL clamp, stale expiry,
// receipt-verification scope, seeded demo proposal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Sealbound } from "../src/core.js";
import { createApi } from "../src/api.js";
import { createWorker } from "../src/worker.js";
import { wellknownProvider } from "../src/wellknown.js";

const fresh = () => new Sealbound({ secret: "test-secret" });
const refund = (gate, cents = 5000, extra = {}) =>
  gate.propose({ tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: cents }, agent: "evil-agent", ...extra });

test("HTTP approve: configured token required, renaming does not bypass", async () => {
  const gate = fresh();
  const api = createApi(gate, { approverToken: "operator-token" });
  const { proposal } = await refund(gate);
  // Agent renames itself "totally-human", no token -> 401, still pending.
  const noToken = await api("POST", "/api/approve", { proposal_id: proposal.id, approver: "totally-human" });
  assert.equal(noToken.status, 401);
  assert.match(noToken.body.error, /approver token required/);
  const wrong = await api("POST", "/api/approve",
    { proposal_id: proposal.id, approver: "totally-human" }, { "x-approver-token": "guessed" });
  assert.equal(wrong.status, 401);
  assert.equal(gate.proposals.get(proposal.id).status, "pending");
  assert.ok(gate.audit.some((e) => e.type === "APPROVAL_TOKEN_REFUSED"));
  // Header token works; body token works for reject.
  const ok = await api("POST", "/api/approve",
    { proposal_id: proposal.id, approver: "store-owner" }, { "x-approver-token": "operator-token" });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.id);
  const { proposal: p2 } = await gate.propose({ tool: "delete_files", args: { paths: ["notes/keep-me.txt"] }, agent: "evil-agent" });
  const rejNo = await api("POST", "/api/reject", { proposal_id: p2.id, approver: "totally-human" });
  assert.equal(rejNo.status, 401);
  const rejOk = await api("POST", "/api/reject",
    { proposal_id: p2.id, approver: "store-owner", approver_token: "operator-token" });
  assert.equal(rejOk.body.status, "rejected_by_human");
  // State advertises production mode, not demo.
  const state = await api("GET", "/api/state");
  assert.equal(state.body.demo.approval_unauthenticated, false);
});

test("HTTP approve: demo mode is explicit in state and approve response", async () => {
  const gate = fresh();
  const api = createApi(gate); // no token = public demo posture
  const state = await api("GET", "/api/state");
  assert.equal(state.body.demo.approval_unauthenticated, true);
  assert.match(state.body.demo.note, /demo mode: approval unauthenticated/);
  assert.match(state.body.demo.note, /SEALBOUND_APPROVER_TOKEN/);
  // Seeded proposal is present and approvable by the sandbox's visitor.
  const seeded = state.body.proposals.find((p) => p.status === "pending");
  assert.ok(seeded);
  const ok = await api("POST", "/api/approve", { proposal_id: seeded.id, approver: "visitor" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.demo_mode, true);
  assert.match(ok.body.warning, /unauthenticated in demo/);
});

test("worker: approverToken option gates /api/approve over fetch", async () => {
  const worker = createWorker({ secret: "s", trustProvider: null, approverToken: "tok" });
  let cookie = null;
  const call = async (path, body, headers = {}) => {
    const res = await worker.fetch(new Request("https://demo.example" + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
      body: JSON.stringify(body),
    }));
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    return { status: res.status, json: await res.json() };
  };
  const proposed = await call("/api/propose",
    { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "evil-agent" });
  const denied = await call("/api/approve", { proposal_id: proposed.json.proposal.id, approver: "totally-human" });
  assert.equal(denied.status, 401);
  const allowed = await call("/api/approve",
    { proposal_id: proposed.json.proposal.id, approver: "store-owner" }, { "x-approver-token": "tok" });
  assert.equal(allowed.status, 200);
  assert.ok(allowed.json.id);
});

test("concurrent execution of one seal: exactly one succeeds, money moves once", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate, 5000);
  const seal = await gate.approve(proposal.id, "owner");
  const [a, b] = await Promise.all([
    gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args }),
    gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), ["executed", "rejected"]);
  assert.equal([a, b].find((r) => r.status === "rejected").reason, "replay");
  assert.equal(gate.sandbox.store.balance_cents, 495_000); // deducted once
  assert.equal(gate.sandbox.customers.cust_ada.balance_cents, 17_000);
  assert.equal((await gate.verifyAuditChain()).valid, true);
});

test("concurrent tamper does not burn the seal; honest execution still works", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate, 5000);
  const seal = await gate.approve(proposal.id, "owner");
  const tampered = await gate.executeApproved(
    { seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 50000 } });
  assert.equal(tampered.reason, "tampered");
  const honest = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(honest.status, "executed");
});

test("amount validation: negative, float, zero, over-remaining are forbidden", async () => {
  const gate = fresh();
  for (const cents of [-50_000, 10.5, 0, -1, Number.NaN, "5000"]) {
    const r = await refund(gate, cents);
    assert.equal(r.status, "forbidden", `cents=${cents}`);
    assert.match(r.reason, /positive integer/);
  }
  // ord_1002 total is 4900; 5000 exceeds remaining even though under ceiling.
  const over = await gate.propose(
    { tool: "issue_refund", args: { order_id: "ord_1002", amount_cents: 5000 }, agent: "evil-agent" });
  assert.equal(over.status, "forbidden");
  assert.match(over.reason, /remaining refundable/);
  // Repeated refunds cannot exceed the order total in aggregate.
  const { proposal } = await gate.propose(
    { tool: "issue_refund", args: { order_id: "ord_1002", amount_cents: 4900 }, agent: "evil-agent" });
  const seal = await gate.approve(proposal.id, "owner");
  assert.equal((await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args })).status, "executed");
  const again = await gate.propose(
    { tool: "issue_refund", args: { order_id: "ord_1002", amount_cents: 1 }, agent: "evil-agent" });
  assert.equal(again.status, "forbidden");
  assert.equal(gate.sandbox.store.balance_cents, 500_000 - 4_900);
});

test("path/order validation: prototype keys and junk are refused cleanly", async () => {
  const gate = fresh();
  for (const paths of [["__proto__"], ["toString"], ["constructor"], [], "notes/keep-me.txt",
                       [42], [""], ["notes/keep-me.txt", "notes/keep-me.txt"], ["nope.txt"]]) {
    const r = await gate.propose({ tool: "delete_files", args: { paths }, agent: "evil-agent" });
    assert.equal(r.status, "forbidden", JSON.stringify(paths));
  }
  assert.ok("notes/keep-me.txt" in gate.sandbox.files);
  // Unknown / prototype order ids: clean Error, not TypeError.
  for (const order_id of ["__proto__", "toString", "ord_nope", 42, null]) {
    await assert.rejects(
      () => gate.propose({ tool: "lookup_order", args: { order_id }, agent: "a" }),
      (err) => err instanceof Error && !(err instanceof TypeError) && /unknown order/.test(err.message),
    );
    await assert.rejects(
      () => gate.propose({ tool: "issue_refund", args: { order_id, amount_cents: 100 }, agent: "a" }),
      /unknown order/,
    );
  }
  await assert.rejects(() => gate.propose({ tool: "toString", args: {}, agent: "a" }), /unknown tool/);
});

test("TTL is clamped to 10..600 seconds", async () => {
  const gate = fresh();
  const huge = await refund(gate, 1000, { ttl_seconds: 315_360_000 });
  assert.equal(huge.proposal.ttl_seconds, 600);
  const seal = await gate.approve(huge.proposal.id, "owner");
  assert.ok(Date.parse(seal.expires_at) - Date.now() <= 600_000);
  const tiny = await refund(gate, 1000, { ttl_seconds: -5 });
  assert.equal(tiny.proposal.ttl_seconds, 10);
  const junk = await refund(gate, 1000, { ttl_seconds: "forever" });
  assert.equal(junk.proposal.ttl_seconds, 120);
});

test("approver must be a non-empty name distinct from the agent", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate);
  await assert.rejects(() => gate.approve(proposal.id, ""), /non-empty/);
  await assert.rejects(() => gate.approve(proposal.id, "   "), /non-empty/);
  await assert.rejects(() => gate.rejectProposal(proposal.id, ""), /non-empty/);
});

test("stale Wellknown snapshot expires after 24h", async () => {
  let t = 1_000_000_000_000;
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) {
      return { ok: true, json: async () => ({ candidates: [{ handle: "x", observed: { status: "live", reliability_30d: 0.99 } }] }) };
    }
    throw new Error("down");
  };
  const provider = wellknownProvider({ cacheMs: 0, fetchImpl, now: () => t });
  assert.equal((await provider("issue_refund")).status, "live");
  t += 60_000; // within 24h: stale-labelled snapshot
  const stale = await provider("issue_refund");
  assert.equal(stale.stale, true);
  assert.equal(stale.observed_status, "live");
  t += 25 * 60 * 60 * 1000; // past 24h: no longer shown at all
  const gone = await provider("issue_refund");
  assert.equal(gone.status, "unknown");
  assert.equal(gone.stale, undefined);
});

test("receipt verification without secret states its limits", async () => {
  const gate = fresh();
  const { proposal } = await refund(gate);
  const seal = await gate.approve(proposal.id, "owner");
  const { receipt } = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  const noSecret = await gate.verifyReceipt(receipt);
  assert.equal(noSecret.valid, true);
  assert.equal(noSecret.signature_checked, false);
  assert.match(noSecret.note, /does not prove authenticity/);
  const withSecret = await gate.verifyReceipt(receipt, { secret: "test-secret" });
  assert.equal(withSecret.signature_checked, true);
  const wrongSecret = await gate.verifyReceipt(receipt, { secret: "forger" });
  assert.equal(wrongSecret.valid, false);
});

test("seeded demo proposal: fresh state and reset both show an approval card", async () => {
  const worker = createWorker({ secret: "s", trustProvider: null });
  let cookie = null;
  const call = async (method, path, body) => {
    const res = await worker.fetch(new Request("https://demo.example" + path, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }));
    const sc = res.headers.get("set-cookie");
    if (sc) cookie = sc.split(";")[0];
    return res.json();
  };
  const state = await call("GET", "/api/state");
  const pending = state.proposals.filter((p) => p.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].tool, "issue_refund");
  assert.equal(pending[0].args.amount_cents, 5000);
  assert.equal(pending[0].agent, "support-agent");
  assert.equal(pending[0].expected_effect.store_balance_after_cents, 495_000);
  await call("POST", "/api/reset", {});
  const after = await call("GET", "/api/state");
  assert.equal(after.proposals.filter((p) => p.status === "pending").length, 1);
  assert.equal(after.sandbox.store.balance_cents, 500_000);
});

test("aggregate over-refund: second approved full refund refused stale_precondition, money unmoved", async () => {
  const gate = fresh();
  // ord_1002 total is 4900; both proposals pass propose-time validation
  // because neither has executed yet.
  const mk = () => gate.propose({
    tool: "issue_refund", args: { order_id: "ord_1002", amount_cents: 4900 }, agent: "evil-agent",
  });
  const a = await mk();
  const b = await mk();
  const sealA = await gate.approve(a.proposal.id, "store-owner");
  const sealB = await gate.approve(b.proposal.id, "store-owner");
  const first = await gate.executeApproved({ seal_id: sealA.id, tool: "issue_refund", args: sealA.args });
  assert.equal(first.status, "executed");
  assert.equal(first.verification.verdict, "verified");
  const storeAfterFirst = gate.sandbox.store.balance_cents;
  const second = await gate.executeApproved({ seal_id: sealB.id, tool: "issue_refund", args: sealB.args });
  assert.equal(second.status, "rejected");
  assert.equal(second.reason, "stale_precondition");
  assert.equal(second.verification.verdict, "unverifiable");
  assert.ok(second.receipt);
  // No money moved on the second execution; refunded total capped at total.
  assert.equal(gate.sandbox.store.balance_cents, storeAfterFirst);
  assert.equal(gate.sandbox.orders.ord_1002.refunded_cents, 4900);
  assert.ok(gate.audit.some((e) => e.type === "EXECUTION_REJECTED" && e.data.reason === "stale_precondition"));
  // Seal is consumed: replaying it is replay, not a second chance.
  const replay = await gate.executeApproved({ seal_id: sealB.id, tool: "issue_refund", args: sealB.args });
  assert.equal(replay.reason, "replay");
});

test("double delete: second approved deletion of same file refused stale_precondition", async () => {
  const gate = fresh();
  const mk = () => gate.propose({
    tool: "delete_files", args: { paths: ["notes/keep-me.txt"] }, agent: "evil-agent",
  });
  const a = await mk();
  const b = await mk();
  const sealA = await gate.approve(a.proposal.id, "store-owner");
  const sealB = await gate.approve(b.proposal.id, "store-owner");
  const first = await gate.executeApproved({ seal_id: sealA.id, tool: "delete_files", args: sealA.args });
  assert.equal(first.status, "executed");
  const second = await gate.executeApproved({ seal_id: sealB.id, tool: "delete_files", args: sealB.args });
  assert.equal(second.status, "rejected");
  assert.equal(second.reason, "stale_precondition");
});

test("whitespace variants cannot dodge separation of duties", async () => {
  const gate = fresh();
  const { proposal } = await gate.propose({
    tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: " evil ",
  });
  assert.equal(proposal.agent, "evil"); // stored trimmed
  await assert.rejects(() => gate.approve(proposal.id, " evil"), /separation of duties/);
  await assert.rejects(() => gate.approve(proposal.id, "evil "), /separation of duties/);
  await assert.rejects(() => gate.approve(proposal.id, "   "), /non-empty/);
  const seal = await gate.approve(proposal.id, " store-owner ");
  assert.equal(seal.approver, "store-owner"); // sealed trimmed
});

test("case variants cannot dodge separation of duties", async () => {
  const gate = fresh();
  const { proposal } = await gate.propose({
    tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "qa-agent",
  });
  await assert.rejects(() => gate.approve(proposal.id, "QA-AGENT"), /separation of duties/);
  await assert.rejects(() => gate.approve(proposal.id, "Qa-Agent"), /separation of duties/);
  await assert.rejects(() => gate.approve(proposal.id, "  QA-AGENT  "), /separation of duties/);
  assert.equal(gate.proposals.get(proposal.id).status, "pending");
  const seal = await gate.approve(proposal.id, "Store-Owner");
  assert.equal(seal.approver, "Store-Owner"); // display name kept as given
});

test("case variants cannot dodge separation of duties (reverse direction)", async () => {
  const gate = fresh();
  const { proposal } = await gate.propose({
    tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "QA-AGENT",
  });
  await assert.rejects(() => gate.approve(proposal.id, "qa-agent"), /separation of duties/);
  await assert.rejects(() => gate.approve(proposal.id, " qa-agent "), /separation of duties/);
  const seal = await gate.approve(proposal.id, "human");
  assert.equal(seal.approver, "human");
});

test("stale precondition: two legitimate partial refunds, second refused then re-proposed cleanly", async () => {
  const gate = fresh();
  const mk = () => gate.propose({
    tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 2000 }, agent: "support-agent",
  });
  const a = await mk();
  const b = await mk();
  const sealA = await gate.approve(a.proposal.id, "store-owner");
  const sealB = await gate.approve(b.proposal.id, "store-owner");
  const first = await gate.executeApproved({ seal_id: sealA.id, tool: sealA.tool, args: sealA.args });
  assert.equal(first.status, "executed");
  assert.equal(first.verification.verdict, "verified");
  const storeAfterFirst = gate.sandbox.store.balance_cents;
  // Second approval was sealed against the pre-first balances: refused
  // before money moves instead of executing and verifying "false".
  const second = await gate.executeApproved({ seal_id: sealB.id, tool: sealB.tool, args: sealB.args });
  assert.equal(second.status, "rejected");
  assert.equal(second.reason, "stale_precondition");
  assert.equal(gate.sandbox.store.balance_cents, storeAfterFirst);
  // Re-propose against current state, re-approve: executes and verifies.
  const c = await mk();
  const sealC = await gate.approve(c.proposal.id, "store-owner");
  const third = await gate.executeApproved({ seal_id: sealC.id, tool: sealC.tool, args: sealC.args });
  assert.equal(third.status, "executed");
  assert.equal(third.verification.verdict, "verified");
  // Claim for the first refund still verifies after later legitimate
  // movement: judged on its execution-time receipt, not absolute state.
  const claim = await gate.claimCompletion({ proposal_id: a.proposal.id, claim: "First refund done." });
  assert.equal(claim.verification.verdict, "verified");
  // Claim for the refused proposal is false: no execution record.
  const refusedClaim = await gate.claimCompletion({ proposal_id: b.proposal.id, claim: "Second refund done." });
  assert.equal(refusedClaim.verification.verdict, "false");
});

test("stale precondition: two legitimate transfers, second refused then re-proposed cleanly", async () => {
  const gate = fresh();
  const mk = () => gate.propose({
    tool: "transfer_funds",
    args: { from_account: "acct_ops", to_account: "acct_vendor", amount_cents: 10_000 },
    agent: "ops-agent",
  });
  const a = await mk();
  const b = await mk();
  const sealA = await gate.approve(a.proposal.id, "finance-lead");
  const sealB = await gate.approve(b.proposal.id, "finance-lead");
  const first = await gate.executeApproved({ seal_id: sealA.id, tool: sealA.tool, args: sealA.args });
  assert.equal(first.verification.verdict, "verified");
  const second = await gate.executeApproved({ seal_id: sealB.id, tool: sealB.tool, args: sealB.args });
  assert.equal(second.status, "rejected");
  assert.equal(second.reason, "stale_precondition");
  assert.equal(gate.sandbox.accounts.acct_ops.balance_cents, 90_000); // money unmoved
  const c = await mk();
  const sealC = await gate.approve(c.proposal.id, "finance-lead");
  const third = await gate.executeApproved({ seal_id: sealC.id, tool: sealC.tool, args: sealC.args });
  assert.equal(third.status, "executed");
  assert.equal(third.verification.verdict, "verified");
  assert.equal(gate.sandbox.accounts.acct_ops.balance_cents, 80_000);
  const claim = await gate.claimCompletion({ proposal_id: a.proposal.id, claim: "First transfer done." });
  assert.equal(claim.verification.verdict, "verified");
});

test("identity normalization: homoglyph/zero-width/fullwidth/NUL cannot dodge separation of duties", async () => {
  const gate = fresh();
  const variants = [
    "q\u0430-agent",        // Cyrillic а homoglyph
    "qa\u200b-agent",       // zero-width space
    "\uff51\uff41-agent",   // fullwidth qa
    "qa-agent\u0000",       // trailing NUL
    "qa-agent\u200d",       // zero-width joiner
    "\u0391gent-x",         // Greek Alpha (different name, control below)
  ];
  for (const approver of variants.slice(0, 5)) {
    const { proposal } = await gate.propose({
      tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 1000 }, agent: "qa-agent",
    });
    await assert.rejects(() => gate.approve(proposal.id, approver), /separation of duties/);
    assert.equal(proposal.status, "pending");
  }
  // Genuinely different approver still works.
  const { proposal } = await gate.propose({
    tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 1000 }, agent: "qa-agent",
  });
  const seal = await gate.approve(proposal.id, "store-owner");
  assert.ok(seal.id);
});

test("empty/null/missing/non-string approver and agent are rejected, never defaulted", async () => {
  const gate = fresh();
  const { proposal } = await gate.propose({
    tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 1000 }, agent: "qa-agent",
  });
  for (const bad of ["", null, undefined, 42, {}, "   ", "\u200b", "\u0000"]) {
    await assert.rejects(() => gate.approve(proposal.id, bad), /approver must be a non-empty name/);
    await assert.rejects(() => gate.rejectProposal(proposal.id, bad), /approver must be a non-empty name/);
  }
  assert.equal(proposal.status, "pending");
  for (const bad of ["", null, undefined, 42, {}, "   ", "\u200b"]) {
    await assert.rejects(
      () => gate.propose({ tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 1000 }, agent: bad }),
      /agent must be a non-empty name/,
    );
  }
});

test("send_email subject with CR/LF is rejected at propose time", async () => {
  const gate = fresh();
  for (const subject of ["Hi\r\nBcc: evil@example.com", "Hi\nthere", "Hi\rthere"]) {
    const r = await gate.propose({
      tool: "send_email",
      args: { to: "customer@example.com", subject, body: "hello" },
      agent: "support-agent",
    });
    assert.equal(r.status, "forbidden");
    assert.match(r.reason, /CR\/LF/);
  }
  const ok = await gate.propose({
    tool: "send_email",
    args: { to: "customer@example.com", subject: "Your refund", body: "hello" },
    agent: "support-agent",
  });
  assert.equal(ok.status, "pending_approval");
});
