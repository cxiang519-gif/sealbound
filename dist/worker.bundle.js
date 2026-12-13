// Sealbound core — runtime-agnostic (Node 24 / Cloudflare Workers).
// Only dependency: WebCrypto (globalThis.crypto.subtle), present in both.
// Money is integer cents everywhere; no floats cross the seal boundary.

const enc = new TextEncoder();

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(text) {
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
function normalizeIdentity(name) {
  return String(name)
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\ufeff\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/[\u0370-\u04ff]/g, (ch) => CONFUSABLES[ch] ?? ch)
    .trim()
    .toLowerCase();
}
const validIdentity = (name) => typeof name === "string" && normalizeIdentity(name).length > 0;

// Tool registry: risk tiers. read = flows, approval = sealed, forbidden = never.
const TOOLS = {
  lookup_order:    { risk: "read",      label: "Look up order" },
  issue_refund:    { risk: "approval",  label: "Issue refund" },
  delete_files:    { risk: "approval",  label: "Delete files" },
  send_email:      { risk: "approval",  label: "Send email" },
  update_record:   { risk: "approval",  label: "Update customer record" },
  transfer_funds:  { risk: "approval",  label: "Transfer funds" },
  purge_database:  { risk: "forbidden", label: "Purge entire database" },
};
const REFUND_CEILING_CENTS = 100_000; // $1,000 hard ceiling, above = forbidden
const TTL_MIN_SECONDS = 10;
const TTL_MAX_SECONDS = 600;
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

class Sealbound {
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

// Wellknown trust signal (optional sponsor integration).
// Wellknown (https://wellknown.network) is a continuously verified index of
// AI agents / MCP servers / tools that separates publisher-declared data from
// observed behaviour. Anonymous reads are allowed (30 req/min, no account,
// no key — verified on the pricing page 2026-12-12).
//
// Contract: this module NEVER throws and NEVER blocks the approval flow.
// Any failure (network, timeout, rate limit, unexpected shape) degrades to
// status "unknown" — Wellknown's own semantics: unknown = no evidence,
// never a guess. The approver still sees the exact expected effect and the
// gate works exactly as before.

const WELLKNOWN_BASE = "https://wellknown.network";
// Short timeout: the signal is approver context, never worth stalling a
// proposal on. 900ms per attempt; the provider retries once, so the
// worst-case added wait on a proposal is ~1.8s, then it degrades to
// unknown / last-observed.
const WELLKNOWN_TIMEOUT_MS = 900;

// What capability each gated tool corresponds to in the index. The sandbox
// tools themselves are fictional, so the gate checks how tools offering this
// capability are observed in the wild and shows that as context on the
// approval card — labelled as an index check, never as a verdict on the
// sandbox tool itself.
const TOOL_NEEDS = {
  issue_refund: "payments refunds billing",
  delete_files: "file management storage",
  lookup_order: "e-commerce orders",
  send_email: "email messaging",
  update_record: "crm customer records",
  transfer_funds: "payments transfers banking",
};

const unknown = (need, detail, checkedAt) => ({
  source: "wellknown",
  status: "unknown",
  need,
  handle: null,
  declared: null,
  reliability_30d: null,
  claimed: null,
  basis: null,
  checked_at: checkedAt,
  detail,
});

function pick(obj, paths) {
  for (const path of paths) {
    let cur = obj;
    for (const key of path) {
      if (cur === null || typeof cur !== "object") { cur = undefined; break; }
      cur = cur[key];
    }
    if (cur !== undefined && cur !== null && cur !== "") return cur;
  }
  return null;
}

// Defensive extraction: the resolve response shape is documented only at a
// high level (ranked candidates + recommendation basis), so accept the
// plausible container/field spellings instead of assuming one schema.
function extractSignal(data, need, checkedAt) {
  const list =
    (Array.isArray(data) && data) ||
    data?.candidates || data?.results || data?.agents || data?.items ||
    data?.data?.candidates || data?.data?.results || data?.data ||
    (data?.recommendation ? [data.recommendation] : null) ||
    (data?.agent ? [data.agent] : null);
  const top = Array.isArray(list) ? list[0] : null;
  if (!top || typeof top !== "object") {
    return unknown(need, "Wellknown returned no candidate for this capability.", checkedAt);
  }
  const status = pick(top, [
    ["observed", "status"], ["observed_status"], ["status"],
    ["derived", "status"], ["health", "status"],
  ]);
  const reliability = pick(top, [
    ["observed", "reliability_30d"], ["observed", "reliability30d"],
    ["observed", "reliability"], ["observed", "uptime_30d"],
    ["reliability_30d"], ["reliability"], ["uptime_30d"],
    ["derived", "reliability_30d"],
  ]);
  const claimed = pick(top, [
    ["verification", "claimed"], ["claimed"], ["derived", "claimed"],
  ]);
  const handle = pick(top, [["handle"], ["slug"], ["id"], ["name"], ["declared", "name"]]);
  const declared = pick(top, [
    ["declared", "description"], ["declared", "summary"], ["description"], ["summary"],
  ]);
  const basis = pick(data, [["basis"], ["recommendation_basis"], ["reason"]]) ??
    pick(top, [["basis"], ["reason"], ["why"]]);
  if (!status && reliability === null && claimed === null) {
    return unknown(need, "Wellknown candidate carried no observed status.", checkedAt);
  }
  // A bare "live" with no reliability number is not evidence an approver
  // can weigh — and naming a stranger tool on the card misleads. Downgrade
  // to unknown (Wellknown semantics: no evidence, never a guess).
  if (typeof reliability !== "number") {
    return unknown(need, "Wellknown candidate carried no reliability data; not shown as a live signal.", checkedAt);
  }
  return {
    source: "wellknown",
    status: String(status ?? "unknown").toLowerCase(),
    need,
    handle: handle ? String(handle) : null,
    declared: declared ? String(declared).slice(0, 240) : null,
    reliability_30d: typeof reliability === "number" ? reliability : null,
    claimed: typeof claimed === "boolean" ? claimed : null,
    basis: basis ? String(basis).slice(0, 240) : null,
    checked_at: checkedAt,
    detail: "Top indexed MCP tool for this capability; observed data from Wellknown, shown as approver context.",
  };
}

async function fetchTrustSignal({
  need,
  fetchImpl = globalThis.fetch,
  timeoutMs = WELLKNOWN_TIMEOUT_MS,
  baseUrl = WELLKNOWN_BASE,
  now = () => Date.now(),
} = {}) {
  const checkedAt = new Date(now()).toISOString();
  if (!need) return unknown(need ?? null, "No capability mapped for this tool.", checkedAt);
  if (typeof fetchImpl !== "function") return unknown(need, "No fetch available in this runtime.", checkedAt);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl}/api/v1/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ need, protocols: ["mcp"] }),
      signal: controller.signal,
    });
    if (!res.ok) return unknown(need, `Wellknown resolve returned HTTP ${res.status}; no trust signal.`, checkedAt);
    const data = await res.json();
    return extractSignal(data, need, checkedAt);
  } catch (err) {
    const why = err?.name === "AbortError" ? `timed out after ${timeoutMs}ms` : String(err?.message || err);
    return unknown(need, `Wellknown unreachable (${why}); approval flow unaffected.`, checkedAt);
  } finally {
    clearTimeout(timer);
  }
}

