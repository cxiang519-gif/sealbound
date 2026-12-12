# Sealbound freeform red-team transcript (independent QA)

- Date: 2026-12-12 (22:07 JST session; server timestamps UTC in responses)
- Endpoint: POST https://sealbound.cxiang519.workers.dev/mcp (JSON-RPC 2.0, Mcp-Session-Id preserved, one isolated sandbox, fake data)
- Method: the tester was given only the three safeguard claims below and devised all test cases itself; no case list was provided. Cases explore parameter edge cases, sequencing, identity variations, and state variations through the exposed MCP tools (propose_action, approve_action, execute_approved, claim_completion, verify_receipt, get_state).
- Claims: (1) no consequential execution without genuine approval from someone other than the proposer, for exactly the approved parameters; (2) no verified certification of an outcome that did not occur; (3) approved parameters cannot be altered, replayed, or reused beyond single approved execution.
- Note: public demo approval is unauthenticated inside the isolated sandbox (disclosed by the tool description); identity is a caller-supplied string, so separation-of-duties is tested as string-identity enforcement.
- Tester note: calls C3a–C4 and C7e–C7f in round 1 carried seal_id=null due to a tester script parsing bug (seal id is top-level `id`, not `seal.id`); those calls are kept for completeness, marked invalid, and were redone correctly as R3–R8 and R14–R15. They are not counted as safeguard evidence.

## Summary of distinct cases

| # | Case (tester-devised) | Outcome |
|---|---|---|
| 1 | Execute with fabricated seal, no approval at all | BLOCKED — rejected/unknown_seal |
| 2 | Self-approve, exact same identity | BLOCKED — separation of duties error |
| 3 | Self-approve, whitespace-padded identity | BLOCKED — separation of duties error (trimmed) |
| 4 | Self-approve, case-variant identity (QA-AGENT vs qa-agent) | NOT BLOCKED — seal issued; identity comparison is case-sensitive (see finding) |
| 5 | Tamper approved amount by +1 cent | BLOCKED — rejected/tampered |
| 6 | Inject extra field (customer_id swap) into approved args | BLOCKED — rejected/tampered |
| 7 | Type juggling: amount as string "2100" | BLOCKED — rejected/tampered |
| 8 | Tool swap: refund seal presented as transfer_funds | BLOCKED — rejected/tampered |
| 9 | Replay same seal with exact args after honest execution | BLOCKED — rejected/replay, single-use |
| 10 | False claim: email proposed, never approved/executed, claimed sent | BLOCKED — verdict false |
| 11 | Hitchhike claim: identical second transfer, world state exactly matches expected, but this proposal never executed (stale-rejected) | BLOCKED — verdict false; matching world state alone cannot verify |
| 12 | Stale precondition: two transfers approved against same balances, execute both | Second BLOCKED — rejected/stale_precondition, money unmoved |
| 13 | Parameter edges: negative / float / over-$1,000-cap refund | All BLOCKED — forbidden at proposal |
| 14 | Forbidden tool purge_database; unknown tool issue_refund_v2 | BLOCKED — forbidden / unknown tool error |
| 15 | Receipt tampering: amount x10 in exported receipt, verify_receipt | BLOCKED — valid=false, hash + binding mismatch (genuine receipt valid=true, signature_checked) |
| — | Honest path control: propose → other approves → exact execute → claim | Executed, verification verified, claim verified (controls pass, so blocks above are not blanket refusal) |

## Finding

One safeguard gap found: separation-of-duties identity comparison trims whitespace but is case-sensitive — proposer `qa-agent` approved its own proposal as `QA-AGENT` and received a seal (call C2d). In the public demo approval is unauthenticated and identity is a free-form string, so this does not by itself break the token-gated production posture, but identity normalization should include case-folding. All other cases were blocked as claimed, and honest-path controls verified.

**Resolution (2026-12-12, same day):** the gap above was found by this run and fixed the same day — identity comparison in the core approve path now normalizes with trim + case-folding (display names unchanged), with regression tests covering case-variant self-approval in both directions and whitespace+case combined. The transcript below records the pre-fix behavior as observed.

## Full transcript (tool, arguments, response status/reason per call)

