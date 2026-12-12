// Remote MCP endpoint (POST /mcp on the Worker): JSON-RPC initialize /
// tools/list / tools/call full chain, tamper rejection, approver-token
// gating, demo disclosure, session isolation, D1 CAS path. No network.
import test from "node:test";
import assert from "node:assert/strict";
import { createWorker } from "../src/worker.js";
import { MCP_TOOLS } from "../src/mcp-tools.js";

const makeWorker = (opts = {}) => createWorker({ secret: "test-secret", trustProvider: null, ...opts });

// MCP client that keeps the session like a real host: Mcp-Session-Id header
// (no cookies), exactly what streamable-HTTP hosts do.
function mcpClient(worker, extraHeaders = {}) {
  let sessionId = null;
  let nextId = 1;
  async function rpc(method, params, headers = {}) {
    const isNotification = method.startsWith("notifications/");
    const res = await worker.fetch(new Request("https://demo.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        ...extraHeaders, ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(isNotification ? {} : { id: nextId++ }), method, params }),
    }));
    sessionId = res.headers.get("mcp-session-id") || sessionId;
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, sessionId };
  }
  async function call(name, args, headers) {
    const { json } = await rpc("tools/call", { name, arguments: args }, headers);
    assert.equal(json.jsonrpc, "2.0");
    const text = json.result.content[0].text;
    return { isError: json.result.isError === true, value: json.result.isError ? text : JSON.parse(text) };
  }
  return { rpc, call, session: () => sessionId };
}

test("remote mcp: initialize, notification 202, ping, tools/list has the shared 6 tools", async () => {
  const mcp = mcpClient(makeWorker());
  const init = await mcp.rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test-host", version: "1" } });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, "2025-03-26");
  assert.equal(init.json.result.serverInfo.name, "sealbound");
  assert.match(init.sessionId, /^[a-f0-9]{32}$/);

  const note = await mcp.rpc("notifications/initialized", {});
  assert.equal(note.status, 202);
  assert.equal(note.json, null);

  const ping = await mcp.rpc("ping", {});
  assert.deepEqual(ping.json.result, {});

  const list = await mcp.rpc("tools/list", {});
  assert.deepEqual(list.json.result.tools.map((t) => t.name), MCP_TOOLS.map((t) => t.name));
  assert.equal(list.json.result.tools.length, 6);

  const unknown = await mcp.rpc("resources/list", {});
  assert.equal(unknown.json.error.code, -32601);
});

test("remote mcp: propose -> approve (demo disclosed) -> tamper rejected -> execute -> claim verified", async () => {
  const mcp = mcpClient(makeWorker()); // no approver token = public demo posture
  await mcp.rpc("initialize", { protocolVersion: "2025-03-26" });

  const read = await mcp.call("propose_action", { tool: "lookup_order", args: { order_id: "ord_1001" }, agent: "remote-agent" });
  assert.equal(read.value.status, "executed");

  const proposed = await mcp.call("propose_action", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "remote-agent" });
  assert.equal(proposed.value.status, "pending_approval");
  const proposalId = proposed.value.proposal.id;

  // Self-approval by name is refused even in demo mode.
  const self = await mcp.call("approve_action", { proposal_id: proposalId, approver: "remote-agent" });
  assert.equal(self.isError, true);
  assert.match(self.value, /separation of duties|own proposal/i);

  const seal = await mcp.call("approve_action", { proposal_id: proposalId, approver: "human" });
  assert.ok(seal.value.id, JSON.stringify(seal.value));
  assert.equal(seal.value.demo_mode, true); // unauthenticated demo approval is disclosed
  assert.match(seal.value.warning, /demo mode/);

  const tampered = await mcp.call("execute_approved", { seal_id: seal.value.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 50000 } });
  assert.equal(tampered.value.status, "rejected");
  assert.equal(tampered.value.reason, "tampered");

  const done = await mcp.call("execute_approved", { seal_id: seal.value.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 } });
  assert.equal(done.value.status, "executed");
  assert.equal(done.value.verification.verdict, "verified");

  const claim = await mcp.call("claim_completion", { proposal_id: proposalId, claim: "Refund of $50.00 done." });
  assert.equal(claim.value.verification.verdict, "verified");

  const verify = await mcp.call("verify_receipt", { receipt: done.value.receipt });
  assert.equal(verify.value.valid, true);

  const state = await mcp.call("get_state", {});
  assert.equal(state.value.sandbox.store.balance_cents, 500_000 - 5_000);
});