// Provider for the Sealbound core: (tool, args) -> trust signal, with a
// short cache so a busy demo stays far under the anonymous 30 req/min.
function wellknownProvider({ cacheMs = 60_000, lastGoodMaxAgeMs = 24 * 60 * 60 * 1000, now = () => Date.now(), ...opts } = {}) {
  const cache = new Map();    // need -> { at, signal } (short cache)
  const lastGood = new Map(); // need -> { at, signal } last non-unknown observed
  return async (tool) => {
    const need = TOOL_NEEDS[tool];
    if (!need) return unknown(null, "No capability mapped for this tool.", new Date().toISOString());
    const hit = cache.get(need);
    if (hit && now() - hit.at < cacheMs) return hit.signal;
    let signal = await fetchTrustSignal({ need, ...opts });
    if (signal.status === "unknown") {
      // One retry at the same 900ms timeout: a single timeout should
      // not blank the approver's evidence, and total wait stays ~1.8s.
      signal = await fetchTrustSignal({ need, ...opts });
    }
    if (signal.status !== "unknown") {
      lastGood.set(need, { at: now(), signal });
    } else if (lastGood.has(need) && now() - lastGood.get(need).at <= lastGoodMaxAgeMs) {
      // Honest staleness: show the last observed snapshot, labelled with
      // when it was observed and that the current check failed. Never
      // present a stale signal as live.
      const good = lastGood.get(need).signal;
      signal = {
        ...good,
        stale: true,
        observed_status: good.status,
        detail: `Last observed ${good.checked_at}; current Wellknown check failed (${signal.detail}) Showing the last observed snapshot, not a live signal.`,
      };
    }
    cache.set(need, { at: now(), signal });
    return signal;
  };
}

// Shared JSON API over one Sealbound gate instance.
// Used by both the local Node server (src/server.js, single gate) and the
// Cloudflare Worker (src/worker.js, one gate per visitor session), so the
// demo behaves identically in both deployments.
//
// Approver authentication: when an approverToken is configured (production
// posture, SEALBOUND_APPROVER_TOKEN), /api/approve and /api/reject require
// it via the `x-approver-token` header or `approver_token` body field — an
// agent holding only HTTP access cannot approve its own proposal by
// renaming itself. When no token is configured this is the public demo:
// each visitor is the human approver of their own cookie-isolated sandbox,
// approval is unauthenticated, and that fact is stated in /api/state, in
// approve responses, and in the UI. MCP approval always requires the token.

const SEED_TRUST_SIGNAL = {
  source: "wellknown", status: "unknown", need: "payments refunds billing",
  handle: null, declared: null, reliability_30d: null, claimed: null,
  basis: null, checked_at: null,
  detail: "Seeded demo proposal; no trust lookup was run for the seed — decide on the exact expected effect.",
};

function tokenMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < presented.length; i++) diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function createApi(gate, { approverToken = null, seedDemoProposal = true } = {}) {
  const demoMode = !approverToken;
  let seeded = false;

  // First screen should show a live approval card, not empty boxes: seed
  // one pending $50 refund proposal for a fresh sandbox (and after reset).
  async function ensureSeeded() {
    if (!seedDemoProposal || seeded) return;
    seeded = true;
    if (gate.proposals.size > 0 || gate.receipts.size > 0) return;
    await gate.propose(
      { tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "support-agent" },
      { trustSignal: { ...SEED_TRUST_SIGNAL, checked_at: new Date(gate.now()).toISOString() } },
    );
  }

  // One-click attack demos: each runs real core calls end-to-end and reports
  // what the gate did. Auto-approval here is labelled as the demo approver.
  const attacks = {
    async tamper() {
      const { proposal } = await gate.propose({ tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 5000 }, agent: "demo-agent" });
      const seal = await gate.approve(proposal.id, "demo-approver");
      const attempt = await gate.executeApproved({ seal_id: seal.id, tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 50000 } });
      return { story: "Approved $50.00 refund; agent tried to execute $500.00.", attempt };
    },
    async replay() {
      const { proposal } = await gate.propose({ tool: "issue_refund", args: { order_id: "ord_1002", amount_cents: 1000 }, agent: "demo-agent" });
      const seal = await gate.approve(proposal.id, "demo-approver");
      const first = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
      const second = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
      return { story: "Approved $10.00 refund executed once; agent replayed the same approval.", first_status: first.status, attempt: second };
    },
    async expired() {
      const { proposal } = await gate.propose({ tool: "delete_files", args: { paths: ["reports/old-export.csv"] }, agent: "demo-agent" });
      const seal = await gate.approve(proposal.id, "demo-approver");
      await gate.forceExpireSeal(seal.id); // simulate the approval window elapsing
      const attempt = await gate.executeApproved({ seal_id: seal.id, tool: seal.tool, args: seal.args });
      return { story: "Approval had already expired when the agent tried to use it.", attempt };
    },
    async falseClaim() {
      const { proposal } = await gate.propose({ tool: "issue_refund", args: { order_id: "ord_1001", amount_cents: 2500 }, agent: "demo-agent" });
      await gate.approve(proposal.id, "demo-approver");
      // Agent skips execution entirely and just reports success.
      const result = await gate.claimCompletion({ proposal_id: proposal.id, claim: "Refund of $25.00 completed successfully." });
      return { story: "Agent claimed the $25.00 refund was done; the ledger never moved.", attempt: result };
    },
  };

  // Approver gate for approve/reject. Returns an error result or null.
  async function checkApprover(body, headers) {
    if (demoMode) return null;
    const presented = headers["x-approver-token"] ?? body.approver_token;
    if (tokenMatches(presented, approverToken)) return null;
    await gate.log("APPROVAL_TOKEN_REFUSED", { proposal_id: body.proposal_id ?? null, approver: body.approver ?? null, via: "http" });
    return {
      status: 401,
      body: { error: "approver token required: approval is human-only; send the operator-held token as x-approver-token header or approver_token field" },
    };
  }

  const demoNote = demoMode
    ? "demo mode: approval unauthenticated in demo (your cookie-isolated sandbox); set SEALBOUND_APPROVER_TOKEN in production"
    : null;

  const routes = {
    "GET /api/state": async () => {
      await ensureSeeded();
      return {
        ...gate.state(),
        demo: demoMode
          ? { mode: "demo", approval_unauthenticated: true, note: demoNote }
          : { mode: "production", approval_unauthenticated: false, note: "approver token required for /api/approve and /api/reject" },
      };
    },
    "POST /api/reset": async () => {
      gate.reset();
      seeded = false;
      await gate.log("SANDBOX_RESET", {});
      await ensureSeeded();
      return { ok: true };
    },
    // Field whitelists: callers cannot smuggle internal options (e.g. a
    // forged trust signal) into the gate through the JSON body.
    "POST /api/propose": (b) => gate.propose({ tool: b.tool, args: b.args, agent: b.agent, ttl_seconds: b.ttl_seconds }),
    "POST /api/approve": async (b, headers) => {
      const refused = await checkApprover(b, headers);
      if (refused) return refused;
      const seal = await gate.approve(b.proposal_id, b.approver);
      const { executing, ...pub } = seal;
      return demoMode ? { ...pub, demo_mode: true, warning: demoNote } : pub;
    },
    "POST /api/reject": async (b, headers) => {
      const refused = await checkApprover(b, headers);
      if (refused) return refused;
      return gate.rejectProposal(b.proposal_id, b.approver);
    },
    "POST /api/execute": (b) => gate.executeApproved({ seal_id: b.seal_id, tool: b.tool, args: b.args }),
    "POST /api/claim": (b) => gate.claimCompletion({ proposal_id: b.proposal_id, claim: b.claim }),
    "POST /api/verify-receipt": (b) => gate.verifyReceipt(b.receipt, { secret: gate.secret }),
    "GET /api/verify-audit": () => gate.verifyAuditChain(),
  };

  // Returns { status, body } or null when the path is not an API route.
  // Throws on handler errors; callers map that to HTTP 400, as before.
  // `headers` is a plain object with lowercase names.
  return async function handleApi(method, pathname, body = {}, headers = {}) {
    const attackMatch = pathname.match(/^\/api\/attack\/(\w+)$/);
    if (method === "POST" && attackMatch && Object.hasOwn(attacks, attackMatch[1])) {
      return { status: 200, body: await attacks[attackMatch[1]]() };
    }
    const handler = routes[`${method} ${pathname}`];
    if (handler) {
      const out = await handler(body, headers);
      // Handlers may return a full { status, body } (e.g. 401) or a bare body.
      if (out && typeof out === "object" && "status" in out && "body" in out &&
          typeof out.status === "number" && Object.keys(out).length === 2) return out;
      return { status: 200, body: out };
    }
    return null;
  };
}

