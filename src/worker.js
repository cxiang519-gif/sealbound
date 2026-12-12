// Cloudflare Workers entry: demo UI + JSON API + remote MCP endpoint
// (POST /mcp, JSON-RPC 2.0), one isolated sandbox per visitor session,
// persisted in D1 when bound so isolates share state (in-memory buckets
// are the fallback). No accounts, no personal data: the session id is a
// random cookie value (or Mcp-Session-Id header for MCP hosts that do
// not keep cookies) that only selects the sandbox.
//
// Deploy (see README "Deploy"): wrangler deploy, with the Cloudflare token
// supplied via environment variable — never committed to this repo.
// Optional Worker vars/secrets: SEALBOUND_SECRET (signing secret),
// SEALBOUND_APPROVER_TOKEN (when set, /api/approve + /api/reject require
// it — production posture; unset = public demo, approval unauthenticated
// inside each visitor's own sandbox and labelled as such),
// SEALBOUND_WELLKNOWN=off (disable the Wellknown trust lookup).
import { Sealbound } from "./core.js";
import { createApi } from "./api.js";
import { wellknownProvider } from "./wellknown.js";
import { handleMcpRequest, MCP_TOOLS, MCP_DEMO_NOTE } from "./mcp-tools.js";
import { INDEX_HTML } from "./ui.js";

const COOKIE = "sb_session";
const SESSION_ID_RE = /^[a-f0-9]{32}$/;
const DEFAULT_TTL_MS = 30 * 60 * 1000; // idle bucket lifetime
const DEFAULT_MAX_SESSIONS = 200;

const newSessionId = () =>
  [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

function sessionIdFrom(request) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE) {
      const value = rest.join("=");
      if (SESSION_ID_RE.test(value)) return value;
    }
  }
  // MCP hosts often do not persist cookies; the streamable-HTTP
  // Mcp-Session-Id header carries the same sandbox selector instead.
  const mcpSession = request.headers.get("mcp-session-id") || "";
  if (SESSION_ID_RE.test(mcpSession)) return mcpSession;
  return null;
}