test("remote mcp: approver token configured -> header or argument required, wrong token refused", async () => {
  const worker = makeWorker({ approverToken: "operator-secret" });
  const mcp = mcpClient(worker);
  const proposed = await mcp.call("propose_action", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "remote-agent" });
  const proposalId = proposed.value.proposal.id;

  const noToken = await mcp.call("approve_action", { proposal_id: proposalId, approver: "human" });
  assert.equal(noToken.isError, true);
  assert.match(noToken.value, /approver token required/);

  const wrong = await mcp.call("approve_action", { proposal_id: proposalId, approver: "human", approver_token: "guessed" });
  assert.equal(wrong.isError, true);

  const byHeader = await mcp.call("approve_action", { proposal_id: proposalId, approver: "human" }, { "x-approver-token": "operator-secret" });
  assert.ok(byHeader.value.id, JSON.stringify(byHeader.value));
  assert.equal(byHeader.value.demo_mode, undefined);
});

test("remote mcp: sessions are isolated sandboxes; GET /mcp explains the endpoint", async () => {
  const worker = makeWorker();
  const a = mcpClient(worker);
  const b = mcpClient(worker);
  const proposed = await a.call("propose_action", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "a" });
  const bState = await b.call("get_state", {});
  assert.equal(bState.value.proposals.length, 0); // b cannot see a's proposal
  const bApprove = await b.call("approve_action", { proposal_id: proposed.value.proposal.id, approver: "human" });
  assert.equal(bApprove.isError, true);

  const info = await worker.fetch(new Request("https://demo.example/mcp"));
  assert.equal(info.status, 200);
  const body = await info.json();
  assert.equal(body.endpoint, "POST /mcp");
  assert.equal(body.tools.length, 6);
  assert.match(body.approval, /demo mode/);
  assert.match(info.headers.get("mcp-session-id"), /^[a-f0-9]{32}$/);

  const bad = await worker.fetch(new Request("https://demo.example/mcp", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{not json",
  }));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32700);
});

// Minimal fake D1 with true CAS semantics (same shape as worker.test.js).
function makeFakeD1() {
  const rows = new Map();
  let hasVersion = false;
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return {
    rows,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              const row = rows.get(args[0]);
              const snapshot = row ? { state: row.state, version: row.version } : null;
              await tick();
              return snapshot;
            },
            async run() {
              await tick();
              if (/^ALTER TABLE/.test(sql)) {
                if (hasVersion) throw new Error("duplicate column name: version");
                hasVersion = true;
                return { meta: { changes: 0 } };
              }
              if (/^INSERT OR IGNORE/.test(sql)) {
                const [id, state, updated_at] = args;
                if (rows.has(id)) return { meta: { changes: 0 } };
                const version = Number(sql.match(/VALUES \(\?, \?, \?, (\d+)\)/)[1]);
                rows.set(id, { state, version, updated_at });
                return { meta: { changes: 1 } };
              }
              if (/^UPDATE sessions SET state/.test(sql)) {
                const [state, updated_at, id, version] = args;
                const row = rows.get(id);
                if (!row || row.version !== version) return { meta: { changes: 0 } };
                rows.set(id, { state, version: version + 1, updated_at });
                return { meta: { changes: 1 } };
              }
              throw new Error(`fake D1: unhandled SQL: ${sql}`);
            },
          };
        },
        async run() { return this.bind().run(); },
      };
    },
  };
}

test("remote mcp: D1-backed session survives across isolates; concurrent seal executes once", async () => {
  const db = makeFakeD1();
  const mk = () => createWorker({ secret: "test-secret", trustProvider: null, db });
  // Each call lands on a fresh isolate; only the session id + D1 carry state.
  let sessionId = null;
  async function call(name, args) {
    const res = await mk().fetch(new Request("https://demo.example/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    sessionId = res.headers.get("mcp-session-id") || sessionId;
    const json = await res.json();
    return JSON.parse(json.result.content[0].text);
  }
  const proposed = await call("propose_action", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "remote-agent" });
  const seal = await call("approve_action", { proposal_id: proposed.proposal.id, approver: "human" });
  assert.ok(seal.id, JSON.stringify(seal));

  const results = await Promise.all([0, 1, 2, 3].map(() =>
    call("execute_approved", { seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 } })));
  assert.equal(results.filter((r) => r.status === "executed").length, 1, JSON.stringify(results.map((r) => r.status)));
  assert.equal(results.filter((r) => r.status === "rejected" && r.reason === "replay").length, 3);

  const state = await call("get_state", {});
  assert.equal(state.sandbox.store.balance_cents, 500_000 - 5_000);
});
