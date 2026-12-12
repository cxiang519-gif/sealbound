// Worker fetch handler driven in Node: full API flow, session isolation,
// bucket expiry/cap, and UI sync. No network, no Cloudflare account.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createWorker } from "../src/worker.js";
import { INDEX_HTML } from "../src/ui.js";
import { runSmoke } from "../scripts/wellknown-smoke.mjs";

// trustProvider null = Wellknown off; these tests never touch the network.
const makeWorker = (opts = {}) => createWorker({ secret: "test-secret", trustProvider: null, ...opts });

function client(worker) {
  let cookie = null;
  return async (method, path, body) => {
    const res = await worker.fetch(new Request(`https://demo.example${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }));
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* HTML */ }
    return { status: res.status, json, text, setCookie };
  };
}

test("worker: UI served, session cookie issued, full approval flow over fetch", async () => {
  const api = client(makeWorker());
  const home = await api("GET", "/");
  assert.equal(home.status, 200);
  assert.match(home.text, /Sealbound/);
  assert.match(home.setCookie, /^sb_session=[a-f0-9]{32};/);
  assert.match(home.setCookie, /HttpOnly/);

  const read = await api("POST", "/api/propose", { tool: "lookup_order", args: { order_id: "ord_1001" }, agent: "a" });
  assert.equal(read.json.status, "executed");

  const { json: proposed } = await api("POST", "/api/propose", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "a" });
  assert.equal(proposed.status, "pending_approval");
  assert.equal(proposed.proposal.trust_signal.status, "unknown"); // provider off

  const { json: seal } = await api("POST", "/api/approve", { proposal_id: proposed.proposal.id, approver: "human" });
  const tampered = await api("POST", "/api/execute", { seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 50000 } });
  assert.equal(tampered.json.status, "rejected");
  assert.equal(tampered.json.reason, "tampered");

  const done = await api("POST", "/api/execute", { seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(done.json.status, "executed");
  assert.equal(done.json.verification.verdict, "verified");

  const replay = await api("POST", "/api/execute", { seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(replay.json.reason, "replay");

  const verify = await api("POST", "/api/verify-receipt", { receipt: done.json.receipt });
  assert.equal(verify.json.valid, true);

  const audit = await api("GET", "/api/verify-audit");
  assert.equal(audit.json.valid, true);

  const state = await api("GET", "/api/state");
  assert.equal(state.json.sandbox.store.balance_cents, 500_000 - 5_000);
});

test("worker: attack bench, reject, false claim, reset, forbidden", async () => {
  const api = client(makeWorker());
  for (const name of ["tamper", "replay", "expired", "falseClaim"]) {
    const { status, json } = await api("POST", `/api/attack/${name}`, {});
    assert.equal(status, 200, name);
    assert.ok(json.attempt, name);
  }
  const { json: p } = await api("POST", "/api/propose", { tool: "delete_files", args: { paths: ["notes/keep-me.txt"] }, agent: "a" });
  const rejected = await api("POST", "/api/reject", { proposal_id: p.proposal.id, approver: "human" });
  assert.equal(rejected.json.status, "rejected_by_human");

  const forbidden = await api("POST", "/api/propose", { tool: "purge_database", args: {}, agent: "a" });
  assert.equal(forbidden.json.status, "forbidden");

  const reset = await api("POST", "/api/reset", {});
  assert.equal(reset.json.ok, true);
  const state = await api("GET", "/api/state");
  assert.equal(state.json.sandbox.store.balance_cents, 500_000);
  // Reset re-seeds one pending demo proposal so the inbox is never empty.
  assert.equal(state.json.proposals.length, 1);
  assert.equal(state.json.proposals[0].status, "pending");
  assert.equal(state.json.proposals[0].agent, "support-agent");
});

test("worker: sessions are isolated sandboxes", async () => {
  const worker = makeWorker();
  const alice = client(worker);
  const bob = client(worker);
  const { json: p } = await alice("POST", "/api/propose", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "a" });
  const { json: seal } = await alice("POST", "/api/approve", { proposal_id: p.proposal.id, approver: "alice" });
  await alice("POST", "/api/execute", { seal_id: seal.id, tool: seal.tool, args: seal.args });

  const bobState = await bob("GET", "/api/state");
  assert.equal(bobState.json.sandbox.store.balance_cents, 500_000); // untouched
  // Bob sees only his own seeded demo proposal, none of Alice's activity.
  assert.equal(bobState.json.proposals.length, 1);
  assert.equal(bobState.json.proposals[0].agent, "support-agent");
  assert.equal(bobState.json.receipts.length, 0);
  // Bob cannot spend Alice's seal: it does not exist in his bucket.
  const cross = await bob("POST", "/api/execute", { seal_id: seal.id, tool: seal.tool, args: seal.args });
  assert.equal(cross.json.reason, "unknown_seal");
  assert.equal(worker.sessionCount(), 2);
});

test("worker: idle buckets expire and bucket count is capped", async () => {
  let t = 1_000_000;
  const worker = makeWorker({ now: () => t, sessionTtlMs: 60_000, maxSessions: 3 });
  const a = client(worker);
  await a("GET", "/api/state");
  assert.equal(worker.sessionCount(), 1);
  t += 61_000; // past TTL
  const b = client(worker);
  await b("GET", "/api/state"); // sweep drops the idle bucket
  assert.equal(worker.sessionCount(), 1);

  for (let i = 0; i < 5; i++) await client(worker)("GET", "/api/state");
  assert.ok(worker.sessionCount() <= 3);
});

test("worker: malformed cookie gets a fresh session; bad JSON and 404 are clean", async () => {
  const worker = makeWorker();
  const res = await worker.fetch(new Request("https://demo.example/api/state", {
    headers: { cookie: "sb_session=../../etc" },
  }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie"), /^sb_session=[a-f0-9]{32};/);

  const bad = await worker.fetch(new Request("https://demo.example/api/propose", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{nope",
  }));
  assert.equal(bad.status, 400);

  const missing = await worker.fetch(new Request("https://demo.example/nope"));
  assert.equal(missing.status, 404);
});

test("ui.js is in sync with public/index.html", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.equal(INDEX_HTML, html, "run: node scripts/build-ui.mjs");
});

test("wellknown smoke: lit / unknown / unreachable verdicts, never throws", async () => {
  const lit = await runSmoke({
    fetchImpl: async () => Response.json({ candidates: [{ handle: "pay-mcp", observed: { status: "live", reliability_30d: 0.99 } }] }),
  });
  assert.equal(lit.verdict, "lit");
  assert.equal(lit.signal.status, "live");
  assert.equal(lit.candidate_count, 1);

  const empty = await runSmoke({ fetchImpl: async () => Response.json({ candidates: [] }) });
  assert.equal(empty.verdict, "unknown");
  assert.equal(empty.reachable, true);

  const down = await runSmoke({ fetchImpl: async () => { throw new Error("fetch failed"); } });
  assert.equal(down.verdict, "unreachable");
  assert.match(down.detail, /unreachable/);

  const http = await runSmoke({ fetchImpl: async () => new Response("no", { status: 429 }) });
  assert.equal(http.verdict, "unreachable");
  assert.equal(http.http_status, 429);
});

// Fake D1 with real CAS semantics: rows carry a version, conditional
// UPDATE ... WHERE version = ? only lands when the version still matches,
// and meta.changes reports whether it did. Reads/writes yield to the
// event loop so concurrent requests genuinely interleave like isolates.
function makeFakeD1() {
  const rows = new Map(); // id -> { state, version, updated_at }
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
        // Unbound statements (ALTER TABLE ... ADD COLUMN version).
        async run() { return this.bind().run(); },
      };
    },
  };
}

test("d1-backed sessions survive across worker instances (isolates)", async () => {
  const db = makeFakeD1();
  const mk = () => createWorker({ trustProvider: null, db });
  const post = (w, path, body, cookie) => w.fetch(new Request("https://demo.example" + path, {
    method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  }));
  const r1 = await post(mk(), "/api/propose", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "a" });
  const cookie = r1.headers.get("set-cookie").split(";")[0];
  const { proposal } = await r1.json();
  // A different instance (fresh isolate, empty memory) must see the proposal.
  const r2 = await post(mk(), "/api/approve", { proposal_id: proposal.id, approver: "human" }, cookie);
  const seal = await r2.json();
  assert.ok(seal.id, JSON.stringify(seal));
  const r3 = await post(mk(), "/api/execute", { seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 } }, cookie);
  const done = await r3.json();
  assert.equal(done.status, "executed");
  assert.equal(done.verification.verdict, "verified");
});

test("d1 CAS: concurrent execution of one seal across isolates executes exactly once", async () => {
  const db = makeFakeD1();
  const mk = () => createWorker({ secret: "test-secret", trustProvider: null, db });
  const post = (w, path, body, cookie) => w.fetch(new Request("https://demo.example" + path, {
    method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  }));
  const r1 = await post(mk(), "/api/propose", { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "a" });
  const cookie = r1.headers.get("set-cookie").split(";")[0];
  const { proposal } = await r1.json();
  const seal = await (await post(mk(), "/api/approve", { proposal_id: proposal.id, approver: "human" }, cookie)).json();
  assert.ok(seal.id, JSON.stringify(seal));

  // Four isolates race the same seal. Exactly one may execute; the CAS
  // losers re-read the winner's snapshot and must come back replay.
  const results = await Promise.all([0, 1, 2, 3].map(async () => {
    const res = await post(mk(), "/api/execute",
      { seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 } }, cookie);
    return res.json();
  }));
  assert.equal(results.filter((r) => r.status === "executed").length, 1, JSON.stringify(results.map((r) => r.status + "/" + (r.reason || ""))));
  assert.equal(results.filter((r) => r.status === "rejected" && r.reason === "replay").length, 3);

  const stateRes = await mk().fetch(new Request("https://demo.example/api/state", { headers: { cookie } }));
  const state = await stateRes.json();
  assert.equal(state.sandbox.store.balance_cents, 500_000 - 5_000); // money moved once
  assert.equal(state.receipts.length, 1);
  assert.equal(state.sandbox.executions.filter((e) => e.tool === "issue_refund").length, 1);
});

test("d1 CAS: concurrent seeded first reads create exactly one demo proposal", async () => {
  const db = makeFakeD1();
  const mk = () => createWorker({ secret: "test-secret", trustProvider: null, db });
  const cookie = "sb_session=" + "a".repeat(32);
  const get = () => mk().fetch(new Request("https://demo.example/api/state", { headers: { cookie } }))
    .then((r) => r.json());
  const [s1, s2] = await Promise.all([get(), get()]);
  assert.equal(s1.proposals.length, 1);
  assert.equal(s2.proposals.length, 1);
  assert.equal(s1.proposals[0].id, s2.proposals[0].id); // same seeded card, not two
});
