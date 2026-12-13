import { test } from "node:test";
import assert from "node:assert/strict";
import { Sealbound } from "../src/core.js";
import { fetchTrustSignal, extractSignal, wellknownProvider, WELLKNOWN_TIMEOUT_MS } from "../src/wellknown.js";

const okJson = (data) => async () => ({ ok: true, status: 200, json: async () => data });

test("wellknown: live candidate maps declared vs observed onto the signal", async () => {
  const signal = await fetchTrustSignal({
    need: "payments refunds billing",
    fetchImpl: okJson({
      basis: "observed liveness",
      candidates: [{
        handle: "example-payments-mcp",
        declared: { description: "Payments and refunds MCP server" },
        observed: { status: "live", reliability_30d: 0.98 },
        verification: { claimed: true },
      }],
    }),
  });
  assert.equal(signal.status, "live");
  assert.equal(signal.handle, "example-payments-mcp");
  assert.equal(signal.reliability_30d, 0.98);
  assert.equal(signal.claimed, true);
  assert.match(signal.declared, /Payments/);
});

test("wellknown: network failure degrades to unknown, never throws", async () => {
  const signal = await fetchTrustSignal({
    need: "payments refunds billing",
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  assert.equal(signal.status, "unknown");
  assert.match(signal.detail, /unreachable/);
});

test("wellknown: HTTP error and empty results degrade to unknown", async () => {
  const limited = await fetchTrustSignal({
    need: "x",
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }),
  });
  assert.equal(limited.status, "unknown");
  assert.match(limited.detail, /429/);
  const empty = await fetchTrustSignal({ need: "x", fetchImpl: okJson({ candidates: [] }) });
  assert.equal(empty.status, "unknown");
  assert.equal(extractSignal(null, "x", "t").status, "unknown");
  assert.equal(extractSignal({ candidates: [{ handle: "h" }] }, "x", "t").status, "unknown");
});

test("wellknown: live without reliability data downgrades to unknown", async () => {
  const signal = await fetchTrustSignal({
    need: "payments refunds billing",
    fetchImpl: okJson({
      candidates: [{ handle: "unrelated-tool", observed: { status: "live" } }],
    }),
  });
  assert.equal(signal.status, "unknown");
  assert.equal(signal.handle, null);
  assert.match(signal.detail, /no reliability data/);
});

test("wellknown: timeout degrades to unknown", async () => {
  const signal = await fetchTrustSignal({
    need: "x",
    timeoutMs: 20,
    fetchImpl: (url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () => {
        const e = new Error("aborted"); e.name = "AbortError"; reject(e);
      });
    }),
  });
  assert.equal(signal.status, "unknown");
  assert.match(signal.detail, /timed out/);
});

test("core loop is unaffected when the trust provider fails or is absent", async () => {
  for (const trustProvider of [null, async () => { throw new Error("boom"); }]) {
    const gate = new Sealbound({ secret: "s", trustProvider });
    const { proposal } = await gate.propose({
      tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "a",
    });
    assert.equal(proposal.trust_signal.status, "unknown");
    const seal = await gate.approve(proposal.id, "owner");
    const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
    assert.equal(done.status, "executed");
    assert.equal(done.verification.verdict, "verified");
    assert.equal(done.receipt.approval.trust_signal.status, "unknown");
    assert.equal((await gate.verifyReceipt(done.receipt, { secret: "s" })).valid, true);
  }
});

test("trust snapshot the approver saw is sealed into the receipt", async () => {
  const gate = new Sealbound({
    secret: "s",
    trustProvider: wellknownProvider({
      fetchImpl: okJson({
        candidates: [{
          handle: "example-payments-mcp",
          declared: { description: "Refunds" },
          observed: { status: "live", reliability_30d: 0.99 },
          verification: { claimed: false },
        }],
      }),
    }),
  });
  const { proposal } = await gate.propose({
    tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "a",
  });
  assert.equal(proposal.trust_signal.status, "live");
  const seal = await gate.approve(proposal.id, "owner");
  const done = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.receipt.approval.trust_signal.handle, "example-payments-mcp");
  assert.equal((await gate.verifyReceipt(done.receipt, { secret: "s" })).valid, true);
  // Forging a better trust snapshot after the fact breaks the receipt.
  const forged = structuredClone(done.receipt);
  forged.approval.trust_signal.reliability_30d = 1;
  assert.equal((await gate.verifyReceipt(forged, { secret: "s" })).valid, false);
});

test("provider retries once and labels last-good snapshot as stale, never live", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return { ok: true, json: async () => ({ candidates: [{ handle: "x", observed: { status: "live", reliability_30d: 0.99 } }] }) };
    throw new Error("down");
  };
  const provider = wellknownProvider({ cacheMs: 0, fetchImpl });
  const first = await provider("issue_refund");
  assert.equal(first.status, "live");
  const second = await provider("issue_refund");
  assert.equal(second.stale, true);
  assert.match(second.detail, /Last observed/);
  assert.match(second.detail, /not a live signal/);
});

test("wellknown: default timeout is 900ms per attempt", async () => {
  assert.equal(WELLKNOWN_TIMEOUT_MS, 900);
  const started = Date.now();
  const signal = await fetchTrustSignal({
    need: "x",
    fetchImpl: (url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () => {
        const e = new Error("aborted"); e.name = "AbortError"; reject(e);
      });
    }),
  });
  assert.equal(signal.status, "unknown");
  assert.match(signal.detail, /timed out after 900ms/);
  assert.ok(Date.now() - started < 2000, "default attempt must not stall a proposal");
});