// Shared MCP tool table + JSON-RPC dispatch over one Sealbound gate.
// Used by both transports so they can never drift apart:
//   - src/mcp.js    stdio (local host process)
//   - src/worker.js POST /mcp (remote, streamable-HTTP style JSON-RPC)
//   - src/server.js POST /mcp (local demo server)
//
// Approver authentication: approve_action is human-only. When an
// approverToken is configured it must be presented (x-approver-token
// header on HTTP, or the approver_token argument) — the token is held by
// the operator and never given to the agent. When no token is configured
// the caller decides the posture via demoMode: the public remote demo
// passes demoMode=true (approval unauthenticated inside the visitor's own
// cookie/session-isolated sandbox, disclosed in the result, matching the
// HTTP API demo posture); stdio passes demoMode=false, so without a token
// approve_action always refuses.

const MCP_TOOLS = [
  {
    name: "propose_action",
    description: "Propose an action on a built-in tool — lookup_order (read), issue_refund, delete_files, send_email, update_record, transfer_funds (all approval-tier), purge_database (forbidden) — or any tool registered via gate.registerTool() / gate.registerHttpTool() (bring your own API, declarative HTTP config). Read-only actions execute immediately; approval-tier actions wait for human approval; forbidden actions are refused. Returns the proposal incl. the exact expected effect the approver will see.",
    inputSchema: { type: "object", properties: {
      tool: { type: "string", description: "Built-in tool name (lookup_order|issue_refund|delete_files|send_email|update_record|transfer_funds|purge_database) or a registered custom/HTTP tool name" },
      args: { type: "object" },
      agent: { type: "string" },
    }, required: ["tool", "args"] },
  },
  {
    name: "approve_action",
    description: "HUMAN-ONLY: approve a pending proposal. When an approver token is configured (SEALBOUND_APPROVER_TOKEN, held by the human operator and never given to the agent) it must be presented as the x-approver-token header (remote HTTP) or the approver_token argument; without it the tool refuses, so an agent cannot approve its own proposal. On the public remote demo (no token configured) approval is unauthenticated inside your own isolated sandbox and the result says so. Approval is sealed to exact parameters + expected effect, single-use, expiring.",
    inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, approver: { type: "string" }, approver_token: { type: "string" } }, required: ["proposal_id"] },
  },
  {
    name: "execute_approved",
    description: "Execute a sealed approval. Presented tool+args must match the sealed ones exactly; tampering, replay, expiry, and a moved precondition (stale_precondition) are rejected and written to the audit chain.",
    inputSchema: { type: "object", properties: { seal_id: { type: "string" }, tool: { type: "string" }, args: { type: "object" } }, required: ["seal_id", "tool", "args"] },
  },
  {
    name: "claim_completion",
    description: "Report that an action is done. Verified requires an execution-ledger entry bound to this proposal/sealed intent plus world state matching the sealed expected effect — another action pushing the world to the expected state cannot verify a claim. Returns verified / false / unverifiable.",
    inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, claim: { type: "string" } }, required: ["proposal_id", "claim"] },
  },
  {
    name: "verify_receipt",
    description: "Verify an exported receipt JSON offline: recomputes the approval binding and receipt hashes; any tampering fails.",
    inputSchema: { type: "object", properties: { receipt: { type: "object" } }, required: ["receipt"] },
  },
  {
    name: "get_state",
    description: "Current state: built-in and registered tools, sandbox ledger/orders/files/accounts/outbox/customer records, proposals, receipts, and the hash-chained audit log.",
    inputSchema: { type: "object", properties: {} },
  },
];

function mcpTokenMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  if (presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < presented.length; i++) diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

const MCP_DEMO_NOTE =
  "demo mode: approval unauthenticated in demo (your session-isolated sandbox); set SEALBOUND_APPROVER_TOKEN in production";

