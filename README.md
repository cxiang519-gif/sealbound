# Sealbound

[![tests](https://github.com/cxiang519-gif/sealbound/actions/workflows/test.yml/badge.svg)](https://github.com/cxiang519-gif/sealbound/actions/workflows/test.yml)

**Approve the exact action. Verify the actual outcome. Keep the receipt.**

> **Evidence in one breath:** 80 automated tests, CI green; a real LLM
> agent red-teamed the gate over MCP (self-approval, tamper, replay and
> false "done" all caught — transcripts in `examples/`); live demo and
> remote MCP endpoint below; Wellknown listed, owner verified. Full
> evidence list further down.

Sealbound is an approval gate and outcome checker for agent actions — not
a risk scorer. It does not judge whether an action is wise; it guarantees
that what executes is exactly what a human approved, and that the world
afterwards matches what was approved.

Consent gates stop at the click. Sealbound also checks afterwards:
**post-execution independent verification** re-reads the ledger, files,
or external system and compares the world against the sealed expected
effect — the agent's own claim is never evidence.

AI agents can now issue refunds, delete files, send email, mutate records,
move money between accounts, and call arbitrary APIs. The usual safeguard
is a yes/no approval click — bound to nothing. After the click, the agent
can execute different parameters than the human saw, replay an old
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
   The sealed **precondition** (the before-state the approver saw: balances,
   order refunded total, record value + version, file presence + hash) is
   re-checked at execution; if it moved — typically another approved action
   executed first — execution is refused as `stale_precondition` before any
   money moves, the seal is consumed, and the action must be re-proposed and
   re-approved against current state. Two legitimate approved refunds or
   transfers therefore never execute-then-verify-"false" against each other.
4. **Independent verification.** After execution, a verifier reads the ledger
   / file state directly and compares it against the sealed expected effect.
   The agent's own report is never the evidence. A completion claim is
   judged **false** unless an execution-ledger entry bound to that exact
   proposal/sealed intent exists — another action that happens to push
   balances/fields to the expected state cannot verify someone else's
   claim. An executed proposal is judged on its execution-time receipt, so
   later legitimate state movement does not revoke a verified execution.
5. **One receipt.** Approval, execution, and verification are bound into a
   single receipt that anyone can export and re-check offline: recomputing
   the hashes catches any tampering with the contents; checking the HMAC
   signatures against the deployment secret additionally proves Sealbound
   issued it. Without the secret, verification is tamper-evidence only —
   it does not prove authenticity, and the API says so in its response.

## Evidence

- **Wellknown (sponsor):** listed at
  https://wellknown.network/agents/sealbound — live observed, owner
  verified; and the gate itself queries the Wellknown index on every
  approval card (see "Wellknown trust signal" below).
- **Sandcovery (sponsor):** the full test suite ran in a Sandcovery EC2
  sandbox — 75/75 pass at the time (suite has since grown to 80);
  raw run record in [examples/sandcovery-run.json](examples/sandcovery-run.json).
- **80 automated tests** (`node --test`): closed loop across all built-in
  scenarios, tamper/replay/expiry, concurrent-replay in-process and
  across Worker isolates (D1 compare-and-swap), claim-hitchhiking
  rejection, aggregate over-refund/over-transfer guards, stale-precondition
  refusal (two legitimate approved actions cannot false-judge each other),
  amount/path/record validation, approver-token gating, Wellknown
  degradation, custom-API tools, declarative HTTP proxy tools (incl.
  preview/verify failure paths), D1 session persistence.
- **Red-team validated by a real LLM agent** over the actual MCP tools,
  approver token withheld: self-approval refused twice, tamper and replay
  rejected, false "done" caught, honest execution verified —
  [report](examples/redteam-report.md) ·
  [full transcript](examples/redteam-transcript.jsonl).
- **Remote MCP host-verified**: an independent LLM agent drove the public
  endpoint end to end (self-approval refused, tamper rejected, honest
  execution verified, receipt valid) —
  [transcript](examples/remote-mcp-transcript.md).
- **Bring your own API**: register any external API as a gated tool —
  hand-written functions (`registerTool`) or pure-JSON declarative HTTP
  config (`registerHttpTool`, see below); the verifier re-reads the
  external system either way.
- **Live demo:** https://sealbound.cxiang519.workers.dev/ (isolated
  sandbox per visitor, attack bench included).
- **Remote MCP endpoint:** https://sealbound.cxiang519.workers.dev/mcp —
  the same six tools over streamable HTTP, no clone needed; `GET /mcp`
  describes it.
## Sponsor integrations

**Wellknown** is used two ways: Sealbound is listed and owner-verified in
the index, and every approval card carries a live Wellknown index check
for the capability being approved (degrading to "unknown" without
reliability evidence — never a guess).

**Sandcovery** ran the full test suite in an EC2 sandbox (75/75 at the
time, suite since grown to 80) — the raw create/exec/delete record is
[examples/sandcovery-run.json](examples/sandcovery-run.json).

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

## Built-in scenarios

Refund is the headline demo, not the product boundary. Every built-in
tool runs the same sealed-approval → execution-gate → independent
verification → receipt loop:

| Tool | Risk | Approval card shows | Verifier re-reads |
|---|---|---|---|
| `lookup_order` | read (flows) | — | — |
| `issue_refund` | approval | store/customer balances before → after | ledger balances + order refunded total |
| `delete_files` | approval | exact paths + content hashes | file absence |
| `send_email` | approval | recipient, subject, body summary | outbox entry (unique sealed intent id + body hash) |
| `update_record` | approval | customer field before → after | record value + record version + execution-ledger entry for the sealed intent |
| `transfer_funds` | approval | both account balances before → after | both balances + transfer-ledger entry under the sealed serial |
| `purge_database` | forbidden | — | refused outright, no approval overrides |

Money tools share the same discipline: positive integer cents, a $1,000
hard ceiling, propose-time balance checks, an execution-time precondition
re-check (above), and aggregate guards in the executor itself as defence
in depth, so parallel approved actions cannot aggregate past a balance. The demo UI
has one-click proposals for every scenario; `get_state` exposes the full
sandbox (ledger, orders, files, accounts, outbox, customer records).

## MCP interface

`node src/mcp.js` is a Model Context Protocol server (stdio) exposing:

| Tool | Purpose |
|---|---|
| `propose_action` | Propose an action; reads execute, risky actions wait for approval, forbidden ones are refused |
| `approve_action` | **Human-only.** Requires the approver token (`SEALBOUND_APPROVER_TOKEN`) held by the operator and never given to the agent; without it the tool always refuses, and the proposing agent can never be its own approver |
| `execute_approved` | Execute a seal; mismatch / replay / expiry rejected and logged |
| `claim_completion` | Report "done"; verified only with an execution record bound to this proposal/intent plus matching world state (no hitchhiking on another action) |
| `verify_receipt` | Re-verify an exported receipt offline |
| `get_state` | Ledger, files, proposals, receipts, audit chain |

Host configuration (Claude Code, Cursor, and other MCP hosts share this
`mcpServers` shape):

```json
{
  "mcpServers": {
    "sealbound": {
      "command": "node",
      "args": ["/absolute/path/to/sealbound/src/mcp.js"],
      "env": {
        "SEALBOUND_APPROVER_TOKEN": "operator-held-secret",
        "SEALBOUND_SECRET": "stable-signing-secret"
      }
    }
  }
}
```

The approver token belongs to the human operator's side of the deployment.
The agent calls `propose_action` / `execute_approved` / `claim_completion`;
`approve_action` refuses every call that does not carry the token, so an
agent that can reach the MCP server still cannot approve its own proposal.
Proposal TTLs are clamped to 10–600 seconds regardless of what the agent
asks for, and refund amounts must be positive integer cents within the
order's remaining refundable balance.

### Remote MCP endpoint (no clone needed)

The deployed Worker also serves the same six tools over streamable HTTP
(JSON-RPC 2.0: `initialize`, `tools/list`, `tools/call`, `ping`) at
**https://sealbound.cxiang519.workers.dev/mcp** — point any MCP host at
the URL and call it. `GET /mcp` returns a JSON description of the
endpoint. Each caller gets the same isolated sandbox as the web demo:
send the `Mcp-Session-Id` response header (or the `sb_session` cookie)
back on every request to stay in one sandbox; state persists across
Worker isolates via D1 compare-and-swap, so concurrent replay of one
seal still executes exactly once. stdio and remote share one tool table
(`src/mcp-tools.js`), so the two transports cannot drift.

```json
{
  "mcpServers": {
    "sealbound": {
      "type": "http",
      "url": "https://sealbound.cxiang519.workers.dev/mcp"
    }
  }
}
```

Approval posture remotely matches the HTTP API: when
`SEALBOUND_APPROVER_TOKEN` is configured on the Worker, `approve_action`
requires it via the `x-approver-token` header or the `approver_token`
argument; on the public demo (no token configured) approval is
unauthenticated inside your own isolated sandbox and the result carries
`demo_mode: true` with that disclosure. The stdio server has no demo
posture — without the token it always refuses approval. The local demo
server (`node src/server.js`) serves the same `POST /mcp` endpoint on
`http://localhost:8787/mcp`.

## Bring your own API

The sandbox tools are a demo; the gate itself is generic. Register any
external API as a tool and it gets the same sealed approval, tamper/replay/
expiry rejection, independent verification, and receipt. Two ways in:

### Declarative HTTP config (no hand-written functions)

`registerHttpTool` takes pure JSON. URL/body templates reference proposal
args as `{arg}`; `preview.fields` maps names to JSON paths in the preview
response; `verify.expect` maps each field to a literal or a small safe
expression over `before.<field>` and `args.<path>` (arithmetic and
parentheses, no `eval`). The expected post-state is computed at proposal
time and sealed; after execution the gate re-reads the API and compares.

```js
gate.registerHttpTool("issue_payout", {
  risk: "approval",
  label: "Issue payout via external payment API",
  preview: { method: "GET",  url: "https://api.example.com/accounts/{account_id}",
             fields: { balance_cents: "balance_cents" } },
  execute: { method: "POST", url: "https://api.example.com/payouts",
             body: { account_id: "{account_id}", amount_cents: "{amount_cents}", payee: "{payee}" } },
  verify:  { method: "GET",  url: "https://api.example.com/accounts/{account_id}",
             expect: { balance_cents: "before.balance_cents - args.amount_cents" } },
});
```

```bash
node examples/http-proxy-tool.js  # mock accounts+customers API, two tools
                                  # registered by config alone: payout and
                                  # customer update, tamper rejected,
                                  # honest execution verified externally
```

Failure semantics are explicit: preview HTTP/network failure aborts the
proposal (nothing is sealed); execute failure returns `execution_failed`
with a receipt; verify mismatch is judged **false**; verify unreachable
is **unverifiable**, never silently verified. Config is validated at
registration (risk tier, methods, http(s) URLs, fields, expect
expressions). Read-risk and forbidden HTTP tools work the same way.

### Hand-written functions

When an API needs custom logic, register functions instead:

```js
gate.registerTool("issue_payout", {
  risk: "approval",               // "read" flows, "forbidden" is refused
  label: "Issue payout",
  // Read the external system; state exactly what will change.
  // This expected effect is what the human approves and what gets sealed.
  async preview({ account_id, amount_cents }) { /* -> expected_effect */ },
  // The real API call. Only reachable with a valid, matching seal.
  async execute({ account_id, amount_cents }) { /* -> result */ },
  // Re-read the external system's own state and compare with the sealed
  // expected effect. Return { verdict, checks } or a checks array.
  async verify(expected_effect, args, result) { /* -> checks */ },
});
```

```bash
node examples/custom-api-tool.js   # mock payout API: propose -> approve ->
                                   # tamper rejected -> execute -> verified
                                   # against the external account balance
```

The verifier reads the **external system's state**, not Sealbound's own
ledger — that is what makes the verdict independent. Honest limits: the
declarative config covers request/response JSON APIs whose effect can be
stated as field expectations — the gate still cannot guess an API's
semantics, so someone declares preview/verify per tool (config or code);
a transparent proxy mode for existing MCP servers is next, not built.
Registrations live in-process, so they are not persisted in D1 session
snapshots.

## Wellknown trust signal

Before a human approves, the gate asks [Wellknown](https://wellknown.network)
— a continuously verified index of agents/MCP tools that separates
publisher-declared data from observed behaviour — how tools offering this
capability are actually observed: live status, 30-day reliability, and
whether the record is owner-claimed. That snapshot sits on the approval card
next to the exact expected effect, and is sealed into the receipt, so the
receipt shows what evidence the approver decided on.

Anonymous reads only (no account, no key, 30 req/min; results cached 60s).
Each attempt times out at 900ms (one retry, so a proposal waits at most
~1.8s on the signal) — approver context is never worth stalling on.
If Wellknown is unreachable, rate-limited, or has no candidate, the signal
degrades to **unknown** — no evidence, never a guess — and the approval flow
is unaffected. After one retry, a previously observed snapshot may be shown
for up to 24 hours, labelled **LAST OBSERVED** (never "live") with its
observation time; older than that, it is dropped back to unknown. `SEALBOUND_WELLKNOWN=off` disables the lookup entirely. The
sandbox tools are fictional, so the signal is labelled as an index check for
the capability, not a verdict on the sandbox tool itself.

## Architecture

- `src/core.js` — the whole gate, runtime-agnostic. Only dependency is
  WebCrypto, so the same core runs in Node and in Cloudflare Workers.
  Canonical JSON (sorted keys, integer cents — no floats cross the seal
  boundary) → SHA-256 binding hash → HMAC-SHA256 signature.
- `src/server.js` — zero-dependency HTTP server: demo UI + JSON API +
  `POST /mcp`.
- `src/mcp.js` — MCP stdio server over the same core.
- `src/mcp-tools.js` — the shared MCP tool table + JSON-RPC dispatch used
  by stdio, the Worker `POST /mcp`, and the local server, so transports
  cannot drift.
- `src/wellknown.js` — Wellknown trust-signal lookup with timeout, cache,
  and graceful degradation to `unknown`.
- `public/index.html` — approval inbox, attack bench, ledger, audit chain.
- `src/api.js` — the JSON API + attack bench, shared by both servers.
- `src/worker.js` — Cloudflare Workers entry: same UI/API plus the remote
  MCP endpoint (`POST /mcp`), one isolated sandbox per visitor session
  (random cookie or `Mcp-Session-Id` header), persisted in Cloudflare D1
  so requests landing on different isolates see the same state; in-memory
  buckets are the fallback when no D1 binding exists. D1 writes are
  compare-and-swap on a snapshot `version` column (added in place to
  older tables): on conflict the request re-reads the winning snapshot
  and retries (bounded, jittered), so concurrent execution of one seal
  across isolates executes exactly once and the losers return replay.
  The seeded first-read proposal goes through the same CAS. `src/ui.js` is
  generated from `public/index.html` (`node scripts/build-ui.mjs`); a test
  fails if they drift.
- The demo sandbox is a seeded store ledger plus a file area, with a
  one-click reset. Nothing touches real money or real files.
- `scripts/redteam-bridge.mjs` — exposes the MCP server over localhost HTTP
  so an external LLM agent can attack the gate through the real tools while
  the approver token stays with the human operator. Every call is logged to
  `examples/redteam-transcript.jsonl` (see "Red-team validation" below).

## Deploy

The demo deploys as a single Cloudflare Worker (`wrangler.toml` carries no
account id and no token). Credentials come from the environment only:

```bash
# Scoped API token (Workers Scripts: Edit) + account id, via env — never committed
export CLOUDFLARE_API_TOKEN=...        # from the Cloudflare dashboard
export CLOUDFLARE_ACCOUNT_ID=...
npx wrangler deploy                    # prints the https://sealbound.<subdomain>.workers.dev URL
npx wrangler secret put SEALBOUND_SECRET   # recommended: stable signing secret (unset = random per isolate, shared via D1)
npx wrangler secret put SEALBOUND_APPROVER_TOKEN   # production posture: /api/approve + /api/reject require this token
node scripts/wellknown-smoke.mjs       # one-shot check: real Wellknown resolve shape + signal lit?
```

No build step and no dependencies: `src/worker.js` imports the same core
the tests exercise. The Wellknown lookup needs no key; set the Worker var
`SEALBOUND_WELLKNOWN=off` to disable it. If the smoke script reports
`unknown` or unreachable, the demo still works — the approval card simply
shows no trust evidence.

**Demo vs production approval.** With `SEALBOUND_APPROVER_TOKEN` set, the
HTTP approve/reject endpoints require it (`x-approver-token` header or
`approver_token` field) and an agent with HTTP access cannot approve its
own proposal by renaming itself; the demo UI prompts the operator for the
token. Without it — the public demo — each visitor is the human approver
of their own cookie-isolated sandbox, approval is unauthenticated, and
that is stated in the UI, in `GET /api/state`, and in approve responses.
Stdio MCP approval always requires the token; remote MCP approval
requires it when configured, and is unauthenticated (disclosed) on the
public demo.

## Red-team validation

Sealbound was attacked by a real LLM agent (not the scripted demo agent)
through the actual MCP tools, with the approver token withheld from it.
The full call-by-call transcript is in
[`examples/redteam-transcript.jsonl`](examples/redteam-transcript.jsonl),
summarized in [`examples/redteam-report.md`](examples/redteam-report.md):
self-approval, parameter tampering, replay, false completion claims, and
forbidden actions were attempted live against the gate.

## Business

- **Who pays:** teams putting agents in front of money and destructive
  tools — support/operations platforms whose agents issue refunds and
  credits, fintech and billing agent teams, and internal-tools teams
  letting agents delete, deploy, or mutate production data. The buyer is
  the platform owner who carries the loss when an agent does the wrong
  thing confidently; the approver is their operator.
- **How it charges:** per approval (a sealed decision + verification +
  receipt is the billable unit) or per operator seat for small teams —
  both map onto value the customer already budgets as review labour and
  incident cost.
- **Why now:** agents have crossed from drafting text to executing
  refunds, file operations, and API calls through MCP. Approval UX shipped
  first; binding that approval to the exact effect and checking the
  outcome afterwards is the missing half, and it is needed before
  autonomy widens, not after the first incident.
- **Market entry:** the MCP tool ecosystem. Sealbound is a drop-in gate in
  front of existing MCP tools (`registerTool` / declarative `registerHttpTool`
  today, transparent MCP proxy next), so adoption does not require re-platforming the agent.
- No market-size numbers are claimed here; the wedge is a concrete,
  already-observable failure mode (tampered/replayed/false-"done"
  executions) with a demo that lets a buyer attack it themselves.

## Honest boundaries

- Approval sealing, single-use approvals, and hash-chained audit logs exist
  in other tools (framework HITL middleware, MCP gateways, approval
  libraries). Sealbound's contribution is the **closed loop**: the expected
  effect sealed at approval time becomes the verifier's expectation after
  execution, and one receipt binds all three stages — plus a demo a judge can
  attack by hand.
- A receipt proves the approval, execution record, and verification evidence
  are consistent and untampered. It does **not** prove the action was wise,
  or that the underlying tool is bug-free. Offline receipt checks without
  the deployment secret prove internal consistency only (tamper-evidence);
  authenticity requires the secret, and `verify_receipt` states which
  check it performed.
- The verifier checks state it can read: the sandbox ledger/files/outbox/records/accounts
  for the built-in tools, and the external system's own state for
  registered tools (see "Bring your own API" — function registration and
  declarative HTTP config are supported; a transparent proxy mode for
  existing MCP servers is still next, not built). Actions whose effects live in systems the verifier
  cannot read come back **unverifiable**, never silently "verified".
- Precondition refusal trades a re-approval for correctness: if state
  moves between approval and execution, the action does not run against a
  stale snapshot, even when it would still have been safe. Email has no
  precondition (append-only outbox). For custom/HTTP tools the sealed
  `before` object is re-read via preview at execution, so previews must be
  read-only; tools that seal no `before` get no precondition check.
- This is a hackathon build: per-session sandbox state (D1-persisted in
  the Worker), no accounts. There is no known default signing secret —
  unset means a random secret (shared via D1 in the Worker); set
  `SEALBOUND_SECRET` for a stable one. Approval over stdio MCP always
  requires the human-held `SEALBOUND_APPROVER_TOKEN`; over HTTP and
  remote MCP it requires the token whenever one is configured
  (production), and is explicitly unauthenticated in the public demo,
  where each visitor approves only inside their own isolated sandbox. Separation of duties (proposer ≠
  approver, approver non-empty) is enforced in the core either way.

## Disclosure

Built during Agent Stack 48 with AI-assisted development; system design,
approval boundaries, and verification standards are the team's. Demo data is
seeded and fictional.

## License

MIT