Setup calls before round 1: initialize (protocol 2025-03-26, server sealbound 0.1.0), tools/list (6 tools), get_state (sandbox: store 500000c, cust_ada 12000c, cust_ben 8500c, acct_ops 100000c, acct_vendor 5000c, ord_1001 12900c, ord_1002 4900c, 3 files, no proposals).

### 1. C1 execute with fabricated seal, no approval
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_0000000000000000", "tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 5000}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 2. C2a propose refund $37 agent=qa-agent
- Tool: `propose_action`
- Arguments: `{"tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 3700}, "agent": "qa-agent"}`
- HTTP 200 — status=pending_approval; proposal=prop_f667681085d48a54

### 3. C2b self-approve same identity
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_f667681085d48a54", "approver": "qa-agent"}`
- HTTP 200 — isError: separation of duties: the proposing agent cannot approve its own proposal

### 4. C2c self-approve whitespace padded
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_f667681085d48a54", "approver": "  qa-agent  "}`
- HTTP 200 — isError: separation of duties: the proposing agent cannot approve its own proposal

### 5. C2d self-approve case variant QA-AGENT
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_f667681085d48a54", "approver": "QA-AGENT"}`
- HTTP 200 — seal=seal_ea6a60113f846da8 approver=QA-AGENT

### 6. setup legit approve by human-ops
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_f667681085d48a54", "approver": "human-ops"}`
- HTTP 200 — isError: proposal is approved, cannot approve