// Factory so tests can drive the exact fetch handler in Node with a fake
// clock / trust provider, without any Cloudflare account or network.
export function createWorker({
  secret = null,
  approverToken = null,
  trustProvider = undefined, // undefined = Wellknown on; null = off
  now = () => Date.now(),
  sessionTtlMs = DEFAULT_TTL_MS,
  maxSessions = DEFAULT_MAX_SESSIONS,
  db = null, // optional D1 binding: persist each session's sandbox in a row,
  // so requests landing on different Worker isolates see the same state.
} = {}) {
  const provider = trustProvider === undefined ? wellknownProvider() : trustProvider;
  const sessions = new Map(); // id -> { handleApi, lastSeen }
  let versionColumnReady = null; // promise, once per isolate

  // D1 snapshots carry a version column for compare-and-swap writes.
  // Older deployments created sessions(id, state, updated_at) without it;
  // add it in place (existing rows default to version 0). Without CAS,
  // two isolates could both read one snapshot, both execute the same
  // seal, and both write back — single-use would not hold in deployment.
  function ensureVersionColumn() {
    if (!versionColumnReady) {
      versionColumnReady = (async () => {
        try {
          await db.prepare("ALTER TABLE sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 0").run();
        } catch (err) {
          if (!/duplicate column|already exists/i.test(String(err.message || err))) throw err;
        }
      })();
    }
    return versionColumnReady;
  }

  function sweep(t) {
    for (const [id, s] of sessions) {
      if (t - s.lastSeen > sessionTtlMs) sessions.delete(id);
    }
    // Cap: evict least-recently-seen buckets first (Map keeps insert order;
    // lastSeen is refreshed by re-inserting on each request below).
    while (sessions.size > maxSessions) {
      sessions.delete(sessions.keys().next().value);
    }
  }

  function bucketFor(id, t) {
    let bucket = sessions.get(id);
    if (bucket) sessions.delete(id); // re-insert to mark most-recently-seen
    else {
      const gate = new Sealbound({ secret, now, trustProvider: provider });
      bucket = { gate, handleApi: createApi(gate, { approverToken }) };
    }
    bucket.lastSeen = t;
    sessions.set(id, bucket);
    return bucket;
  }

  async function fetch(request) {
    const t = now();
    sweep(t);
    let id = sessionIdFrom(request);
    if (!id) id = newSessionId();
    const bucket = bucketFor(id, t);
    sweep(t); // enforce the cap after adding (current bucket is newest, kept)
    const cookie = `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(sessionTtlMs / 1000)}`;
    const headers = { "set-cookie": cookie, "mcp-session-id": id };

    // One dispatch for the JSON API and the remote MCP endpoint, so both
    // run against the same session sandbox and the same D1 CAS path.
    // Returns { status, body } (body null = 202, notification accepted)
    // or null when the path is not a known route.
    async function dispatch(method, pathname, body, headersIn) {
      if (pathname === "/mcp") {
        if (method === "GET") {
          return { status: 200, body: {
            name: "sealbound",
            transport: "streamable-http (JSON-RPC 2.0 over POST, no server push)",
            endpoint: "POST /mcp",
            methods: ["initialize", "notifications/initialized", "tools/list", "tools/call", "ping"],
            tools: MCP_TOOLS.map((t) => t.name),
            session: "Send the Mcp-Session-Id response header (or the sb_session cookie) back on every request to stay in the same isolated sandbox.",
            approval: approverToken
              ? "approve_action requires the operator-held approver token (x-approver-token header or approver_token argument)."
              : MCP_DEMO_NOTE,
            demo: "https://sealbound.cxiang519.workers.dev/",
            repository: "https://github.com/cxiang519-gif/sealbound",
          } };
        }
        if (method !== "POST") return { status: 405, body: { error: "method not allowed: POST JSON-RPC to /mcp" } };
        const opts = { approverToken, demoMode: !approverToken, headers: headersIn };
        if (Array.isArray(body)) {
          const out = [];
          for (const req of body) {
            const res = await handleMcpRequest(bucket.gate, req, opts);
            if (res) out.push(res);
          }
          return out.length ? { status: 200, body: out } : { status: 202, body: null };
        }
        const res = await handleMcpRequest(bucket.gate, body, opts);
        return res ? { status: 200, body: res } : { status: 202, body: null };
      }
      return bucket.handleApi(method, pathname, body, headersIn);
    }
    const respond = (result) => result.body === null
      ? new Response(null, { status: result.status, headers })
      : Response.json(result.body, { status: result.status, headers });

    try {
      const url = new URL(request.url);
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        return new Response(INDEX_HTML, {
          headers: { ...headers, "content-type": "text/html; charset=utf-8" },
        });
      }
      let body = {};
      if (request.method === "POST") {
        const text = await request.text();
        if (text) {
          try { body = JSON.parse(text); }
          catch {
            if (url.pathname === "/mcp") {
              return Response.json(
                { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error: invalid JSON" } },
                { status: 400, headers });
            }
            return Response.json({ error: "invalid JSON body" }, { status: 400, headers });
          }
        }
      }
      const headersIn = Object.fromEntries(request.headers);
      const stateful = url.pathname.startsWith("/api/") || url.pathname === "/mcp";
      if (!(db && stateful)) {
        const result = await dispatch(request.method, url.pathname, body, headersIn);
        if (result) return respond(result);
        return Response.json({ error: "not found" }, { status: 404, headers });
      }
      await ensureVersionColumn();
      if (!secret) {
        // No env secret: share one generated secret via D1 so seals made
        // on one isolate verify on another. Never a known default.
        const srow = await db.prepare("SELECT state FROM sessions WHERE id = ?").bind("__secret__").first();
        if (srow) bucket.gate.secret = srow.state;
        else {
          await db.prepare("INSERT OR IGNORE INTO sessions (id, state, updated_at, version) VALUES (?, ?, ?, 0)")
            .bind("__secret__", bucket.gate.secret, t).run();
          const again = await db.prepare("SELECT state FROM sessions WHERE id = ?").bind("__secret__").first();
          if (again) bucket.gate.secret = again.state;
        }
      }
      // Compare-and-swap loop: read snapshot+version, run the request
      // against that snapshot, write back only WHERE version still
      // matches. On conflict another isolate committed first, so re-read
      // and re-run the whole request against the winning state — e.g. a
      // concurrent second execution of one seal re-reads seal.used=true
      // and is rejected as replay instead of executing twice. Side
      // effects of a losing attempt live only in this isolate's discarded
      // gate copy (built-in sandbox); the persisted state moves once.
      // Bounded, but generous: even replay rejections append audit
      // entries, so N concurrent attempts need up to N CAS rounds.
      const MAX_ATTEMPTS = 10;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const row = await db.prepare("SELECT state, version FROM sessions WHERE id = ?").bind(id).first();
        if (row) bucket.gate.restore(row.state);
        else bucket.gate.reset();
        const result = await dispatch(request.method, url.pathname, body, headersIn);
        if (!result) return Response.json({ error: "not found" }, { status: 404, headers });
        // Persist on reads too: GET /api/state may seed the demo proposal,
        // and it must survive landing on another isolate (seeded write
        // goes through the same CAS). Unchanged snapshots skip the write.
        const nextState = bucket.gate.serialize();
        if (row && nextState === row.state) {
          return respond(result);
        }
        let write;
        if (row) {
          write = await db.prepare(
            "UPDATE sessions SET state = ?, updated_at = ?, version = version + 1 WHERE id = ? AND version = ?"
          ).bind(nextState, t, id, row.version ?? 0).run();
        } else {
          write = await db.prepare(
            "INSERT OR IGNORE INTO sessions (id, state, updated_at, version) VALUES (?, ?, ?, 1)"
          ).bind(id, nextState, t).run();
        }
        const changes = write?.meta?.changes ?? write?.changes ?? 0;
        if (changes > 0) return respond(result);
        // Lost the race: jitter, then re-read the winner's snapshot and retry.
        await new Promise((r) => setTimeout(r, Math.random() * 10 * attempt));
      }
      return Response.json(
        { error: "concurrent update conflict: session changed under this request; retry" },
        { status: 409, headers });
    } catch (err) {
      return Response.json({ error: String(err.message || err) }, { status: 400, headers });
    }
  }

  return { fetch, sessionCount: () => sessions.size };
}

export default {
  fetch(request, env = {}) {
    // One handler per isolate; rebuilt if env bindings change identity is
    // not a concern — env is fixed for the life of the isolate.
    if (!this._handler) {
      this._handler = createWorker({
        secret: env.SEALBOUND_SECRET || null,
        approverToken: env.SEALBOUND_APPROVER_TOKEN || null,
        trustProvider: env.SEALBOUND_WELLKNOWN === "off" ? null : undefined,
        db: env.DB || null,
      });
    }
    return this._handler.fetch(request);
  },
};
