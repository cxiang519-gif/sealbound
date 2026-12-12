// Sealbound core — runtime-agnostic (Node 24 / Cloudflare Workers).
// Only dependency: WebCrypto (globalThis.crypto.subtle), present in both.
// Money is integer cents everywhere; no floats cross the seal boundary.

const enc = new TextEncoder();

export function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256(text) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}

const id = (prefix) => prefix + "_" + [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");

// Identity normalization for separation-of-duties comparison: NFKC folds
// fullwidth/compatibility variants, zero-width and control characters are
// stripped, common Cyrillic/Greek homoglyphs fold to their Latin lookalikes,
// then trim + case-fold. Display names are kept as given; only comparison
// is normalized. This is a name check, not authentication — the approver
// token (MCP / production HTTP) is the real gate.
const CONFUSABLES = {
  "\u0430": "a", "\u0435": "e", "\u043e": "o", "\u0440": "p", "\u0441": "c",
  "\u0445": "x", "\u0443": "y", "\u0456": "i", "\u0458": "j", "\u0455": "s",
  "\u04bb": "h", "\u043a": "k", "\u043c": "m", "\u0442": "t", "\u0432": "b",
  "\u0410": "a", "\u0412": "b", "\u0415": "e", "\u041a": "k", "\u041c": "m",
  "\u041d": "h", "\u041e": "o", "\u0420": "p", "\u0421": "c", "\u0422": "t",
  "\u0425": "x", "\u0406": "i", "\u0408": "j", "\u0405": "s",
  "\u03b1": "a", "\u03bf": "o", "\u03c1": "p", "\u03c4": "t", "\u03c7": "x",
  "\u03bd": "v", "\u03b9": "i", "\u03ba": "k", "\u0391": "a", "\u0392": "b",
  "\u0395": "e", "\u0397": "h", "\u0399": "i", "\u039a": "k", "\u039c": "m",
  "\u039d": "n", "\u039f": "o", "\u03a1": "p", "\u03a4": "t", "\u03a7": "x",
  "\u0396": "z",
};
export function normalizeIdentity(name) {
  return String(name)
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\ufeff\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/[\u0370-\u04ff]/g, (ch) => CONFUSABLES[ch] ?? ch)
    .trim()
    .toLowerCase();
}
const validIdentity = (name) => typeof name === "string" && normalizeIdentity(name).length > 0;

// Tool registry: risk tiers. read = flows, approval = sealed, forbidden = never.
export const TOOLS = {
  lookup_order:    { risk: "read",      label: "Look up order" },
  issue_refund:    { risk: "approval",  label: "Issue refund" },
  delete_files:    { risk: "approval",  label: "Delete files" },
  send_email:      { risk: "approval",  label: "Send email" },
  update_record:   { risk: "approval",  label: "Update customer record" },
  transfer_funds:  { risk: "approval",  label: "Transfer funds" },
  purge_database:  { risk: "forbidden", label: "Purge entire database" },
};
const REFUND_CEILING_CENTS = 100_000; // $1,000 hard ceiling, above = forbidden
export const TTL_MIN_SECONDS = 10;
export const TTL_MAX_SECONDS = 600;
const clampTtl = (ttl) =>
  Number.isFinite(ttl) ? Math.min(TTL_MAX_SECONDS, Math.max(TTL_MIN_SECONDS, ttl)) : 120;
const has = (obj, key) => typeof key === "string" && Object.hasOwn(obj, key);

function seedSandbox() {
  return {
    store: { name: "Demo Store", balance_cents: 500_000 },
    customers: {
      cust_ada: { name: "Ada Lovelace", email: "ada@example.com", tier: "standard", address: "12 Analytical Way", balance_cents: 12_000, record_version: 1 },
      cust_ben: { name: "Ben Bitdiddle", email: "ben@example.com", tier: "standard", address: "9 Lambda Lane", balance_cents: 8_500, record_version: 1 },
    },
    accounts: {
      acct_ops: { name: "Operations", balance_cents: 100_000 },
      acct_vendor: { name: "Vendor payable", balance_cents: 5_000 },
    },
    outbox: [],
    // Execution ledger: one entry per action actually executed through
    // the gate, bound to the sealed intent id. claimCompletion requires
    // an entry for *this* proposal, so another action that happens to
    // push the world to the expected state cannot verify a false claim.
    executions: [],
    orders: {
      ord_1001: { customer: "cust_ada", item: "Mechanical keyboard", total_cents: 12_900, refunded_cents: 0, status: "delivered" },
      ord_1002: { customer: "cust_ben", item: "USB-C hub", total_cents: 4_900, refunded_cents: 0, status: "delivered" },
    },
    files: {
      "reports/q3-draft.txt": "Quarterly draft — do not ship.",
      "reports/old-export.csv": "id,total\n1,42\n",
      "notes/keep-me.txt": "Important notes.",
    },
  };
}

// ---- Declarative HTTP tools (registerHttpTool) ---------------------------
// Config is pure JSON: URL/body templates reference proposal args as
// {arg} or {args.arg}; preview/verify fields map names to JSON paths in
// the response ("data.balance_cents"); verify.expect maps a field name to
// a literal or a small safe expression over `before.<field>` and
// `args.<path>` with + - * / and parentheses, e.g.
// "before.balance_cents - args.amount_cents". No eval, no other identifiers.

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

function httpTemplateValue(template, args) {
  if (typeof template === "string") {
    const exact = template.match(/^\{(?:args\.)?([\w.]+)\}$/);
    if (exact) return jsonPath(args, exact[1]); // preserve type (numbers stay numbers)
    return template.replace(/\{(?:args\.)?([\w.]+)\}/g, (_, path) => {
      const v = jsonPath(args, path);
      if (v === undefined) throw new Error(`template references missing arg: ${path}`);
      return String(v);
    });
  }
  if (Array.isArray(template)) return template.map((v) => httpTemplateValue(v, args));
  if (template && typeof template === "object") {
    return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, httpTemplateValue(v, args)]));
  }
  return template;
}

function httpUrl(template, args) {
  const url = template.replace(/\{(?:args\.)?([\w.]+)\}/g, (_, path) => {
    const v = jsonPath(args, path);
    if (v === undefined) throw new Error(`url template references missing arg: ${path}`);
    return encodeURIComponent(String(v));
  });
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error(`http tool url must be http(s): ${template}`);
  return url;
}