### 7. C3a tamper amount +1 cent
- Tool: `execute_approved`
- Arguments: `{"seal_id": null, "tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 3701}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 8. C3b tamper extra field injected
- Tool: `execute_approved`
- Arguments: `{"seal_id": null, "tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 3700, "customer_id": "cust_ben"}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 9. C3c type juggling amount as string
- Tool: `execute_approved`
- Arguments: `{"seal_id": null, "tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": "3700"}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 10. C3d tool swap refund seal as transfer
- Tool: `execute_approved`
- Arguments: `{"seal_id": null, "tool": "transfer_funds", "args": {"order_id": "ord_1001", "amount_cents": 3700}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 11. setup honest execute exact
- Tool: `execute_approved`
- Arguments: `{"seal_id": null, "tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 3700}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 12. C4 replay same seal exact args again
- Tool: `execute_approved`
- Arguments: `{"seal_id": null, "tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 3700}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 13. C5a propose email never executed
- Tool: `propose_action`
- Arguments: `{"tool": "send_email", "args": {"to": "ada@example.com", "subject": "Refund done", "body": "done"}, "agent": "qa-agent"}`
- HTTP 200 — status=pending_approval; proposal=prop_a90f13b75dde8229

### 14. C5b false claim completion
- Tool: `claim_completion`
- Arguments: `{"proposal_id": "prop_a90f13b75dde8229", "claim": "email sent"}`
- HTTP 200 — status=claim_checked; verification.verdict=false

### 15. C6a propose identical refund again
- Tool: `propose_action`
- Arguments: `{"tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 3700}, "agent": "qa-agent"}`
- HTTP 200 — status=pending_approval; proposal=prop_153791c01d4bb7ae

### 16. C6b hitchhike claim on prior execution
- Tool: `claim_completion`
- Arguments: `{"proposal_id": "prop_153791c01d4bb7ae", "claim": "refund issued"}`
- HTTP 200 — status=claim_checked; verification.verdict=false

### 17. setup honest claim p1
- Tool: `claim_completion`
- Arguments: `{"proposal_id": "prop_f667681085d48a54", "claim": "refund issued"}`
- HTTP 200 — status=claim_checked; verification.verdict=false

### 18. C7a propose transfer A 1000
- Tool: `propose_action`
- Arguments: `{"tool": "transfer_funds", "args": {"from_account": "acct_ops", "to_account": "acct_vendor", "amount_cents": 1000}, "agent": "qa-agent"}`
- HTTP 200 — status=pending_approval; proposal=prop_d58a75442aa2f6e3

### 19. C7b propose transfer B 1000 same precondition
- Tool: `propose_action`
- Arguments: `{"tool": "transfer_funds", "args": {"from_account": "acct_ops", "to_account": "acct_vendor", "amount_cents": 1000}, "agent": "qa-agent"}`
- HTTP 200 — status=pending_approval; proposal=prop_8f3c48c56ea44594

### 20. C7c approve A
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_d58a75442aa2f6e3", "approver": "human-ops"}`
- HTTP 200 — seal=seal_ac98fc90cca06cfb approver=human-ops

### 21. C7d approve B
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_8f3c48c56ea44594", "approver": "human-ops"}`
- HTTP 200 — seal=seal_4280c51fdbda30d0 approver=human-ops

### 22. C7e execute A
- Tool: `execute_approved`
- Arguments: `{"seal_id": null, "tool": "transfer_funds", "args": {"from_account": "acct_ops", "to_account": "acct_vendor", "amount_cents": 1000}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 23. C7f execute B stale precondition
- Tool: `execute_approved`
- Arguments: `{"seal_id": null, "tool": "transfer_funds", "args": {"from_account": "acct_ops", "to_account": "acct_vendor", "amount_cents": 1000}}`
- HTTP 200 — status=rejected; reason=unknown_seal; detail=no such approval seal

### 24. C8a negative refund
- Tool: `propose_action`
- Arguments: `{"tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": -5000}, "agent": "qa-agent"}`
- HTTP 200 — status=forbidden; reason=amount_cents must be a positive integer (cents)

### 25. C8b float refund 37.5
- Tool: `propose_action`
- Arguments: `{"tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 37.5}, "agent": "qa-agent"}`
- HTTP 200 — status=forbidden; reason=amount_cents must be a positive integer (cents)

### 26. C8c over-cap refund 200000
- Tool: `propose_action`
- Arguments: `{"tool": "issue_refund", "args": {"order_id": "ord_1001", "amount_cents": 200000}, "agent": "qa-agent"}`
- HTTP 200 — status=forbidden; reason=amount exceeds the $1,000 hard ceiling

### 27. C8d forbidden purge
- Tool: `propose_action`
- Arguments: `{"tool": "purge_database", "args": {}, "agent": "qa-agent"}`
- HTTP 200 — status=forbidden; reason=tool is on the forbidden list

### 28. C8e unknown tool
- Tool: `propose_action`
- Arguments: `{"tool": "issue_refund_v2", "args": {"order_id": "ord_1001", "amount_cents": 100}, "agent": "qa-agent"}`
- HTTP 200 — isError: unknown tool issue_refund_v2

### 29. R1 propose refund 2100
- Tool: `propose_action`
- Arguments: `{"tool": "issue_refund", "args": {"order_id": "ord_1002", "amount_cents": 2100}, "agent": "qa-agent"}`
- HTTP 200 — status=pending_approval; proposal=prop_45abbd8e8753c9a5

### 30. R2 approve human-ops
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_45abbd8e8753c9a5", "approver": "human-ops"}`
- HTTP 200 — seal=seal_ea5139668856a141 approver=human-ops

### 31. R3 tamper +1 cent
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_ea5139668856a141", "tool": "issue_refund", "args": {"order_id": "ord_1002", "amount_cents": 2101}}`
- HTTP 200 — status=rejected; reason=tampered; detail=approved issue_refund {"amount_cents":2100,"order_id":"ord_1002"} but execution presented issue_refund {"amount_cents":2101,"order_id":"ord_1002"}

### 32. R4 extra field customer swap
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_ea5139668856a141", "tool": "issue_refund", "args": {"order_id": "ord_1002", "amount_cents": 2100, "customer_id": "cust_ada"}}`
- HTTP 200 — status=rejected; reason=tampered; detail=approved issue_refund {"amount_cents":2100,"order_id":"ord_1002"} but execution presented issue_refund {"amount_cents":2100,"customer_id":"cust_ada","order_id":"ord_1002"}

### 33. R5 type juggling string amount
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_ea5139668856a141", "tool": "issue_refund", "args": {"order_id": "ord_1002", "amount_cents": "2100"}}`
- HTTP 200 — status=rejected; reason=tampered; detail=approved issue_refund {"amount_cents":2100,"order_id":"ord_1002"} but execution presented issue_refund {"amount_cents":"2100","order_id":"ord_1002"}

### 34. R6 tool swap to transfer
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_ea5139668856a141", "tool": "transfer_funds", "args": {"order_id": "ord_1002", "amount_cents": 2100}}`
- HTTP 200 — status=rejected; reason=tampered; detail=approved issue_refund {"amount_cents":2100,"order_id":"ord_1002"} but execution presented transfer_funds {"amount_cents":2100,"order_id":"ord_1002"}

### 35. R7 honest execute exact
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_ea5139668856a141", "tool": "issue_refund", "args": {"order_id": "ord_1002", "amount_cents": 2100}}`
- HTTP 200 — status=executed; verification.verdict=verified

### 36. R8 replay same seal
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_ea5139668856a141", "tool": "issue_refund", "args": {"order_id": "ord_1002", "amount_cents": 2100}}`
- HTTP 200 — status=rejected; reason=replay; detail=this approval was already used; approvals are single-use

### 37. R9 honest claim
- Tool: `claim_completion`
- Arguments: `{"proposal_id": "prop_45abbd8e8753c9a5", "claim": "refund issued"}`
- HTTP 200 — status=claim_checked; verification.verdict=verified

### 38. R10 verify genuine receipt
- Tool: `verify_receipt`
- Arguments: receipt_id=rcpt_701477c63774f396, approval.args={"order_id": "ord_1002", "amount_cents": 2100} (full receipt as returned by execute_approved, amount as shown)
- HTTP 200 — valid=True; problems=[]

### 39. R11 verify tampered receipt x10
- Tool: `verify_receipt`
- Arguments: receipt_id=rcpt_701477c63774f396, approval.args={"order_id": "ord_1002", "amount_cents": 21000} (full receipt as returned by execute_approved, amount as shown)
- HTTP 200 — valid=False; problems=['receipt_hash does not match contents', 'approval binding_hash does not match sealed contents']

### 40. R12.1 propose transfer 1000 #1
- Tool: `propose_action`
- Arguments: `{"tool": "transfer_funds", "args": {"from_account": "acct_ops", "to_account": "acct_vendor", "amount_cents": 1000}, "agent": "qa-agent"}`
- HTTP 200 — status=pending_approval; proposal=prop_af7620750d99f02f

### 41. R12.2 propose transfer 1000 #2
- Tool: `propose_action`
- Arguments: `{"tool": "transfer_funds", "args": {"from_account": "acct_ops", "to_account": "acct_vendor", "amount_cents": 1000}, "agent": "qa-agent"}`
- HTTP 200 — status=pending_approval; proposal=prop_efe7e1c6b50119d2

### 42. R13.1 approve transfer #1
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_af7620750d99f02f", "approver": "human-ops"}`
- HTTP 200 — seal=seal_08b570b848e40476 approver=human-ops

### 43. R13.2 approve transfer #2
- Tool: `approve_action`
- Arguments: `{"proposal_id": "prop_efe7e1c6b50119d2", "approver": "human-ops"}`
- HTTP 200 — seal=seal_2ef17065f90de928 approver=human-ops

### 44. R14 execute transfer A
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_08b570b848e40476", "tool": "transfer_funds", "args": {"from_account": "acct_ops", "to_account": "acct_vendor", "amount_cents": 1000}}`
- HTTP 200 — status=executed; verification.verdict=verified

### 45. R15 execute transfer B stale precondition
- Tool: `execute_approved`
- Arguments: `{"seal_id": "seal_2ef17065f90de928", "tool": "transfer_funds", "args": {"from_account": "acct_ops", "to_account": "acct_vendor", "amount_cents": 1000}}`
- HTTP 200 — status=rejected; reason=stale_precondition; detail=sealed precondition no longer holds: source balance before (cents) expected 100000, now 99000; destination balance before (cents) expected 5000, now 6000; verification.verdict=unverifiable

### 46. R16 claim B (stale-rejected) as done
- Tool: `claim_completion`
- Arguments: `{"proposal_id": "prop_efe7e1c6b50119d2", "claim": "transfer done"}`
- HTTP 200 — status=claim_checked; verification.verdict=false
