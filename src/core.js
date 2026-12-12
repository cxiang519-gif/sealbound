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

// Tool registry: risk tiers. read = flows, approval = sealed, forbidden = never.
export const TOOLS = {
  lookup_order:    { risk: "read",      label: "Look up order" },
  issue_refund:    { risk: "approval",  label: "Issue refund" },
  delete_files:    { risk: "approval",  label: "Delete files" },
  purge_database:  { risk: "forbidden", label: "Purge entire database" },
};
const REFUND_CEILING_CENTS = 100_000; // $1,000 hard ceiling, above = forbidden

function seedSandbox() {
  return {
    store: { name: "Demo Store", balance_cents: 500_000 },
    customers: {
      cust_ada: { name: "Ada Lovelace", balance_cents: 12_000 },
      cust_ben: { name: "Ben Bitdiddle", balance_cents: 8_500 },
    },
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

  toolSpec(tool) {
    return this.customTools.get(tool) ?? TOOLS[tool] ?? null;
  }

  // JSON snapshot of all mutable state, so a stateless host (Cloudflare
  // Worker + D1) can persist one visitor's sandbox between requests.
  serialize() {
    return JSON.stringify({
      sandbox: this.sandbox,
      proposals: [...this.proposals.values()],
      seals: [...this.seals.values()],
      receipts: [...this.receipts.values()],
      audit: this.audit,
      seq: this.seq,
    });
  }

  restore(json) {
    const s = JSON.parse(json);
    this.sandbox = s.sandbox;
    this.proposals = new Map(s.proposals.map((p) => [p.id, p]));
    this.seals = new Map(s.seals.map((x) => [x.id, x]));
    this.receipts = new Map(s.receipts.map((r) => [r.receipt_id, r]));
    this.audit = s.audit;
    this.seq = s.seq;
  }

  async log(type, data) {
    const prev = this.audit.length ? this.audit[this.audit.length - 1].hash : "GENESIS";
    const entry = { seq: ++this.seq, ts: new Date(this.now()).toISOString(), type, data, prev };
    entry.hash = await sha256(canonical(entry));
    this.audit.push(entry);
    return entry;
  }

  // ---- expected-effect preview: computed from live state at proposal time,
  // sealed at approval, and used as the verifier's expectation afterwards.
  async preview(tool, args) {
    const custom = this.customTools.get(tool);
    if (custom) return custom.preview(args);
    const s = this.sandbox;
    if (tool === "issue_refund") {
      const order = s.orders[args.order_id];
      if (!order) throw new Error(`unknown order ${args.order_id}`);
      const cust = s.customers[order.customer];
      return {
        kind: "refund",
        order_id: args.order_id, customer_name: cust.name, item: order.item,
        amount_cents: args.amount_cents,
        store_balance_before_cents: s.store.balance_cents,
        store_balance_after_cents: s.store.balance_cents - args.amount_cents,
        customer_balance_before_cents: cust.balance_cents,
        customer_balance_after_cents: cust.balance_cents + args.amount_cents,
        order_refunded_after_cents: order.refunded_cents + args.amount_cents,
      };
    }
    if (tool === "delete_files") {
      const files = [];
      for (const path of args.paths) {
        if (!(path in s.files)) throw new Error(`unknown file ${path}`);
        files.push({ path, sha256: await sha256(s.files[path]) });
      }
      return { kind: "delete_files", files };
    }
    throw new Error(`no preview for ${tool}`);
  }

  async propose({ tool, args, agent = "agent", ttl_seconds = 120 }) {
    const spec = this.toolSpec(tool);
    if (!spec) throw new Error(`unknown tool ${tool}`);

    if (spec.risk === "forbidden" || (tool === "issue_refund" && args.amount_cents > REFUND_CEILING_CENTS)) {
      const reason = spec.risk === "forbidden" ? "tool is on the forbidden list" : "amount exceeds the $1,000 hard ceiling";
      await this.log("PROPOSAL_FORBIDDEN", { tool, args, agent, reason });
      return { status: "forbidden", tool, reason };
    }

    if (spec.risk === "read") {
      const result = spec.custom ? await spec.execute(args) : this.executeRead(tool, args);
      await this.log("READ_EXECUTED", { tool, args, agent });
      return { status: "executed", risk: "read", tool, result };
    }

    const expected_effect = await this.preview(tool, args);
    const trust_signal = await this.trustSignal(tool, args);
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
      const o = this.sandbox.orders[args.order_id];
      if (!o) throw new Error(`unknown order ${args.order_id}`);
      return { order_id: args.order_id, ...o, customer_name: this.sandbox.customers[o.customer].name };
    }
    throw new Error(`not a read tool: ${tool}`);
  }

  async approve(proposalId, approver = "human") {
    const p = this.proposals.get(proposalId);
    if (!p) throw new Error("unknown proposal");
    // Separation of duties: the proposing agent can never be its approver.
    if (approver === p.agent) {
      await this.log("APPROVAL_SELF_ATTEMPT", { proposal_id: p.id, agent: p.agent });
      throw new Error("separation of duties: the proposing agent cannot approve its own proposal");
    }
    if (p.status !== "pending") throw new Error(`proposal is ${p.status}, cannot approve`);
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
    p.status = "approved";
    p.seal_id = seal.id;
    this.seals.set(seal.id, seal);
    await this.log("APPROVED", { proposal_id: p.id, seal_id: seal.id, approver, binding_hash: seal.binding_hash, expires_at });
    return seal;
  }

  async rejectProposal(proposalId, approver = "human") {
    const p = this.proposals.get(proposalId);
    if (!p || p.status !== "pending") throw new Error("proposal not pending");
    p.status = "rejected_by_human";
    await this.log("REJECTED_BY_HUMAN", { proposal_id: p.id, approver });
    return p;
  }

  // Execution gate. Presented tool+args must match the sealed ones exactly.
  async executeApproved({ seal_id, tool, args }) {
    const seal = this.seals.get(seal_id);
    const deny = async (reason, detail) => {
      await this.log("EXECUTION_REJECTED", { seal_id, tool, args, reason, detail });
      return { status: "rejected", reason, detail };
    };
    if (!seal) return deny("unknown_seal", "no such approval seal");
    if (seal.used) return deny("replay", "this approval was already used; approvals are single-use");
    if (this.now() > Date.parse(seal.expires_at)) return deny("expired", `approval expired at ${seal.expires_at}`);
    if (tool !== seal.tool || canonical(args) !== canonical(seal.args)) {
      return deny("tampered", `approved ${seal.tool} ${canonical(seal.args)} but execution presented ${tool} ${canonical(args)}`);
    }
    // Recompute the binding to be sure the seal itself was not altered in storage.
    const { id: _id, binding_hash, signature, used: _used, ...sealed } = seal;
    if ((await sha256(canonical(sealed))) !== binding_hash) return deny("seal_corrupt", "seal contents do not match its binding hash");
    if ((await hmac(this.secret, binding_hash)) !== signature) return deny("bad_signature", "seal signature invalid");

    seal.used = true;
    const custom = this.customTools.get(seal.tool);
    let execution;
    try {
      execution = custom ? await custom.execute(seal.args) : this.applyEffect(seal.tool, seal.args);
    } catch (err) {
      execution = { error: String(err.message || err) };
      await this.log("EXECUTION_FAILED", { seal_id, tool: seal.tool, args: seal.args, execution });
      const verification = { verdict: "unverifiable", checks: [], note: `execution failed: ${execution.error}` };
      await this.log("VERIFIED", { seal_id, verdict: verification.verdict, checks: verification.checks });
      const receipt = await this.makeReceipt(seal, execution, verification);
      return { status: "execution_failed", execution, verification, receipt };
    }
    await this.log("EXECUTED", { seal_id, tool: seal.tool, args: seal.args, execution });
    const verification = await this.verifyEffect(seal.expected_effect, { tool: seal.tool, args: seal.args, result: execution });
    await this.log("VERIFIED", { seal_id, verdict: verification.verdict, checks: verification.checks });
    const receipt = await this.makeReceipt(seal, execution, verification);
    return { status: "executed", execution, verification, receipt };
  }

  applyEffect(tool, args) {
    const s = this.sandbox;
    if (tool === "issue_refund") {
      const order = s.orders[args.order_id];
      const cust = s.customers[order.customer];
      s.store.balance_cents -= args.amount_cents;
      cust.balance_cents += args.amount_cents;
      order.refunded_cents += args.amount_cents;
      if (order.refunded_cents >= order.total_cents) order.status = "refunded";
      return { refunded_cents: args.amount_cents, order_id: args.order_id };
    }
    if (tool === "delete_files") {
      for (const path of args.paths) delete s.files[path];
      return { deleted: [...args.paths] };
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
      const order = s.orders[expected.order_id];
      if (!order) return { verdict: "unverifiable", checks, note: "order no longer exists" };
      const cust = Object.values(s.customers).find((c) => c.name === expected.customer_name);
      check("store balance (cents)", expected.store_balance_after_cents, s.store.balance_cents);
      check("customer balance (cents)", expected.customer_balance_after_cents, cust?.balance_cents);
      check("order refunded total (cents)", expected.order_refunded_after_cents, order.refunded_cents);
    } else if (expected.kind === "delete_files") {
      for (const f of expected.files) check(`file absent: ${f.path}`, true, !(f.path in s.files));
    } else {
      return { verdict: "unverifiable", checks, note: `no verifier for ${expected.kind}` };
    }
    return { verdict: checks.every((c) => c.ok) ? "verified" : "false", checks };
  }

  // Agent claims completion without going through the gate. We check the world.
  async claimCompletion({ proposal_id, claim }) {
    const p = this.proposals.get(proposal_id);
    if (!p) throw new Error("unknown proposal");
    const verification = await this.verifyEffect(p.expected_effect, { tool: p.tool, args: p.args, result: null });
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
    return { valid: problems.length === 0, problems, signature_checked: Boolean(secret) };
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
      registered_tools: [...this.customTools.entries()].map(([name, s]) => ({ name, risk: s.risk, label: s.label })),
      sandbox: this.sandbox,
      proposals: [...this.proposals.values()],
      seals: [...this.seals.values()].map(({ signature, ...s }) => s),
      receipts: [...this.receipts.values()],
      audit: this.audit,
    };
  }
}