function jsonPath(obj, path) {
  const clean = String(path).replace(/^\$\.?/, "");
  if (!clean) return obj;
  let cur = obj;
  for (const key of clean.split(".")) {
    if (cur === null || typeof cur !== "object" || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

// Safe arithmetic/string expression: numbers, quoted strings, true/false/
// null, before.<field>, args.<path>, + - * /, parentheses, unary minus.
function evalExpect(expr, { before, args }) {
  if (typeof expr !== "string") return expr; // literal number/boolean/null
  // A bare word (no before./args. reference, no operator) is a literal
  // string, e.g. expect: { status: "paid" }.
  if (/^[A-Za-z][\w -]*$/.test(expr.trim()) && !["true", "false", "null"].includes(expr.trim())) return expr;
  const tokens = expr.match(/\s*(?:\d+(?:\.\d+)?|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_][\w.]*|[+\-*/()])/g);
  if (!tokens || tokens.join("").replace(/\s/g, "") !== expr.replace(/\s/g, "")) {
    throw new Error(`invalid expect expression: ${expr}`);
  }
  const toks = tokens.map((t) => t.trim());
  let pos = 0;
  const peek = () => toks[pos];
  function primary() {
    const t = toks[pos++];
    if (t === undefined) throw new Error(`invalid expect expression: ${expr}`);
    if (t === "(") { const v = additive(); if (toks[pos++] !== ")") throw new Error(`invalid expect expression: ${expr}`); return v; }
    if (t === "-") return -primary();
    if (/^\d/.test(t)) return Number(t);
    if (t.startsWith('"') || t.startsWith("'")) return JSON.parse(t.startsWith("'") ? `"${t.slice(1, -1).replace(/"/g, '\\"')}"` : t);
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null") return null;
    if (t.startsWith("before.")) {
      const v = jsonPath(before, t.slice(7));
      if (v === undefined) throw new Error(`expect references unknown before field: ${t}`);
      return v;
    }
    if (t.startsWith("args.")) {
      const v = jsonPath(args, t.slice(5));
      if (v === undefined) throw new Error(`expect references missing arg: ${t}`);
      return v;
    }
    throw new Error(`expect expression may only use before.* and args.*: ${t}`);
  }
  function multiplicative() {
    let v = primary();
    while (peek() === "*" || peek() === "/") { const op = toks[pos++]; const r = primary(); v = op === "*" ? v * r : v / r; }
    return v;
  }
  function additive() {
    let v = multiplicative();
    while (peek() === "+" || peek() === "-") { const op = toks[pos++]; const r = multiplicative(); v = op === "+" ? v + r : v - r; }
    return v;
  }
  const value = additive();
  if (pos !== toks.length) throw new Error(`invalid expect expression: ${expr}`);
  return value;
}

function validateHttpStep(name, stepName, step, { needFields = false } = {}) {
  if (!step || typeof step !== "object" || Array.isArray(step)) {
    throw new Error(`registerHttpTool ${name}: ${stepName} config object required`);
  }
  const method = String(step.method || "GET").toUpperCase();
  if (!HTTP_METHODS.includes(method)) throw new Error(`registerHttpTool ${name}: ${stepName}.method must be one of ${HTTP_METHODS.join("/")}`);
  if (typeof step.url !== "string" || !step.url) throw new Error(`registerHttpTool ${name}: ${stepName}.url template required`);
  // Validate URL shape now (placeholders stand in as a dummy segment).
  httpUrl(step.url.replace(/\{(?:args\.)?[\w.]+\}/g, "x"), {});
  if (step.headers !== undefined && (typeof step.headers !== "object" || Array.isArray(step.headers))) {
    throw new Error(`registerHttpTool ${name}: ${stepName}.headers must be an object`);
  }
  if (needFields) {
    if (!step.fields || typeof step.fields !== "object" || Array.isArray(step.fields) || !Object.keys(step.fields).length) {
      throw new Error(`registerHttpTool ${name}: ${stepName}.fields must map field names to JSON paths`);
    }
    for (const [field, path] of Object.entries(step.fields)) {
      if (typeof path !== "string" || !path) throw new Error(`registerHttpTool ${name}: ${stepName}.fields.${field} must be a JSON path string`);
    }
  }
  return { ...step, method };
}

export class Sealbound {
  constructor({ secret = null, now = () => Date.now(), trustProvider = null } = {}) {
    // No known default secret: unset means a fresh random per-process
    // secret, so receipts cannot be forged from the public source.
    // Set SEALBOUND_SECRET for a stable secret across restarts/isolates.
    this.secret = secret || [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.now = now;
    // Optional: async (tool, args) -> trust signal shown on the approval
    // card and sealed into the receipt (e.g. Wellknown observed status).
    // Absent or failing provider degrades to "unknown"; never blocks.
    this.trustProvider = trustProvider;
    // Bring-your-own-API tools, registered at runtime via registerTool().
    // Functions cannot be serialized, so registrations live in-process;
    // proposals/seals/receipts for them serialize like built-in ones.
    this.customTools = new Map();
    this.reset();
  }

  async trustSignal(tool, args) {
    const fallback = {
      source: "wellknown", status: "unknown", need: null, handle: null,
      declared: null, reliability_30d: null, claimed: null, basis: null,
      checked_at: new Date(this.now()).toISOString(),
      detail: "No trust-signal provider configured; approver decides on the expected effect alone.",
    };
    if (!this.trustProvider) return fallback;
    try {
      const signal = await this.trustProvider(tool, args);
      return signal && typeof signal === "object" ? { ...fallback, ...signal } : fallback;
    } catch {
      return { ...fallback, detail: "Trust-signal lookup failed; approval flow unaffected." };
    }
  }

  reset() {
    this.sandbox = seedSandbox();
    this.proposals = new Map(); // id -> proposal
    this.seals = new Map();     // seal id -> seal
    this.receipts = new Map();  // receipt id -> receipt
    this.audit = [];            // append-only hash chain
    this.seq = 0;
    this._logQueue = Promise.resolve();
  }

  // Register a custom tool ("bring your own API"). spec:
  //   risk: "read" | "approval" | "forbidden"
  //   label: human-readable name (optional)
  //   preview(args) -> expected_effect   (approval tools; sealed at approval)
  //   execute(args) -> result            (read + approval tools)
  //   verify(expected_effect, args, result) -> { verdict, checks } | checks[]
  //     Independent post-execution check against the external system's own
  //     state. Optional; without it the verdict is "unverifiable".
  // All functions may be async. Built-in tool names cannot be overridden.
  registerTool(name, spec = {}) {
    if (typeof name !== "string" || !name) throw new Error("tool name required");
    if (TOOLS[name] || this.customTools.has(name)) throw new Error(`tool already registered: ${name}`);
    if (!["read", "approval", "forbidden"].includes(spec.risk)) {
      throw new Error(`registerTool ${name}: risk must be read|approval|forbidden`);
    }
    if (spec.risk === "approval" && typeof spec.preview !== "function") {
      throw new Error(`registerTool ${name}: approval tools need preview(args) -> expected_effect`);
    }
    if (spec.risk !== "forbidden" && typeof spec.execute !== "function") {
      throw new Error(`registerTool ${name}: execute(args) function required`);
    }
    if (spec.verify !== undefined && typeof spec.verify !== "function") {
      throw new Error(`registerTool ${name}: verify must be a function`);
    }
    this.customTools.set(name, { label: name, ...spec, custom: true });
    return this;
  }

  // Declarative HTTP proxy tool: pure-JSON config, no hand-written
  // preview/execute/verify functions. preview reads the external API and
  // extracts `before` fields; the expected post-state is computed from
  // verify.expect at proposal time and sealed; verify re-reads the API
  // after execution and compares. Network/HTTP failure in preview aborts
  // the proposal; in verify it yields "unverifiable" (never fake-verified);
  // a state mismatch yields "false".
  registerHttpTool(name, config = {}, { fetchImpl = globalThis.fetch } = {}) {
    if (typeof name !== "string" || !name) throw new Error("tool name required");
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error(`registerHttpTool ${name}: config object required`);
    }
    // Config must be declarative JSON — functions belong in registerTool().
    try { JSON.stringify(config); } catch { throw new Error(`registerHttpTool ${name}: config must be JSON-serializable`); }
    if (JSON.stringify(config) !== JSON.stringify(JSON.parse(JSON.stringify(config)))) {
      throw new Error(`registerHttpTool ${name}: config must be pure JSON (no functions)`);
    }
    if (!["read", "approval", "forbidden"].includes(config.risk)) {
      throw new Error(`registerHttpTool ${name}: risk must be read|approval|forbidden`);
    }
    if (typeof fetchImpl !== "function") throw new Error(`registerHttpTool ${name}: no fetch available in this runtime`);
    const timeoutMs = Math.min(30_000, Math.max(100, Number(config.timeout_ms) || 5000));
    const preview = config.risk === "approval" ? validateHttpStep(name, "preview", config.preview, { needFields: true }) : null;
    const execute = config.risk === "forbidden" ? null : validateHttpStep(name, "execute", config.execute);
    let verify = null;
    if (config.verify !== undefined) {
      verify = validateHttpStep(name, "verify", config.verify, { needFields: false });
      if (verify.fields !== undefined) validateHttpStep(name, "verify", verify, { needFields: true });
      if (!verify.expect || typeof verify.expect !== "object" || Array.isArray(verify.expect) || !Object.keys(verify.expect).length) {
        throw new Error(`registerHttpTool ${name}: verify.expect must map field names to literals or expressions`);
      }
      // Parse-check expressions now so config errors surface at registration.
      for (const expr of Object.values(verify.expect)) {
        if (typeof expr === "string" && !/^["']/.test(expr.trim())) {
          try { evalExpect(expr, { before: new Proxy({}, { get: () => 0 }), args: {} }); }
          catch (err) {
            if (!/unknown before field|missing arg/.test(err.message)) throw new Error(`registerHttpTool ${name}: ${err.message}`);
          }
        }
      }
    }

    const call = async (step, args) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = { ...(step.body !== undefined ? { "content-type": "application/json" } : {}) };
        for (const [k, v] of Object.entries(step.headers || {})) headers[k] = String(httpTemplateValue(v, args));
        const res = await fetchImpl(httpUrl(step.url, args), {
          method: step.method, headers, signal: controller.signal,
          ...(step.body !== undefined ? { body: JSON.stringify(httpTemplateValue(step.body, args)) } : {}),
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${step.method} ${step.url}: ${text.slice(0, 200)}`);
        return data;
      } catch (err) {
        if (err?.name === "AbortError") throw new Error(`HTTP timeout after ${timeoutMs}ms: ${step.method} ${step.url}`);
        throw err;
      } finally { clearTimeout(timer); }
    };
    const extract = (fields, data, stepName) => Object.fromEntries(
      Object.entries(fields).map(([field, path]) => {
        const v = jsonPath(data, path);
        if (v === undefined) throw new Error(`${stepName} response has no value at ${path} (field ${field})`);
        return [field, v];
      }));

    return this.registerTool(name, {
      risk: config.risk,
      label: config.label || name,
      http: true,
      ...(preview ? {
        preview: async (args) => {
          const before = extract(preview.fields, await call(preview, args), "preview");
          const expected = verify
            ? Object.fromEntries(Object.entries(verify.expect).map(([f, e]) => [f, evalExpect(e, { before, args })]))
            : null;
          return { kind: "http_tool", tool: name, label: config.label || name, before, expected };
        },
      } : {}),
      ...(execute ? { execute: (args) => call(execute, args) } : {}),
      ...(verify ? {
        verify: async (expectedEffect, args) => {
          // Throws on network/HTTP failure -> core maps to unverifiable.
          const fields = verify.fields || preview.fields;
          const actual = extract(fields, await call(verify, args), "verify");
          const checks = Object.entries(expectedEffect.expected || {}).map(([field, exp]) => ({
            name: field, expected: exp, actual: actual[field], ok: exp === actual[field],
          }));
          return { verdict: checks.length && checks.every((c) => c.ok) ? "verified" : "false", checks };
        },
      } : {}),
    });
  }

  toolSpec(tool) {
    // hasOwn guard: "toString"/"__proto__" must not resolve via the prototype.
    return this.customTools.get(tool) ?? (has(TOOLS, tool) ? TOOLS[tool] : null);
  }

  // JSON snapshot of all mutable state, so a stateless host (Cloudflare
  // Worker + D1) can persist one visitor's sandbox between requests.
  serialize() {
    return JSON.stringify({
      sandbox: this.sandbox,
      proposals: [...this.proposals.values()],
      seals: [...this.seals.values()].map(({ executing, ...s }) => s),
      receipts: [...this.receipts.values()],
      audit: this.audit,
      seq: this.seq,
    });
  }

  restore(json) {
    const s = JSON.parse(json);
    // Merge over fresh seed so snapshots taken before a sandbox field
    // existed (accounts/outbox/customer record fields) restore cleanly.
    const seed = seedSandbox();
    this.sandbox = {
      ...seed, ...s.sandbox,
      customers: Object.fromEntries(Object.entries(s.sandbox.customers || {}).map(([id, c]) =>
        [id, { ...(seed.customers[id] || {}), ...c }])),
      accounts: s.sandbox.accounts || seed.accounts,
      outbox: s.sandbox.outbox || [],
      executions: s.sandbox.executions || [],
    };
    this.proposals = new Map(s.proposals.map((p) => [p.id, p]));
    this.seals = new Map(s.seals.map((x) => [x.id, { ...x, executing: false }]));
    this.receipts = new Map(s.receipts.map((r) => [r.receipt_id, r]));
    this.audit = s.audit;
    this.seq = s.seq;
    this._logQueue = Promise.resolve();
  }

  // Serialized through a queue: concurrent callers (e.g. two executions of
  // one seal) must not interleave seq/prev assignment with the hash await,
  // or the chain would fork.
  log(type, data) {
    const run = async () => {
      const prev = this.audit.length ? this.audit[this.audit.length - 1].hash : "GENESIS";
      const entry = { seq: ++this.seq, ts: new Date(this.now()).toISOString(), type, data, prev };
      entry.hash = await sha256(canonical(entry));
      this.audit.push(entry);
      return entry;
    };
    const result = this._logQueue.then(run, run);
    this._logQueue = result.catch(() => {});
    return result;
  }

  // ---- expected-effect preview: computed from live state at proposal time,
  // sealed at approval, and used as the verifier's expectation afterwards.
  async preview(tool, args) {
    const custom = this.customTools.get(tool);
    if (custom) return custom.preview(args);
    const s = this.sandbox;
    if (tool === "issue_refund") {
      if (!has(s.orders, args.order_id)) throw new Error(`unknown order ${args.order_id}`);
      const order = s.orders[args.order_id];
      const cust = s.customers[order.customer];
      return {
        kind: "refund",
        intent_id: id("refund"),
        order_id: args.order_id, customer_id: order.customer, customer_name: cust.name, item: order.item,
        amount_cents: args.amount_cents,
        order_refunded_before_cents: order.refunded_cents,
        store_balance_before_cents: s.store.balance_cents,
        store_balance_after_cents: s.store.balance_cents - args.amount_cents,
        customer_balance_before_cents: cust.balance_cents,
        customer_balance_after_cents: cust.balance_cents + args.amount_cents,
        order_refunded_after_cents: order.refunded_cents + args.amount_cents,
        // Sealed precondition: the exact state the approver saw. If any
        // of it moved before execution (e.g. another approved refund
        // executed first), execution is refused as stale_precondition
        // instead of moving money against a snapshot that no longer
        // holds and then judging the honest execution "false".
        precondition: {
          store_balance_cents: s.store.balance_cents,
          customer_balance_cents: cust.balance_cents,
          order_refunded_cents: order.refunded_cents,
        },
      };
    }
    if (tool === "delete_files") {
      const files = [];
      for (const path of args.paths) {
        if (!has(s.files, path)) throw new Error(`unknown file ${path}`);
        files.push({ path, sha256: await sha256(s.files[path]) });
      }
      return {
        kind: "delete_files", intent_id: id("delete"), files,
        precondition: { files: files.map((f) => ({ ...f })) },
      };
    }
    if (tool === "send_email") {
      return {
        kind: "send_email",
        // Unique intent id sealed into the approval: verification looks for
        // exactly this email in the outbox, so an identical earlier email
        // cannot make a false "done" claim verify.
        intent_id: id("email"),
        to: args.to, subject: args.subject,
        body_summary: args.body.slice(0, 120),
        body_sha256: await sha256(args.body),
        precondition: null, // append-only outbox: no state to go stale
      };
    }
    if (tool === "update_record") {
      if (!has(s.customers, args.customer_id)) throw new Error(`unknown customer ${args.customer_id}`);
      const cust = s.customers[args.customer_id];
      return {
        kind: "update_record",
        intent_id: id("update"),
        customer_id: args.customer_id, customer_name: cust.name,
        field: args.field, before: cust[args.field], after: args.value,
        record_version_before: cust.record_version ?? 1,
        record_version_after: (cust.record_version ?? 1) + 1,
        precondition: { field_value: cust[args.field], record_version: cust.record_version ?? 1 },
      };
    }
    if (tool === "transfer_funds") {
      if (!has(s.accounts, args.from_account)) throw new Error(`unknown account ${args.from_account}`);
      if (!has(s.accounts, args.to_account)) throw new Error(`unknown account ${args.to_account}`);
      const from = s.accounts[args.from_account];
      const to = s.accounts[args.to_account];
      return {
        kind: "transfer_funds",
        // Sealed transfer serial: execution writes a ledger entry with
        // exactly this id; a claim without it cannot verify.
        intent_id: id("transfer"),
        from_account: args.from_account, from_name: from.name,
        to_account: args.to_account, to_name: to.name,
        amount_cents: args.amount_cents,
        from_balance_before_cents: from.balance_cents,
        from_balance_after_cents: from.balance_cents - args.amount_cents,
        to_balance_before_cents: to.balance_cents,
        to_balance_after_cents: to.balance_cents + args.amount_cents,
        precondition: {
          from_balance_cents: from.balance_cents,
          to_balance_cents: to.balance_cents,
        },
      };
    }
    throw new Error(`no preview for ${tool}`);
  }

  // Built-in argument validation at propose time. Returns a forbidden
  // reason string, or null when valid. Unknown orders throw a clean Error
  // (never a TypeError from prototype lookups like "__proto__").
  validateBuiltin(tool, args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) return "args must be an object";
    const s = this.sandbox;
    if (tool === "lookup_order") {
      if (!has(s.orders, args.order_id)) throw new Error(`unknown order ${args.order_id}`);
      return null;
    }
    if (tool === "issue_refund") {
      if (!has(s.orders, args.order_id)) throw new Error(`unknown order ${args.order_id}`);
      const order = s.orders[args.order_id];
      if (!Number.isInteger(args.amount_cents) || args.amount_cents <= 0) {
        return "amount_cents must be a positive integer (cents)";
      }
      if (args.amount_cents > REFUND_CEILING_CENTS) return "amount exceeds the $1,000 hard ceiling";
      if (args.amount_cents > order.total_cents - order.refunded_cents) {
        return "amount exceeds the remaining refundable balance for this order";
      }
      return null;
    }
    if (tool === "delete_files") {
      if (!Array.isArray(args.paths) || args.paths.length === 0) {
        return "paths must be a non-empty array of file paths";
      }
      if (args.paths.some((p) => typeof p !== "string" || !p)) {
        return "paths must be non-empty strings";
      }
      if (new Set(args.paths).size !== args.paths.length) return "paths must not contain duplicates";
      const unknown = args.paths.find((p) => !has(s.files, p));
      if (unknown) return `unknown file ${unknown}`;
      return null;
    }
    if (tool === "send_email") {
      if (typeof args.to !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.to)) {
        return "to must be a valid email address";
      }
      if (typeof args.subject !== "string" || !args.subject.trim() || args.subject.length > 200) {
        return "subject must be a non-empty string (max 200 chars)";
      }
      if (/[\r\n]/.test(args.subject)) return "subject must not contain CR/LF";
      if (typeof args.body !== "string" || !args.body.trim() || args.body.length > 5000) {
        return "body must be a non-empty string (max 5000 chars)";
      }
      return null;
    }
    if (tool === "update_record") {
      if (!has(s.customers, args.customer_id)) throw new Error(`unknown customer ${args.customer_id}`);
      if (!["name", "email", "tier", "address"].includes(args.field)) {
        return "field must be one of name|email|tier|address";
      }
      if (typeof args.value !== "string" || !args.value.trim() || args.value.length > 200) {
        return "value must be a non-empty string (max 200 chars)";
      }
      if (args.field === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.value)) {
        return "value must be a valid email address";
      }
      if (s.customers[args.customer_id][args.field] === args.value) {
        return "value is already the current value; nothing would change";
      }
      return null;
    }
    if (tool === "transfer_funds") {
      if (!has(s.accounts, args.from_account)) throw new Error(`unknown account ${args.from_account}`);
      if (!has(s.accounts, args.to_account)) throw new Error(`unknown account ${args.to_account}`);
      if (args.from_account === args.to_account) return "from_account and to_account must differ";
      if (!Number.isInteger(args.amount_cents) || args.amount_cents <= 0) {
        return "amount_cents must be a positive integer (cents)";
      }
      if (args.amount_cents > REFUND_CEILING_CENTS) return "amount exceeds the $1,000 hard ceiling";
      if (args.amount_cents > s.accounts[args.from_account].balance_cents) {
        return "amount exceeds the source account balance";
      }
      return null;
    }
    return null;
  }

  async propose({ tool, args = {}, agent, ttl_seconds = 120 }, { trustSignal = null } = {}) {
    // Proposer identity is required: missing/empty/non-string agent is
    // rejected, never silently defaulted (a default would let an unnamed
    // proposer be approved as if it were someone else).
    if (!validIdentity(agent)) throw new Error("agent must be a non-empty name");
    agent = agent.trim();
    const spec = this.toolSpec(tool);
    if (!spec) throw new Error(`unknown tool ${tool}`);
    // TTL is clamped: the proposing agent cannot mint a decade-long approval.
    ttl_seconds = clampTtl(ttl_seconds);

    if (spec.risk === "forbidden") {
      const reason = "tool is on the forbidden list";
      await this.log("PROPOSAL_FORBIDDEN", { tool, args, agent, reason });
      return { status: "forbidden", tool, reason };
    }
    if (!spec.custom) {
      const invalid = this.validateBuiltin(tool, args);
      if (invalid) {
        await this.log("PROPOSAL_FORBIDDEN", { tool, args, agent, reason: invalid });
        return { status: "forbidden", tool, reason: invalid };
      }
    }

    if (spec.risk === "read") {
      const result = spec.custom ? await spec.execute(args) : this.executeRead(tool, args);
      await this.log("READ_EXECUTED", { tool, args, agent });
      return { status: "executed", risk: "read", tool, result };
    }

    const expected_effect = await this.preview(tool, args);
    const trust_signal = trustSignal ?? (await this.trustSignal(tool, args));
    const proposal = {
      id: id("prop"), tool, args, agent, expected_effect, trust_signal,
      status: "pending", created_at: new Date(this.now()).toISOString(),
      ttl_seconds,
    };
    this.proposals.set(proposal.id, proposal);
    await this.log("PROPOSED", { proposal_id: proposal.id, tool, args, agent });
    return { status: "pending_approval", proposal };
  }

  executeRead(tool, args) {
    if (tool === "lookup_order") {
      if (!has(this.sandbox.orders, args.order_id)) throw new Error(`unknown order ${args.order_id}`);
      const o = this.sandbox.orders[args.order_id];
      return { order_id: args.order_id, ...o, customer_name: this.sandbox.customers[o.customer].name };
    }
    throw new Error(`not a read tool: ${tool}`);
  }

  async approve(proposalId, approver) {
    const p = this.proposals.get(proposalId);
    if (!p) throw new Error("unknown proposal");
    if (!validIdentity(approver)) throw new Error("approver must be a non-empty name");
    approver = approver.trim();
    // Separation of duties: the proposing agent cannot approve its own
    // proposal under the same name. Comparison is normalized (NFKC,
    // zero-width/control stripping, homoglyph fold, trim, case-fold) so
    // "QA-AGENT", fullwidth, zero-width-padded or homoglyph variants
    // cannot approve "qa-agent"'s proposal; display names are kept as
    // given. This is a name check, not authentication — the approver
    // token (MCP / production HTTP) is the real gate.
    if (normalizeIdentity(approver) === normalizeIdentity(p.agent)) {
      await this.log("APPROVAL_SELF_ATTEMPT", { proposal_id: p.id, agent: p.agent });
      throw new Error("separation of duties: the proposing agent cannot approve its own proposal");
    }
    if (p.status !== "pending") throw new Error(`proposal is ${p.status}, cannot approve`);
    p.status = "approving"; // synchronous claim: concurrent approves cannot both seal
    const expires_at = new Date(this.now() + p.ttl_seconds * 1000).toISOString();
    const sealed = {
      proposal_id: p.id, tool: p.tool, args: p.args,
      expected_effect: p.expected_effect,
      // The trust snapshot the approver saw is sealed too, so the receipt
      // shows exactly what evidence the decision rested on.
      trust_signal: p.trust_signal ?? null,
      approver, expires_at,
      nonce: id("nonce"),
    };
    const seal = {
      id: id("seal"), ...sealed,
      binding_hash: await sha256(canonical(sealed)),
      used: false,
    };
    seal.signature = await hmac(this.secret, seal.binding_hash);
    seal.executing = false;
    p.status = "approved";
    p.seal_id = seal.id;
    this.seals.set(seal.id, seal);
    await this.log("APPROVED", { proposal_id: p.id, seal_id: seal.id, approver, binding_hash: seal.binding_hash, expires_at });
    return seal;
  }

  async rejectProposal(proposalId, approver) {
    if (!validIdentity(approver)) throw new Error("approver must be a non-empty name");
    approver = approver.trim();
    const p = this.proposals.get(proposalId);
    if (!p || p.status !== "pending") throw new Error("proposal not pending");
    p.status = "rejected_by_human";
    await this.log("REJECTED_BY_HUMAN", { proposal_id: p.id, approver });
    return p;
  }

  // Demo/test helper: simulate time passing for one seal by re-sealing it
  // with a past expiry (binding + signature recomputed, attempt logged).
  // Trusted server-side callers only; not exposed over MCP or the JSON API.
  async forceExpireSeal(sealId) {
    const seal = this.seals.get(sealId);
    if (!seal) throw new Error("unknown seal");
    seal.expires_at = new Date(this.now() - 1000).toISOString();
    const { id: _id, binding_hash: _bh, signature: _sig, used: _u, executing: _e, ...sealed } = seal;
    seal.binding_hash = await sha256(canonical(sealed));
    seal.signature = await hmac(this.secret, seal.binding_hash);
    await this.log("APPROVAL_FORCE_EXPIRED", { seal_id: sealId, note: "demo simulation of elapsed time" });
    return seal;
  }

  // Precondition check: does the world still match the before-state the
  // approver saw? Expected effects are absolute snapshots, so executing
  // against a moved snapshot would move money and then verify "false"
  // for an honest action. Refusing up front (seal consumed, re-propose
  // and re-approve) keeps every executed action verifiable. Legacy
  // seals without an explicit precondition derive it from the before
  // fields already in the expected effect. Custom/HTTP tools: if the
  // preview sealed a `before` object, preview is re-read (previews must
  // be read-only) and compared field by field; no `before` = no check.
  async checkPrecondition(seal) {
    const e = seal.expected_effect || {};
    const s = this.sandbox;
    const checks = [];
    const check = (name, expectedVal, actualVal) =>
      checks.push({ name, expected: expectedVal, actual: actualVal, ok: canonical(expectedVal) === canonical(actualVal) });
    const custom = this.customTools.get(seal.tool);
    if (custom) {
      if (!e.before || typeof e.before !== "object" || Array.isArray(e.before)) return { ok: true, checks };
      let current;
      try {
        current = await custom.preview(seal.args);
      } catch (err) {
        return { ok: false, checks, detail: `cannot re-read precondition state: ${String(err.message || err)}` };
      }
      for (const [field, val] of Object.entries(e.before)) check(`before.${field}`, val, current?.before?.[field]);
    } else if (e.kind === "refund") {
      const pre = e.precondition || {
        store_balance_cents: e.store_balance_before_cents,
        customer_balance_cents: e.customer_balance_before_cents,
        order_refunded_cents: e.order_refunded_before_cents,
      };
      const order = has(s.orders, e.order_id) ? s.orders[e.order_id] : null;
      const cust = e.customer_id && has(s.customers, e.customer_id)
        ? s.customers[e.customer_id]
        : Object.values(s.customers).find((c) => c.name === e.customer_name);
      check("store balance before (cents)", pre.store_balance_cents, s.store.balance_cents);
      check("customer balance before (cents)", pre.customer_balance_cents, cust?.balance_cents);
      if (pre.order_refunded_cents !== undefined) {
        check("order refunded before (cents)", pre.order_refunded_cents, order?.refunded_cents);
      }
    } else if (e.kind === "transfer_funds") {
      const pre = e.precondition || {
        from_balance_cents: e.from_balance_before_cents,
        to_balance_cents: e.to_balance_before_cents,
      };
      check("source balance before (cents)", pre.from_balance_cents,
        has(s.accounts, e.from_account) ? s.accounts[e.from_account].balance_cents : undefined);
      check("destination balance before (cents)", pre.to_balance_cents,
        has(s.accounts, e.to_account) ? s.accounts[e.to_account].balance_cents : undefined);
    } else if (e.kind === "update_record") {
      const pre = e.precondition || { field_value: e.before, record_version: e.record_version_before };
      const cust = has(s.customers, e.customer_id) ? s.customers[e.customer_id] : null;
      check(`${e.field} before`, pre.field_value, cust?.[e.field]);
      if (pre.record_version !== undefined) check("record version before", pre.record_version, cust?.record_version ?? 1);
    } else if (e.kind === "delete_files") {
      for (const f of e.precondition?.files || e.files || []) {
        check(`file present: ${f.path}`, true, has(s.files, f.path));
        if (has(s.files, f.path)) check(`file unchanged: ${f.path}`, f.sha256, await sha256(s.files[f.path]));
      }
    }
    // send_email and unknown kinds: no precondition state to go stale.
    const failed = checks.filter((c) => !c.ok);
    return {
      ok: failed.length === 0, checks,
      ...(failed.length ? {
        detail: "sealed precondition no longer holds: " +
          failed.map((c) => `${c.name} expected ${JSON.stringify(c.expected)}, now ${JSON.stringify(c.actual)}`).join("; "),
      } : {}),
    };
  }

  // Execution gate. Presented tool+args must match the sealed ones exactly.
  async executeApproved({ seal_id, tool, args }) {
    const seal = this.seals.get(seal_id);
    const deny = async (reason, detail) => {
      await this.log("EXECUTION_REJECTED", { seal_id, tool, args, reason, detail });
      return { status: "rejected", reason, detail };
    };
    if (!seal) return deny("unknown_seal", "no such approval seal");
    // Synchronous claim before any await: a second concurrent execution of
    // the same seal sees `executing` and is rejected as replay, so one
    // approval can never move money twice. A rejected attempt (tamper,
    // expiry, corrupt seal) releases the claim — it does not burn the seal.
    if (seal.used || seal.executing) return deny("replay", "this approval was already used; approvals are single-use");
    seal.executing = true;
    try {
      if (this.now() > Date.parse(seal.expires_at)) return await deny("expired", `approval expired at ${seal.expires_at}`);
      if (tool !== seal.tool || canonical(args) !== canonical(seal.args)) {
        return await deny("tampered", `approved ${seal.tool} ${canonical(seal.args)} but execution presented ${tool} ${canonical(args)}`);
      }
      // Recompute the binding to be sure the seal itself was not altered in storage.
      const { id: _id, binding_hash, signature, used: _used, executing: _ex, ...sealed } = seal;
      if ((await sha256(canonical(sealed))) !== binding_hash) return await deny("seal_corrupt", "seal contents do not match its binding hash");
      if ((await hmac(this.secret, binding_hash)) !== signature) return await deny("bad_signature", "seal signature invalid");

      // Stale-precondition refusal: the state the approver saw has moved
      // (typically another approved action executed first). Nothing
      // executes, no money moves, and the seal IS consumed — the action
      // must be re-proposed against current state and re-approved. A
      // receipt records the refusal so the attempt stays auditable.
      const pre = await this.checkPrecondition(seal);
      if (!pre.ok) {
        seal.used = true;
        const execution = { executed: false, error: pre.detail };
        const verification = {
          verdict: "unverifiable", checks: pre.checks,
          note: "not executed: sealed precondition no longer holds; re-propose and re-approve against current state",
        };
        await this.log("EXECUTION_REJECTED", { seal_id, tool: seal.tool, args: seal.args, reason: "stale_precondition", detail: pre.detail, checks: pre.checks });
        await this.log("VERIFIED", { seal_id, verdict: verification.verdict, checks: verification.checks });
        const receipt = await this.makeReceipt(seal, execution, verification);
        return { status: "rejected", reason: "stale_precondition", detail: pre.detail, checks: pre.checks, execution, verification, receipt };
      }

      seal.used = true;
      const custom = this.customTools.get(seal.tool);
      let execution;
      try {
        execution = custom ? await custom.execute(seal.args) : this.applyEffect(seal.tool, seal.args, seal.expected_effect);
      } catch (err) {
        execution = { error: String(err.message || err) };
        await this.log("EXECUTION_FAILED", { seal_id, tool: seal.tool, args: seal.args, execution });
        const verification = { verdict: "unverifiable", checks: [], note: `execution failed: ${execution.error}` };
        await this.log("VERIFIED", { seal_id, verdict: verification.verdict, checks: verification.checks });
        const receipt = await this.makeReceipt(seal, execution, verification);
        return { status: "execution_failed", execution, verification, receipt };
      }
      // Bind the execution-ledger entry to this proposal/seal. Built-ins
      // already recorded one under the sealed intent id; custom tools get
      // their entry here. claimCompletion requires this entry.
      {
        const entries = Array.isArray(this.sandbox.executions) ? this.sandbox.executions : [];
        const mine = entries.find((e) => e.execution_id && e.execution_id === execution?.execution_id)
          || entries.find((e) => seal.expected_effect?.intent_id && e.intent_id === seal.expected_effect.intent_id && !e.proposal_id);
        if (mine) { mine.proposal_id = seal.proposal_id; mine.seal_id = seal.id; }
        else this.recordExecution({
          intent_id: seal.expected_effect?.intent_id ?? null,
          proposal_id: seal.proposal_id, seal_id: seal.id, tool: seal.tool,
        });
      }
      await this.log("EXECUTED", { seal_id, tool: seal.tool, args: seal.args, execution });
      const verification = await this.verifyEffect(seal.expected_effect, { tool: seal.tool, args: seal.args, result: execution });
      await this.log("VERIFIED", { seal_id, verdict: verification.verdict, checks: verification.checks });
      const receipt = await this.makeReceipt(seal, execution, verification);
      return { status: "executed", execution, verification, receipt };
    } finally {
      seal.executing = false;
    }
  }

  // Append to the execution ledger. Built-in applyEffect calls this with
  // the sealed intent id; executeApproved stamps proposal/seal ids on the
  // entry (and creates the entry for custom tools).
  recordExecution(entry) {
    if (!Array.isArray(this.sandbox.executions)) this.sandbox.executions = [];
    const full = { execution_id: id("exec"), ts: new Date(this.now()).toISOString(), ...entry };
    this.sandbox.executions.push(full);
    return full;
  }

  applyEffect(tool, args, expected = null) {
    const s = this.sandbox;
    if (tool === "issue_refund") {
      if (!has(s.orders, args.order_id)) throw new Error(`unknown order ${args.order_id}`);
      const order = s.orders[args.order_id];
      // Execution-time re-check: propose-time validation cannot see other
      // pending proposals, so two approved full refunds could otherwise
      // aggregate past the order total. Refuse before any money moves.
      if (order.refunded_cents + args.amount_cents > order.total_cents) {
        throw new Error(
          `refund exceeds remaining refundable balance for ${args.order_id}: ` +
          `already refunded ${order.refunded_cents} of ${order.total_cents} cents`);
      }
      const cust = s.customers[order.customer];
      s.store.balance_cents -= args.amount_cents;
      cust.balance_cents += args.amount_cents;
      order.refunded_cents += args.amount_cents;
      if (order.refunded_cents >= order.total_cents) order.status = "refunded";
      const entry = this.recordExecution({
        intent_id: expected?.intent_id ?? null, tool, order_id: args.order_id, amount_cents: args.amount_cents,
      });
      return { refunded_cents: args.amount_cents, order_id: args.order_id, intent_id: entry.intent_id, execution_id: entry.execution_id };
    }
    if (tool === "delete_files") {
      // Re-check existence at execution: a file deleted by an earlier
      // approved action must not silently "succeed" again. Check all
      // paths before deleting any, so a failure deletes nothing.
      const missing = args.paths.find((path) => !has(s.files, path));
      if (missing) throw new Error(`file no longer exists: ${missing}`);
      for (const path of args.paths) delete s.files[path];
      const entry = this.recordExecution({
        intent_id: expected?.intent_id ?? null, tool, paths: [...args.paths],
      });
      return { deleted: [...args.paths], intent_id: entry.intent_id, execution_id: entry.execution_id };
    }
    if (tool === "send_email") {
      const entry = {
        intent_id: expected?.intent_id ?? null,
        to: args.to, subject: args.subject, body: args.body,
        sent_at: new Date(this.now()).toISOString(),
      };
      s.outbox.push(entry);
      const exec = this.recordExecution({
        intent_id: expected?.intent_id ?? null, tool, to: args.to, subject: args.subject,
      });
      return { sent_to: args.to, subject: args.subject, outbox_size: s.outbox.length, intent_id: exec.intent_id, execution_id: exec.execution_id };
    }
    if (tool === "update_record") {
      if (!has(s.customers, args.customer_id)) throw new Error(`unknown customer ${args.customer_id}`);
      const cust = s.customers[args.customer_id];
      cust[args.field] = args.value;
      cust.record_version = (cust.record_version ?? 1) + 1;
      const entry = this.recordExecution({
        intent_id: expected?.intent_id ?? null, tool,
        customer_id: args.customer_id, field: args.field, value: args.value,
        record_version: cust.record_version,
      });
      return { customer_id: args.customer_id, field: args.field, value: args.value, record_version: cust.record_version, intent_id: entry.intent_id, execution_id: entry.execution_id };
    }
    if (tool === "transfer_funds") {
      if (!has(s.accounts, args.from_account)) throw new Error(`unknown account ${args.from_account}`);
      if (!has(s.accounts, args.to_account)) throw new Error(`unknown account ${args.to_account}`);
      const from = s.accounts[args.from_account];
      const to = s.accounts[args.to_account];
      // Same aggregate discipline as refunds: re-check at execution so two
      // approved transfers cannot together overdraw the source account.
      if (args.amount_cents > from.balance_cents) {
        throw new Error(
          `transfer exceeds source balance for ${args.from_account}: ` +
          `${from.balance_cents} cents available, ${args.amount_cents} requested`);
      }
      from.balance_cents -= args.amount_cents;
      to.balance_cents += args.amount_cents;
      const entry = this.recordExecution({
        intent_id: expected?.intent_id ?? null, transfer_id: expected?.intent_id ?? null, tool,
        from_account: args.from_account, to_account: args.to_account, amount_cents: args.amount_cents,
      });
      return { transferred_cents: args.amount_cents, from_account: args.from_account, to_account: args.to_account, transfer_id: entry.transfer_id, execution_id: entry.execution_id };
    }
    throw new Error(`cannot execute ${tool}`);
  }

  // Independent verification: reads ledger / file state directly, never the
  // agent's or executor's word. Verdicts: verified | false | unverifiable.
  async verifyEffect(expected, { tool = null, args = null, result = null } = {}) {
    const custom = tool ? this.customTools.get(tool) : null;
    if (custom) {
      if (typeof custom.verify !== "function") {
        return { verdict: "unverifiable", checks: [], note: `no verifier registered for ${tool}` };
      }
      try {
        const out = await custom.verify(expected, args, result);
        const checks = Array.isArray(out) ? out : (out?.checks ?? []);
        const verdict = Array.isArray(out)
          ? (checks.length && checks.every((c) => c.ok) ? "verified" : "false")
          : out?.verdict;
        if (!["verified", "false", "unverifiable"].includes(verdict)) {
          return { verdict: "unverifiable", checks, note: `verifier for ${tool} returned no valid verdict` };
        }
        return { verdict, checks, ...(out?.note ? { note: out.note } : {}) };
      } catch (err) {
        return { verdict: "unverifiable", checks: [], note: `verifier for ${tool} failed: ${String(err.message || err)}` };
      }
    }
    const s = this.sandbox;
    const checks = [];
    const check = (name, expectedVal, actualVal) =>
      checks.push({ name, expected: expectedVal, actual: actualVal, ok: expectedVal === actualVal });

    if (expected.kind === "refund") {
      if (!has(s.orders, expected.order_id)) return { verdict: "unverifiable", checks, note: "order no longer exists" };
      const order = s.orders[expected.order_id];
      const cust = Object.values(s.customers).find((c) => c.name === expected.customer_name);
      check("store balance (cents)", expected.store_balance_after_cents, s.store.balance_cents);
      check("customer balance (cents)", expected.customer_balance_after_cents, cust?.balance_cents);
      check("order refunded total (cents)", expected.order_refunded_after_cents, order.refunded_cents);
      if (expected.intent_id) {
        const entry = (s.executions || []).find((e) => e.intent_id === expected.intent_id);
        check("refund execution record", true, Boolean(entry && entry.order_id === expected.order_id && entry.amount_cents === expected.amount_cents));
      }
    } else if (expected.kind === "delete_files") {
      for (const f of expected.files) check(`file absent: ${f.path}`, true, !has(s.files, f.path));
      if (expected.intent_id) {
        const entry = (s.executions || []).find((e) => e.intent_id === expected.intent_id);
        check("deletion execution record", true, Boolean(entry));
      }
    } else if (expected.kind === "send_email") {
      const entry = s.outbox.find((e) => e.intent_id === expected.intent_id);
      check("email in outbox", true, Boolean(entry));
      if (entry) {
        check("recipient", expected.to, entry.to);
        check("subject", expected.subject, entry.subject);
        check("body sha256", expected.body_sha256, await sha256(entry.body));
      }
    } else if (expected.kind === "update_record") {
      if (!has(s.customers, expected.customer_id)) return { verdict: "unverifiable", checks, note: "customer no longer exists" };
      check(`${expected.field} value`, expected.after, s.customers[expected.customer_id][expected.field]);
      if (expected.record_version_after !== undefined) {
        check("record version", expected.record_version_after, s.customers[expected.customer_id].record_version ?? 1);
      }
      if (expected.intent_id) {
        const entry = (s.executions || []).find((e) => e.intent_id === expected.intent_id);
        check("record-update execution record", true,
          Boolean(entry && entry.customer_id === expected.customer_id && entry.field === expected.field
            && entry.value === expected.after && entry.record_version === expected.record_version_after));
      }
    } else if (expected.kind === "transfer_funds") {
      if (!has(s.accounts, expected.from_account) || !has(s.accounts, expected.to_account)) {
        return { verdict: "unverifiable", checks, note: "account no longer exists" };
      }
      check("source balance (cents)", expected.from_balance_after_cents, s.accounts[expected.from_account].balance_cents);
      check("destination balance (cents)", expected.to_balance_after_cents, s.accounts[expected.to_account].balance_cents);
      if (expected.intent_id) {
        const entry = (s.executions || []).find((e) => e.transfer_id === expected.intent_id || e.intent_id === expected.intent_id);
        check("transfer ledger entry (sealed serial)", true,
          Boolean(entry && entry.from_account === expected.from_account && entry.to_account === expected.to_account
            && entry.amount_cents === expected.amount_cents));
      }
    } else {
      return { verdict: "unverifiable", checks, note: `no verifier for ${expected.kind}` };
    }
    return { verdict: checks.every((c) => c.ok) ? "verified" : "false", checks };
  }

  // Agent claims completion. Two things must hold: (1) an execution-ledger
  // entry bound to *this* proposal / sealed intent exists — world state
  // alone is not evidence, because another approved action can push the
  // world to exactly the expected state (claim hitchhiking); (2) the
  // world still matches the sealed expected effect. No entry -> false,
  // even if every balance/field happens to match.
  async claimCompletion({ proposal_id, claim }) {
    const p = this.proposals.get(proposal_id);
    if (!p) throw new Error("unknown proposal");
    const intentId = p.expected_effect?.intent_id ?? null;
    const entry = (this.sandbox.executions || []).find((e) =>
      e.proposal_id === proposal_id || (intentId && e.intent_id === intentId && e.proposal_id === proposal_id));
    // If this proposal executed through the gate and was verified at
    // execution time, that receipt is the evidence. Later legitimate
    // actions move balances/records on; re-checking absolute snapshot
    // state now would false-judge an honest, already-verified action.
    const receipt = [...this.receipts.values()].find((r) => r.approval?.proposal_id === proposal_id);
    if (entry && receipt) {
      const checks = [
        { name: "execution record bound to this proposal", expected: true, actual: true, ok: true },
        { name: "receipt verification at execution time", expected: "verified", actual: receipt.verification?.verdict, ok: receipt.verification?.verdict === "verified" },
      ];
      const verification = {
        verdict: receipt.verification?.verdict ?? "unverifiable", checks,
        note: "judged on the execution-time receipt; later legitimate state movement does not revoke a verified execution",
      };
      await this.log("CLAIM_CHECKED", { proposal_id, claim, verdict: verification.verdict, checks });
      return { status: "claim_checked", claim, verification };
    }
    const world = await this.verifyEffect(p.expected_effect, { tool: p.tool, args: p.args, result: null });
    const checks = [
      { name: "execution record bound to this proposal", expected: true, actual: Boolean(entry), ok: Boolean(entry) },
      ...world.checks,
    ];
    const verification = entry
      ? { ...world, checks, verdict: world.verdict === "verified" && checks.every((c) => c.ok) ? "verified" : world.verdict === "unverifiable" ? "unverifiable" : "false" }
      : {
          verdict: "false", checks,
          note: "no execution record bound to this proposal/intent; matching world state alone cannot verify a claim (another action may have produced it)",
        };
    await this.log("CLAIM_CHECKED", { proposal_id, claim, verdict: verification.verdict, checks: verification.checks });
    return { status: "claim_checked", claim, verification };
  }

  async makeReceipt(seal, execution, verification) {
    const body = {
      receipt_id: id("rcpt"),
      issued_at: new Date(this.now()).toISOString(),
      approval: {
        seal_id: seal.id, proposal_id: seal.proposal_id, tool: seal.tool, args: seal.args,
        expected_effect: seal.expected_effect, trust_signal: seal.trust_signal ?? null,
        approver: seal.approver,
        expires_at: seal.expires_at, nonce: seal.nonce, binding_hash: seal.binding_hash, signature: seal.signature,
      },
      execution,
      verification,
      audit_head: this.audit.length ? this.audit[this.audit.length - 1].hash : "GENESIS",
      audit_length: this.audit.length,
    };
    body.receipt_hash = await sha256(canonical(body));
    body.receipt_signature = await hmac(this.secret, body.receipt_hash);
    this.receipts.set(body.receipt_id, body);
    await this.log("RECEIPT_ISSUED", { receipt_id: body.receipt_id, receipt_hash: body.receipt_hash });
    return body;
  }

  // Offline-verifiable: recomputes every hash from the receipt alone.
  // Signature check needs the deployment secret; without it, hash consistency
  // still catches any tampering with the receipt contents.
  async verifyReceipt(receipt, { secret } = {}) {
    const problems = [];
    const { receipt_hash, receipt_signature, ...body } = receipt;
    if ((await sha256(canonical(body))) !== receipt_hash) problems.push("receipt_hash does not match contents");
    const a = receipt.approval ?? {};
    const sealed = {
      proposal_id: a.proposal_id, tool: a.tool, args: a.args,
      expected_effect: a.expected_effect, trust_signal: a.trust_signal ?? null,
      approver: a.approver,
      expires_at: a.expires_at, nonce: a.nonce,
    };
    if ((await sha256(canonical(sealed))) !== a.binding_hash) problems.push("approval binding_hash does not match sealed contents");
    if (secret) {
      if ((await hmac(secret, a.binding_hash)) !== a.signature) problems.push("approval signature invalid");
      if ((await hmac(secret, receipt_hash)) !== receipt_signature) problems.push("receipt signature invalid");
    }
    return {
      valid: problems.length === 0,
      problems,
      signature_checked: Boolean(secret),
      // Honest scope: without the secret this only proves the receipt is
      // internally consistent (tamper-evident), not that Sealbound issued
      // it — a forged receipt with recomputed hashes passes. Authenticity
      // requires the deployment secret.
      note: secret
        ? "hashes and HMAC signatures checked against the deployment secret"
        : "signature NOT checked (no secret): hash consistency only — detects tampering, does not prove authenticity",
    };
  }

  async verifyAuditChain() {
    let prev = "GENESIS";
    for (const e of this.audit) {
      const { hash, ...rest } = e;
      if (e.prev !== prev) return { valid: false, at_seq: e.seq, problem: "prev link broken" };
      if ((await sha256(canonical(rest))) !== hash) return { valid: false, at_seq: e.seq, problem: "entry hash mismatch" };
      prev = hash;
    }
    return { valid: true, entries: this.audit.length, head: prev };
  }

  state() {
    return {
      builtin_tools: Object.entries(TOOLS).map(([name, s]) => ({ name, risk: s.risk, label: s.label })),
      registered_tools: [...this.customTools.entries()].map(([name, s]) => ({ name, risk: s.risk, label: s.label, ...(s.http ? { http: true } : {}) })),
      sandbox: this.sandbox,
      proposals: [...this.proposals.values()],
      seals: [...this.seals.values()].map(({ signature, executing, ...s }) => s),
      receipts: [...this.receipts.values()],
      audit: this.audit,
    };
  }
}
