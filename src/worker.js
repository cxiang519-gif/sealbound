// Cloudflare Workers entry: demo UI + JSON API, one isolated sandbox per
// visitor session, persisted in D1 when bound so isolates share state
// (in-memory buckets are the fallback). No accounts, no personal data:
// the session id is a random cookie value that only selects the sandbox.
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
    const headers = { "set-cookie": cookie };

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
          catch { return Response.json({ error: "invalid JSON body" }, { status: 400, headers }); }
        }
      }
      if (db && url.pathname.startsWith("/api/")) {
        if (!secret) {
          // No env secret: share one generated secret via D1 so seals made
          // on one isolate verify on another. Never a known default.
          const srow = await db.prepare("SELECT state FROM sessions WHERE id = ?").bind("__secret__").first();
          if (srow) bucket.gate.secret = srow.state;
          else {
            await db.prepare("INSERT OR IGNORE INTO sessions (id, state, updated_at) VALUES (?, ?, ?)")
              .bind("__secret__", bucket.gate.secret, t).run();
            const again = await db.prepare("SELECT state FROM sessions WHERE id = ?").bind("__secret__").first();
            if (again) bucket.gate.secret = again.state;
          }
        }
        const row = await db.prepare("SELECT state FROM sessions WHERE id = ?").bind(id).first();
        if (row) bucket.gate.restore(row.state);
        else bucket.gate.reset();
      }
      const headersIn = Object.fromEntries(request.headers);
      const result = await bucket.handleApi(request.method, url.pathname, body, headersIn);
      // Persist on reads too: GET /api/state may seed the demo proposal,
      // and it must survive landing on another isolate.
      if (db && url.pathname.startsWith("/api/") && result) {
        await db.prepare(
          "INSERT INTO sessions (id, state, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at"
        ).bind(id, bucket.gate.serialize(), t).run();
      }
      if (result) return Response.json(result.body, { status: result.status, headers });
      return Response.json({ error: "not found" }, { status: 404, headers });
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