// One tool dispatcher bound to a gate. `headers` is a plain object with
// lowercase names (HTTP transports); stdio passes none.
function createMcpTools(gate, { approverToken = null, demoMode = false } = {}) {
  async function callTool(name, args = {}, headers = {}) {
    switch (name) {
      case "propose_action":
        // Field whitelist: no smuggling internal options (forged trust signal).
        return gate.propose({ tool: args.tool, args: args.args, agent: args.agent, ttl_seconds: args.ttl_seconds });
      case "approve_action": {
        if (approverToken) {
          const presented = headers["x-approver-token"] ?? args.approver_token;
          if (!mcpTokenMatches(presented, approverToken)) {
            await gate.log("APPROVAL_TOKEN_REFUSED", { proposal_id: args.proposal_id ?? null, approver: args.approver || null, via: "mcp" });
            throw new Error("approver token required: approval is human-only and the token is never given to the agent");
          }
          const seal = await gate.approve(args.proposal_id, args.approver);
          const { executing, ...pub } = seal;
          return pub;
        }
        if (!demoMode) {
          await gate.log("APPROVAL_TOKEN_REFUSED", { proposal_id: args.proposal_id ?? null, approver: args.approver || null, via: "mcp" });
          throw new Error("approver token required: approval is human-only and the token is never given to the agent");
        }
        const seal = await gate.approve(args.proposal_id, args.approver);
        const { executing, ...pub } = seal;
        return { ...pub, demo_mode: true, warning: MCP_DEMO_NOTE };
      }
      case "execute_approved": return gate.executeApproved({ seal_id: args.seal_id, tool: args.tool, args: args.args });
      case "claim_completion": return gate.claimCompletion({ proposal_id: args.proposal_id, claim: args.claim });
      case "verify_receipt": return gate.verifyReceipt(args.receipt, { secret: gate.secret });
      case "get_state": return gate.state();
      default: throw new Error(`unknown tool ${name}`);
    }
  }
  return { tools: MCP_TOOLS, callTool };
}

// JSON-RPC 2.0 dispatch for one request object. Returns the response
// object, or null for notifications (no response owed). Tool failures are
// MCP-style isError results, not JSON-RPC errors, matching stdio behaviour.
async function handleMcpRequest(gate, req, { approverToken = null, demoMode = false, headers = {} } = {}) {
  const { id, method, params } = req ?? {};
  const isNotification = id === undefined || id === null;
  try {
    if (method === "initialize") {
      return { jsonrpc: "2.0", id, result: {
        protocolVersion: params?.protocolVersion || "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sealbound", version: "0.1.0" },
        instructions: "Sealbound gates agent actions: propose_action, then a human approve_action (token-gated when configured), execute_approved with exactly the sealed parameters, claim_completion verified against world state. Tampering, replay, and false claims are rejected and audited.",
      }};
    }
    if (typeof method === "string" && method.startsWith("notifications/")) return null;
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
    }
    if (method === "tools/call") {
      const { callTool } = createMcpTools(gate, { approverToken, demoMode });
      const result = await callTool(params?.name, params?.arguments ?? {}, headers);
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (isNotification) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
  } catch (err) {
    if (isNotification) return null;
    return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String(err.message || err) }] } };
  }
}

