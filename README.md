# Sealbound

**Approve the exact action. Verify the actual outcome. Keep the receipt.**

AI agents can now issue refunds, delete files, and call APIs. The usual
safeguard is a yes/no approval click — bound to nothing. After the click, the
agent can execute different parameters than the human saw, replay an old
approval, or simply report "done" when nothing happened.

Sealbound closes that loop:

1. **Risk tiers.** Read-only actions flow without bothering anyone.
   Money-moving and destructive actions stop for a human. Forbidden actions
   are refused outright — no approval can override them.
2. **Sealed approval.** The approver sees exactly what will change (balances
   before → after, the exact files), not raw JSON. Approval is bound by
   SHA-256 + HMAC to the exact tool, parameters, **and expected effect** —
   single-use and expiring.
3. **Execution gate.** Presented parameters must match the sealed ones.
   Tampering, replay, and expired approvals are rejected, and every attempt —
   including refusals — is written to an append-only, hash-chained audit log.
4. **Independent verification.** After execution, a verifier reads the ledger
   / file state directly and compares it against the sealed expected effect.
   The agent's own report is never the evidence. A completion claim that the
   world disagrees with is judged **false**.
5. **One receipt.** Approval, execution, and verification are bound into a
   single receipt that anyone can export and re-verify offline by recomputing
   the hashes.

## Try it

**Live demo:** https://sealbound.cxiang519.workers.dev/ — each visitor gets
an isolated sandbox; no sign-up, no API key.

Zero dependencies. Node 24+.

```bash
node src/server.js        # demo UI at http://localhost:8787
node examples/agent-client.js   # an agent driving the MCP server end-to-end
node --test               # test suite
```

In the demo: let the scripted agent look up an order (flows), request a $50
refund (stops), approve it from the inbox card, then try the attack bench —
swap $50 → $500 after approval, replay a used approval, use an expired one,
or claim "done" without doing it. Every attack is blocked or caught, and
every attempt lands on the audit chain.

## MCP interface

`node src/mcp.js` is a Model Context Protocol server (stdio) exposing:

| Tool | Purpose |
|---|---|
| `propose_action` | Propose an action; reads execute, risky actions wait for approval, forbidden ones are refused |
| `approve_action` | Human approval, sealed to exact parameters + expected effect |
| `execute_approved` | Execute a seal; mismatch / replay / expiry rejected and logged |
| `claim_completion` | Report "done"; independently checked against ledger/files |
| `verify_receipt` | Re-verify an exported receipt offline |
| `get_state` | Ledger, files, proposals, receipts, audit chain |

## Wellknown trust signal

Before a human approves, the gate asks [Wellknown](https://wellknown.network)
— a continuously verified index of agents/MCP tools that separates
publisher-declared data from observed behaviour — how tools offering this
capability are actually observed: live status, 30-day reliability, and
whether the record is owner-claimed. That snapshot sits on the approval card
next to the exact expected effect, and is sealed into the receipt, so the
receipt shows what evidence the approver decided on.

Anonymous reads only (no account, no key, 30 req/min; results cached 60s).
If Wellknown is unreachable, rate-limited, or has no candidate, the signal
degrades to **unknown** — no evidence, never a guess — and the approval flow
is unaffected. `SEALBOUND_WELLKNOWN=off` disables the lookup entirely. The
sandbox tools are fictional, so the signal is labelled as an index check for
the capability, not a verdict on the sandbox tool itself.

## Architecture

- `src/core.js` — the whole gate, runtime-agnostic. Only dependency is
  WebCrypto, so the same core runs in Node and in Cloudflare Workers.
  Canonical JSON (sorted keys, integer cents — no floats cross the seal
  boundary) → SHA-256 binding hash → HMAC-SHA256 signature.
- `src/server.js` — zero-dependency HTTP server: demo UI + JSON API.
- `src/mcp.js` — MCP stdio server over the same core.
- `src/wellknown.js` — Wellknown trust-signal lookup with timeout, cache,
  and graceful degradation to `unknown`.
- `public/index.html` — approval inbox, attack bench, ledger, audit chain.
- `src/api.js` — the JSON API + attack bench, shared by both servers.
- `src/worker.js` — Cloudflare Workers entry: same UI/API, with one
  isolated in-memory sandbox per visitor session (random cookie bucket,
  30-minute idle expiry, capped bucket count), so judges never see each
  other's state. `src/ui.js` is generated from `public/index.html`
  (`node scripts/build-ui.mjs`); a test fails if they drift.
- State is in-memory with a one-click reset; the demo sandbox is a seeded
  store ledger plus a file area. Nothing touches real money or real files.

## Deploy

The demo deploys as a single Cloudflare Worker (`wrangler.toml` carries no
account id and no token). Credentials come from the environment only:

```bash
# Scoped API token (Workers Scripts: Edit) + account id, via env — never committed
export CLOUDFLARE_API_TOKEN=...        # from the Cloudflare dashboard
export CLOUDFLARE_ACCOUNT_ID=...
npx wrangler deploy                    # prints the https://sealbound.<subdomain>.workers.dev URL
npx wrangler secret put SEALBOUND_SECRET   # optional: real signing secret instead of the demo default
node scripts/wellknown-smoke.mjs       # one-shot check: real Wellknown resolve shape + signal lit?
```

No build step and no dependencies: `src/worker.js` imports the same core
the tests exercise. The Wellknown lookup needs no key; set the Worker var
`SEALBOUND_WELLKNOWN=off` to disable it. If the smoke script reports
`unknown` or unreachable, the demo still works — the approval card simply
shows no trust evidence.

## Honest boundaries

- Approval sealing, single-use approvals, and hash-chained audit logs exist
  in other tools (framework HITL middleware, MCP gateways, approval
  libraries). Sealbound's contribution is the **closed loop**: the expected
  effect sealed at approval time becomes the verifier's expectation after
  execution, and one receipt binds all three stages — plus a demo a judge can
  attack by hand.
- A receipt proves the approval, execution record, and verification evidence
  are consistent and untampered. It does **not** prove the action was wise,
  or that the underlying tool is bug-free.
- The verifier checks state it can read (here: the sandbox ledger and files).
  Actions whose effects live in systems the verifier cannot read come back
  **unverifiable**, never silently "verified".
- This is a hackathon build: in-memory state (per-session sandbox buckets
  in the Worker, expiring when idle), demo secret by default
  (`SEALBOUND_SECRET` env/secret to change), no accounts.

## Disclosure

Built during Agent Stack 48 with AI-assisted development; system design,
approval boundaries, and verification standards are the team's. Demo data is
seeded and fictional.

## License

MIT