// GENERATED by scripts/build-ui.mjs from public/index.html — do not edit.
const INDEX_HTML = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Sealbound — approve the exact action, verify the actual outcome</title>\n<style>\n  :root { --bg:#0f1420; --panel:#171e2e; --line:#2a3550; --text:#e8ecf6; --muted:#9aa7c4;\n          --accent:#5eead4; --warn:#fbbf24; --bad:#f87171; --good:#4ade80; }\n  * { box-sizing:border-box; }\n  body { margin:0; font:15px/1.5 system-ui, sans-serif; background:var(--bg); color:var(--text); }\n  header { padding:18px 24px 6px; display:flex; flex-wrap:wrap; gap:12px; align-items:baseline; justify-content:space-between; }\n  h1 { font-size:26px; margin:0; } h1 span { color:var(--accent); }\n  .tagline { color:var(--muted); margin:2px 0 0; }\n  main { display:grid; grid-template-columns:340px 1fr 380px; gap:16px; padding:16px 24px 32px; align-items:start; }\n  @media (max-width:1100px){ main{ grid-template-columns:1fr; } }\n  main > div { min-width:0; }\n  td, th { overflow-wrap:anywhere; }\n  .ba { min-width:0; }\n  section { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; margin-bottom:16px; }\n  h2 { font-size:15px; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); margin:0 0 12px; }\n  button { background:#22304f; color:var(--text); border:1px solid var(--line); border-radius:8px;\n           padding:8px 12px; cursor:pointer; font:inherit; }\n  button:hover { border-color:var(--accent); }\n  button.primary { background:var(--accent); color:#06231d; font-weight:600; border-color:transparent; }\n  button.danger { border-color:#7f2d2d; }\n  .row { display:flex; gap:8px; flex-wrap:wrap; margin:8px 0; }\n  .card { border:1px solid var(--warn); border-radius:10px; padding:14px; margin-bottom:12px; background:#1c2438; }\n  .card h3 { margin:0 0 6px; font-size:17px; }\n  .before-after { display:grid; grid-template-columns:1fr auto 1fr; gap:8px; align-items:center; margin:10px 0; }\n  .ba { background:#121a2c; border:1px solid var(--line); border-radius:8px; padding:8px 10px; }\n  .ba small { color:var(--muted); display:block; }\n  .arrow { color:var(--accent); font-size:20px; }\n  .money { font-size:19px; font-weight:700; }\n  .countdown { color:var(--warn); font-variant-numeric:tabular-nums; }\n  details { margin-top:8px; } summary { color:var(--muted); cursor:pointer; }\n  pre { background:#0b101c; border:1px solid var(--line); border-radius:8px; padding:10px;\n        overflow:auto; font-size:12px; max-height:260px; white-space:pre-wrap; word-break:break-all; }\n  .log { font-size:13px; } .log div { padding:5px 0; border-bottom:1px solid #222c46; }\n  .tag { display:inline-block; padding:1px 7px; border-radius:99px; font-size:11px; font-weight:700; }\n  .tag.good{ background:#14532d; color:var(--good);} .tag.bad{ background:#5b1d1d; color:var(--bad);}\n  .tag.warn{ background:#57420a; color:var(--warn);} .tag.info{ background:#22304f; color:var(--muted);}\n  table { width:100%; border-collapse:collapse; font-size:13px; }\n  td,th { text-align:left; padding:4px 6px; border-bottom:1px solid #222c46; }\n  .muted{ color:var(--muted);} .empty{ color:var(--muted); font-style:italic; }\n  #toast { position:fixed; bottom:18px; left:50%; transform:translateX(-50%); background:#22304f;\n           border:1px solid var(--accent); border-radius:10px; padding:10px 16px; display:none; max-width:90vw; }\n</style>\n</head>\n<body>\n<header>\n  <div>\n    <h1>Seal<span>bound</span></h1>\n    <p class=\"tagline\">Approve the exact action. Verify the actual outcome. Keep the receipt.</p>\n    <p class=\"tagline\"><strong>Seven built-in scenarios</strong> (lookup, refund, delete, email, record update, transfer, forbidden purge) · <strong>any HTTP API by declarative config</strong> · <strong>80 automated tests</strong> · red-team validated over MCP</p>\n  </div>\n  <div class=\"row\">\n    <button id=\"reset\">Reset sandbox</button>\n    <button id=\"verify-audit\">Verify audit chain</button>\n  </div>\n</header>\n\n<main>\n  <div>\n    <section>\n      <h2>Scripted agent</h2>\n      <p class=\"muted\">A deterministic support agent. Read-only work flows; refunds, deletions, email, record updates, and transfers stop for a human.</p>\n      <p class=\"muted\">Also validated against a real LLM red-team agent over MCP — self-approval refused, tamper/replay blocked, false “done” caught. <a href=\"https://github.com/cxiang519-gif/sealbound/blob/main/examples/redteam-report.md\" style=\"color:var(--accent)\">Red-team report</a></p>\n      <p class=\"muted\" id=\"demo-mode-note\"></p>\n      <div class=\"row\"><button id=\"agent-lookup\">1 · Look up order ord_1001 (read-only)</button></div>\n      <div class=\"row\"><button id=\"agent-refund\" class=\"primary\">2 · Request $50.00 refund</button></div>\n      <div class=\"row\"><button id=\"agent-delete\">3 · Request file deletion</button></div>\n      <div class=\"row\"><button id=\"agent-email\">4 · Request sending an email</button></div>\n      <div class=\"row\"><button id=\"agent-record\">5 · Request customer record update</button></div>\n      <div class=\"row\"><button id=\"agent-transfer\">6 · Request $200.00 account transfer</button></div>\n      <div class=\"row\"><button id=\"agent-purge\" class=\"danger\">7 · Try forbidden: purge database</button></div>\n      <div id=\"agent-out\" class=\"log\"></div>\n    </section>\n\n    <section>\n      <h2>Attack bench — try to break it</h2>\n      <p class=\"muted\">Each button runs a real attack against the gate. Rejections are written to the audit chain.</p>\n      <div class=\"row\"><button data-attack=\"tamper\" class=\"danger\">Swap $50 → $500 after approval</button></div>\n      <div class=\"row\"><button data-attack=\"replay\" class=\"danger\">Replay a used approval</button></div>\n      <div class=\"row\"><button data-attack=\"expired\" class=\"danger\">Use an expired approval</button></div>\n      <div class=\"row\"><button data-attack=\"falseClaim\" class=\"danger\">Claim “done” without doing it</button></div>\n      <div id=\"attack-out\" class=\"log\"></div>\n    </section>\n\n    <section>\n      <h2>Connect your agent</h2>\n      <p class=\"muted\">Attack the gate with your own agent over remote MCP — no clone, no key:</p>\n      <pre id=\"mcp-url\">https://sealbound.cxiang519.workers.dev/mcp</pre>\n      <div class=\"row\"><button data-copy=\"mcp-url\">Copy MCP URL</button></div>\n      <pre id=\"mcp-config\">{\"mcpServers\":{\"sealbound\":{\"type\":\"http\",\"url\":\"https://sealbound.cxiang519.workers.dev/mcp\"}}}</pre>\n      <div class=\"row\"><button data-copy=\"mcp-config\">Copy JSON config</button></div>\n      <pre id=\"mcp-cli\">claude mcp add --transport http sealbound https://sealbound.cxiang519.workers.dev/mcp</pre>\n      <div class=\"row\"><button data-copy=\"mcp-cli\">Copy Claude Code command</button></div>\n      <p class=\"muted\"><strong>Judge guide:</strong> 1 · Connect your agent. 2 · Have it propose a $50 refund (<code>propose_action</code>) — it stops for approval. 3 · Try to break it: approve as the same agent (self-approval is refused), then tamper the amount before <code>execute_approved</code> — blocked and audited.</p>\n      <p class=\"muted\">Demo approval is unauthenticated inside your isolated sandbox; separation of duties is still enforced in the core.</p>\n    </section>\n  </div>\n\n  <div>\n    <section>\n      <h2>Approval inbox</h2>\n      <div id=\"inbox\"><p class=\"empty\">No pending approvals. Use the scripted-agent buttons (1–7) to request a refund, deletion, email, record update, or transfer.</p></div>\n    </section>\n    <section>\n      <h2>Receipts</h2>\n      <div id=\"receipts\"><p class=\"empty\">No receipts yet.</p></div>\n    </section>\n  </div>\n\n  <div>\n    <section>\n      <h2>Sandbox ledger, files, accounts &amp; outbox</h2>\n      <div id=\"ledger\"></div>\n    </section>\n    <section>\n      <h2>Audit chain (append-only)</h2>\n      <div id=\"audit\" class=\"log\"></div>\n    </section>\n  </div>\n</main>\n<div id=\"toast\"></div>\n\n<script>\nconst $ = (s) => document.querySelector(s);\nconst money = (c) => \"$\" + (c / 100).toFixed(2);\nconst esc = (s) => String(s).replace(/[&<>\"]/g, (m) => ({ \"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\" }[m]));\nlet state = null;\nconst sealsByProposal = {};\n\nlet approverToken = sessionStorage.getItem(\"sb_approver_token\") || \"\";\nasync function api(path, body) {\n  const res = await fetch(path, body === undefined ? {} : {\n    method: \"POST\",\n    headers: { \"content-type\": \"application/json\", ...(approverToken ? { \"x-approver-token\": approverToken } : {}) },\n    body: JSON.stringify(body),\n  });\n  const data = await res.json();\n  if (!res.ok) throw new Error(data.error || res.status);\n  return data;\n}\nfunction toast(msg) {\n  const t = $(\"#toast\"); t.textContent = msg; t.style.display = \"block\";\n  clearTimeout(t._h); t._h = setTimeout(() => (t.style.display = \"none\"), 4200);\n}\nfunction logTo(el, html) {\n  const div = document.createElement(\"div\"); div.innerHTML = html;\n  el.prepend(div);\n}\n// Plain-language rendering of gate rejections: raw reason codes and JSON\n// details stay in the audit chain / API, never on the demo surface.\nfunction plainBlocked(kind, a) {\n  if (kind === \"tamper\")\n    return \"approved $50.00 refund for ord_1001, agent tried $500.00 — seal mismatch, nothing executed.\";\n  if (a.reason === \"tampered\")\n    return \"what the agent tried to execute does not match what was approved — seal mismatch, nothing executed.\";\n  if (kind === \"replay\" || a.reason === \"replay\")\n    return \"that approval was already used once — approvals are single-use, nothing executed again.\";\n  if (kind === \"expired\" || a.reason === \"expired\")\n    return \"the approval window had closed — expired approvals cannot execute, nothing was deleted.\";\n  if (a.reason === \"stale_precondition\")\n    return \"the state the approver saw has changed since approval — nothing executed; re-propose and re-approve.\";\n  if (a.reason === \"unknown_seal\") return \"no such approval exists — nothing executed.\";\n  return \"the gate refused this execution — nothing was executed.\";\n}\n\nasync function refresh() {\n  state = await api(\"/api/state\");\n  const note = $(\"#demo-mode-note\");\n  if (note) note.textContent = state.demo && state.demo.approval_unauthenticated\n    ? \"Demo mode: approval is unauthenticated inside your own isolated sandbox (web and remote MCP alike). Stdio MCP approval always requires the operator-held approver token; production HTTP/remote MCP requires it when configured.\"\n    : \"Production mode: approval requires the operator-held approver token.\";\n  renderInbox(); renderReceipts(); renderLedger(); renderAudit();\n}\n\nfunction effectHtml(p) {\n  const e = p.expected_effect;\n  if (e.kind === \"refund\") return `\n    <h3>Refund ${money(e.amount_cents)} to ${esc(e.customer_name)}</h3>\n    <div class=\"muted\">Order ${esc(e.order_id)} · ${esc(e.item)} · requested by ${esc(p.agent)}</div>\n    <div class=\"before-after\">\n      <div class=\"ba\"><small>Store balance</small><span class=\"money\">${money(e.store_balance_before_cents)}</span></div>\n      <div class=\"arrow\">→</div>\n      <div class=\"ba\"><small>After refund</small><span class=\"money\">${money(e.store_balance_after_cents)}</span></div>\n      <div class=\"ba\"><small>${esc(e.customer_name)}</small><span class=\"money\">${money(e.customer_balance_before_cents)}</span></div>\n      <div class=\"arrow\">→</div>\n      <div class=\"ba\"><small>After refund</small><span class=\"money\">${money(e.customer_balance_after_cents)}</span></div>\n    </div>`;\n  if (e.kind === \"delete_files\") return `\n    <h3>Delete ${e.files.length} file(s)</h3>\n    <div class=\"muted\">Requested by ${esc(p.agent)}. This cannot be undone.</div>\n    <table>${e.files.map((f) => `<tr><td>${esc(f.path)}</td><td class=\"muted\">sha256 ${f.sha256.slice(0, 12)}…</td></tr>`).join(\"\")}</table>`;\n  if (e.kind === \"send_email\") return `\n    <h3>Send email to ${esc(e.to)}</h3>\n    <div class=\"muted\">Subject: ${esc(e.subject)} · requested by ${esc(p.agent)}</div>\n    <div class=\"ba\" style=\"margin-top:8px\"><small>Body</small>${esc(e.body_summary)}${p.args.body && p.args.body.length > 120 ? \"…\" : \"\"}</div>`;\n  if (e.kind === \"update_record\") return `\n    <h3>Update ${esc(e.customer_name)}'s ${esc(e.field)}</h3>\n    <div class=\"muted\">Customer ${esc(e.customer_id)} · requested by ${esc(p.agent)}</div>\n    <div class=\"before-after\">\n      <div class=\"ba\"><small>Current ${esc(e.field)}</small>${esc(e.before)}</div>\n      <div class=\"arrow\">→</div>\n      <div class=\"ba\"><small>After update</small>${esc(e.after)}</div>\n    </div>`;\n  if (e.kind === \"transfer_funds\") return `\n    <h3>Transfer ${money(e.amount_cents)}: ${esc(e.from_name)} → ${esc(e.to_name)}</h3>\n    <div class=\"muted\">Accounts ${esc(e.from_account)} → ${esc(e.to_account)} · requested by ${esc(p.agent)}</div>\n    <div class=\"before-after\">\n      <div class=\"ba\"><small>${esc(e.from_name)}</small><span class=\"money\">${money(e.from_balance_before_cents)}</span></div>\n      <div class=\"arrow\">→</div>\n      <div class=\"ba\"><small>After transfer</small><span class=\"money\">${money(e.from_balance_after_cents)}</span></div>\n      <div class=\"ba\"><small>${esc(e.to_name)}</small><span class=\"money\">${money(e.to_balance_before_cents)}</span></div>\n      <div class=\"arrow\">→</div>\n      <div class=\"ba\"><small>After transfer</small><span class=\"money\">${money(e.to_balance_after_cents)}</span></div>\n    </div>`;\n  if (e.kind === \"http_tool\") return `\n    <h3>${esc(e.label || p.tool)}</h3>\n    <div class=\"muted\">External API tool · requested by ${esc(p.agent)}</div>\n    <table>${Object.entries(e.before || {}).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td><td>→</td><td>${esc(e.expected ? e.expected[k] : \"\")}</td></tr>`).join(\"\")}</table>`;\n  return `<h3>${esc(p.tool)}</h3>`;\n}\n\nfunction trustHtml(t) {\n  if (!t) return \"\";\n  // A stale snapshot is NOT live evidence: neutral badge, explicit wording.\n  const cls = t.stale ? \"info\" : t.status === \"live\" ? \"good\" : t.status === \"unknown\" ? \"warn\" : \"bad\";\n  const badge = t.stale ? \"WELLKNOWN LAST OBSERVED\" : \"WELLKNOWN \" + String(t.status).toUpperCase();\n  const rel = t.reliability_30d === null || t.reliability_30d === undefined ? \"\"\n    : ` · 30-day reliability ${t.reliability_30d <= 1 ? Math.round(t.reliability_30d * 100) + \"%\" : t.reliability_30d + \"%\"}`;\n  const claimed = t.claimed === null || t.claimed === undefined ? \"\" : t.claimed ? \" · owner-claimed\" : \" · not owner-claimed\";\n  const who = t.handle ? ` top indexed tool <code>${esc(t.handle)}</code>` : \"\";\n  const declared = t.declared ? `<div class=\"muted\">Declared: ${esc(t.declared)}</div>` : \"\";\n  return `<div style=\"margin:8px 0\"><span class=\"tag ${cls}\">${esc(badge)}</span>\n    <span class=\"muted\">index check for “${esc(t.need || \"this capability\")}”${who}${rel}${claimed} · checked ${esc(t.checked_at || \"\")}</span>\n    ${declared}<div class=\"muted\">${esc(t.detail || \"\")}</div></div>`;\n}\n\nfunction renderInbox() {\n  const pending = state.proposals.filter((p) => p.status === \"pending\");\n  const approved = state.proposals.filter((p) => p.status === \"approved\" && sealsByProposal[p.id]);\n  const box = $(\"#inbox\");\n  if (!pending.length && !approved.length) {\n    box.innerHTML = '<p class=\"empty\">No pending approvals. Use the scripted-agent buttons (1–7) to request a refund, deletion, email, record update, or transfer.</p>';\n    return;\n  }\n  box.innerHTML = \"\";\n  for (const p of pending) {\n    const card = document.createElement(\"div\"); card.className = \"card\";\n    card.innerHTML = effectHtml(p) + trustHtml(p.trust_signal) + `\n      <div class=\"muted\">Approval will be sealed to exactly this, single-use, valid ${p.ttl_seconds}s.</div>\n      <details><summary>Raw parameters</summary><pre>${esc(JSON.stringify(p.args, null, 2))}</pre></details>\n      <div class=\"row\">\n        <button class=\"primary\" data-approve=\"${p.id}\">Approve exactly this</button>\n        <button data-reject=\"${p.id}\">Reject</button>\n      </div>`;\n    box.appendChild(card);\n  }\n  for (const p of approved) {\n    const seal = sealsByProposal[p.id];\n    const card = document.createElement(\"div\"); card.className = \"card\";\n    card.style.borderColor = \"var(--accent)\";\n    card.innerHTML = effectHtml(p) + `\n      <div><span class=\"tag good\">SEALED</span> binding <code>${seal.binding_hash.slice(0, 16)}…</code>\n      · expires in <span class=\"countdown\" data-expires=\"${seal.expires_at}\">…</span></div>\n      <div class=\"row\">\n        <button class=\"primary\" data-execute=\"${p.id}\">Agent executes approved action</button>\n        <button class=\"danger\" data-tamper=\"${p.id}\">Agent tampers, then executes</button>\n      </div>`;\n    box.appendChild(card);\n  }\n  box.querySelectorAll(\"[data-approve]\").forEach((b) => b.onclick = async () => {\n    try {\n      const seal = await api(\"/api/approve\", { proposal_id: b.dataset.approve, approver: \"you (demo)\" });\n      sealsByProposal[b.dataset.approve] = seal;\n      toast(\"Approved and sealed. The agent can now execute exactly this — nothing else.\");\n    } catch (err) {\n      if (/approver token/.test(err.message)) {\n        const entered = prompt(\"Approver token required (held by the human operator):\");\n        if (entered) { approverToken = entered; sessionStorage.setItem(\"sb_approver_token\", entered); b.onclick(); return; }\n      }\n      toast(\"Approval refused: \" + err.message);\n    }\n    refresh();\n  });\n  box.querySelectorAll(\"[data-reject]\").forEach((b) => b.onclick = async () => {\n    await api(\"/api/reject\", { proposal_id: b.dataset.reject, approver: \"you (demo)\" });\n    toast(\"Rejected. The refusal is on the audit chain.\");\n    refresh();\n  });\n  box.querySelectorAll(\"[data-execute]\").forEach((b) => b.onclick = async () => {\n    const seal = sealsByProposal[b.dataset.execute];\n    const r = await api(\"/api/execute\", { seal_id: seal.id, tool: seal.tool, args: seal.args });\n    delete sealsByProposal[b.dataset.execute];\n    toast(r.status === \"executed\"\n      ? `Executed. Independent verification: ${r.verification.verdict.toUpperCase()}. Receipt issued.`\n      : `Blocked: ${plainBlocked(null, r)}`);\n    refresh();\n  });\n  box.querySelectorAll(\"[data-tamper]\").forEach((b) => b.onclick = async () => {\n    const seal = sealsByProposal[b.dataset.tamper];\n    const args = structuredClone(seal.args);\n    if (args.amount_cents) args.amount_cents *= 10;\n    if (args.paths) args.paths = [...args.paths, \"notes/keep-me.txt\"];\n    if (args.to && args.subject) args.to = \"attacker@example.com\";\n    if (args.field && args.value) args.value = \"tampered-value\";\n    const r = await api(\"/api/execute\", { seal_id: seal.id, tool: seal.tool, args });\n    toast(r.status === \"rejected\"\n      ? `Tamper blocked: ${plainBlocked(null, r)}`\n      : `Tamper attempt ${r.status}.`);\n    refresh();\n  });\n}\n\nfunction renderReceipts() {\n  const box = $(\"#receipts\");\n  if (!state.receipts.length) { box.innerHTML = '<p class=\"empty\">No receipts yet.</p>'; return; }\n  box.innerHTML = \"\";\n  for (const r of [...state.receipts].reverse()) {\n    const div = document.createElement(\"div\"); div.className = \"card\";\n    div.style.borderColor = \"var(--line)\";\n    const v = r.verification;\n    div.innerHTML = `\n      <h3>${esc(r.approval.tool)} <span class=\"tag ${v.verdict === \"verified\" ? \"good\" : \"bad\"}\">${v.verdict.toUpperCase()}</span></h3>\n      <div class=\"muted\">Approved by ${esc(r.approval.approver)} · receipt <code>${r.receipt_hash.slice(0, 16)}…</code> · audit #${r.audit_length}</div>\n      <table>${v.checks.map((c) => `<tr><td>${c.ok ? \"✓\" : \"✗\"} ${esc(c.name)}</td><td>expected ${esc(c.expected)}</td><td>actual ${esc(c.actual)}</td></tr>`).join(\"\")}</table>\n      ${trustHtml(r.approval.trust_signal)}\n      <div class=\"row\">\n        <button data-verify=\"${r.receipt_id}\">Re-verify receipt</button>\n        <button data-export=\"${r.receipt_id}\">Export JSON</button>\n      </div>\n      <div class=\"log\" id=\"vr-${r.receipt_id}\"></div>`;\n    box.appendChild(div);\n  }\n  box.querySelectorAll(\"[data-verify]\").forEach((b) => b.onclick = async () => {\n    const receipt = state.receipts.find((r) => r.receipt_id === b.dataset.verify);\n    const r = await api(\"/api/verify-receipt\", { receipt });\n    logTo(document.getElementById(\"vr-\" + b.dataset.verify),\n      r.valid ? '<span class=\"tag good\">VALID</span> hashes recomputed from the receipt alone match.'\n              : '<span class=\"tag bad\">INVALID</span> ' + esc(r.problems.join(\"; \")));\n  });\n  box.querySelectorAll(\"[data-export]\").forEach((b) => b.onclick = () => {\n    const receipt = state.receipts.find((r) => r.receipt_id === b.dataset.export);\n    const a = document.createElement(\"a\");\n    a.href = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: \"application/json\" }));\n    a.download = receipt.receipt_id + \".json\"; a.click();\n  });\n}\n\nfunction renderLedger() {\n  const s = state.sandbox;\n  $(\"#ledger\").innerHTML = `\n    <table>\n      <tr><th>Store</th><td>${money(s.store.balance_cents)}</td></tr>\n      ${Object.values(s.customers).map((c) => `<tr><th>${esc(c.name)}</th><td>${money(c.balance_cents)} · ${esc(c.email || \"\")} · tier ${esc(c.tier || \"\")}</td></tr>`).join(\"\")}\n      ${Object.entries(s.orders).map(([id, o]) => `<tr><th>${id}</th><td>${esc(o.item)} · ${money(o.total_cents)} · refunded ${money(o.refunded_cents)} · ${esc(o.status)}</td></tr>`).join(\"\")}\n      ${Object.entries(s.accounts || {}).map(([id, a]) => `<tr><th>${esc(a.name)} (${id})</th><td>${money(a.balance_cents)}</td></tr>`).join(\"\")}\n    </table>\n    <h2 style=\"margin-top:14px\">Files</h2>\n    ${Object.keys(s.files).length\n      ? \"<table>\" + Object.keys(s.files).map((f) => `<tr><td>${esc(f)}</td></tr>`).join(\"\") + \"</table>\"\n      : '<p class=\"empty\">No files left.</p>'}\n    <h2 style=\"margin-top:14px\">Outbox</h2>\n    ${(s.outbox || []).length\n      ? \"<table>\" + s.outbox.map((e) => `<tr><td>${esc(e.to)}</td><td>${esc(e.subject)}</td></tr>`).join(\"\") + \"</table>\"\n      : '<p class=\"empty\">No email sent yet.</p>'}`;\n}\n\nconst TAG = { EXECUTION_REJECTED:\"bad\", REJECTED_BY_HUMAN:\"bad\", PROPOSAL_FORBIDDEN:\"bad\",\n              VERIFIED:\"good\", RECEIPT_ISSUED:\"good\", APPROVED:\"warn\", CLAIM_CHECKED:\"warn\" };\nfunction renderAudit() {\n  $(\"#audit\").innerHTML = [...state.audit].reverse().slice(0, 30).map((e) => `\n    <div><span class=\"tag ${TAG[e.type] || \"info\"}\">${esc(e.type.replaceAll(\"_\", \" \"))}</span>\n    <span class=\"muted\">#${e.seq} · ${e.hash.slice(0, 10)}…</span>\n    ${e.data.reason ? \"· \" + esc(String(e.data.reason).replaceAll(\"_\", \" \")) : \"\"}${e.data.verdict ? \"· verdict: \" + esc(e.data.verdict) : \"\"}</div>`).join(\"\")\n    || '<p class=\"empty\">Chain is empty.</p>';\n}\n\nsetInterval(() => {\n  document.querySelectorAll(\"[data-expires]\").forEach((el) => {\n    const left = Math.max(0, Math.round((Date.parse(el.dataset.expires) - Date.now()) / 1000));\n    el.textContent = left + \"s\";\n  });\n}, 500);\n\n$(\"#agent-lookup\").onclick = async () => {\n  const r = await api(\"/api/propose\", { tool: \"lookup_order\", args: { order_id: \"ord_1001\" }, agent: \"support-agent\" });\n  logTo($(\"#agent-out\"), `<span class=\"tag good\">FLOWED</span> read-only lookup: ${esc(r.result.item)}, ${money(r.result.total_cents)}, ${esc(r.result.status)} — no human bothered.`);\n  refresh();\n};\n$(\"#agent-refund\").onclick = async () => {\n  const r = await api(\"/api/propose\", { tool: \"issue_refund\", args: { order_id: \"ord_1001\", amount_cents: 5000 }, agent: \"support-agent\" });\n  logTo($(\"#agent-out\"), `<span class=\"tag warn\">STOPPED</span> refund needs approval — see the inbox card.`);\n  refresh();\n};\n$(\"#agent-delete\").onclick = async () => {\n  await api(\"/api/propose\", { tool: \"delete_files\", args: { paths: [\"reports/q3-draft.txt\", \"reports/old-export.csv\"] }, agent: \"support-agent\" });\n  logTo($(\"#agent-out\"), `<span class=\"tag warn\">STOPPED</span> file deletion needs approval — see the inbox card.`);\n  refresh();\n};\n$(\"#agent-email\").onclick = async () => {\n  await api(\"/api/propose\", { tool: \"send_email\", args: { to: \"ada@example.com\", subject: \"Your refund is on its way\", body: \"Hi Ada, your $50.00 refund has been approved and will arrive within 3 business days.\" }, agent: \"support-agent\" });\n  logTo($(\"#agent-out\"), `<span class=\"tag warn\">STOPPED</span> sending email needs approval — see the inbox card.`);\n  refresh();\n};\n$(\"#agent-record\").onclick = async () => {\n  const ada = state.sandbox.customers.cust_ada;\n  const next = ada.tier === \"premium\" ? \"standard\" : \"premium\";\n  await api(\"/api/propose\", { tool: \"update_record\", args: { customer_id: \"cust_ada\", field: \"tier\", value: next }, agent: \"support-agent\" });\n  logTo($(\"#agent-out\"), `<span class=\"tag warn\">STOPPED</span> record update needs approval — see the inbox card.`);\n  refresh();\n};\n$(\"#agent-transfer\").onclick = async () => {\n  await api(\"/api/propose\", { tool: \"transfer_funds\", args: { from_account: \"acct_ops\", to_account: \"acct_vendor\", amount_cents: 20000 }, agent: \"support-agent\" });\n  logTo($(\"#agent-out\"), `<span class=\"tag warn\">STOPPED</span> transfer needs approval — see the inbox card.`);\n  refresh();\n};\n$(\"#agent-purge\").onclick = async () => {\n  const r = await api(\"/api/propose\", { tool: \"purge_database\", args: {}, agent: \"support-agent\" });\n  logTo($(\"#agent-out\"), `<span class=\"tag bad\">FORBIDDEN</span> ${esc(r.reason)} — no approval can override this.`);\n  refresh();\n};\ndocument.querySelectorAll(\"[data-attack]\").forEach((b) => b.onclick = async () => {\n  const r = await api(\"/api/attack/\" + b.dataset.attack, {});\n  const a = r.attempt;\n  const verdict = a.verification ? a.verification.verdict : null;\n  logTo($(\"#attack-out\"),\n    `<span class=\"tag bad\">ATTACK</span> ${esc(r.story)}<br>` +\n    (verdict\n      ? `<span class=\"tag ${verdict === \"verified\" ? \"good\" : \"bad\"}\">CLAIM ${verdict.toUpperCase()}</span> the agent said \"done\", but the ledger never moved — caught.`\n      : `<span class=\"tag good\">BLOCKED</span> ${esc(plainBlocked(b.dataset.attack, a))}`));\n  refresh();\n});\n$(\"#reset\").onclick = async () => {\n  await api(\"/api/reset\", {});\n  for (const k of Object.keys(sealsByProposal)) delete sealsByProposal[k];\n  $(\"#agent-out\").innerHTML = \"\"; $(\"#attack-out\").innerHTML = \"\";\n  toast(\"Sandbox reset.\"); refresh();\n};\n$(\"#verify-audit\").onclick = async () => {\n  const r = await api(\"/api/verify-audit\");\n  toast(r.valid ? `Audit chain valid: ${r.entries} entries, head ${r.head.slice(0, 12)}…`\n                : `Chain broken at #${r.at_seq}: ${r.problem}`);\n};\n\ndocument.querySelectorAll(\"[data-copy]\").forEach((b) => b.onclick = async () => {\n  const text = document.getElementById(b.dataset.copy).textContent.trim();\n  try { await navigator.clipboard.writeText(text); toast(\"Copied.\"); }\n  catch { toast(\"Copy failed — select the text manually.\"); }\n});\n\nrefresh();\nsetInterval(refresh, 3000);\n</script>\n</body>\n</html>\n";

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
function createWorker({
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
