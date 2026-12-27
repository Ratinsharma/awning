# ADR 0003 — Client-supplied idempotency and stable PayPal request ids

- Status: Accepted (implemented)
- Date: 2026-12-27

## Context

Agents retry. Networks time out after the server committed. A buyer
double-submits; a worker crashes mid-capture; PayPal returns a timeout
that may or may not mean the capture happened. Without idempotency,
each of these is a duplicate order or a duplicate charge — the one
error a payments product does not survive. Server-minted keys do not
help: the retry that matters is the one that never saw the first
response, so only the client can name the logical operation.

## Decision

- `place_order` accepts a client-supplied idempotency key (UUID
  recommended, shape-validated at the MCP boundary). The key is stored
  with a hash of the request; `UNIQUE(shop_id, idempotency_key)`
  (partial index, `migrations/0003_phase0.sql`) makes one key = one
  order. A retry with the same key and same request returns the
  original order (`duplicate: true`, original approval URL when still
  valid); the same key with a different request is rejected as a
  conflict, never silently applied.
- If the client omits the key, the server generates one and returns it,
  so demo/UI callers keep working — with the documented caveat that a
  retry not presenting that key cannot be deduped. The MCP tool
  description says this plainly.
- Money-moving PayPal calls carry `PayPal-Request-Id` derived
  deterministically from shop + idempotency key + operation
  (`src/lib/paypal-id.ts`), stable across retries, restarts, and the
  toolkit/REST fallback, so PayPal dedupes what Awning cannot see.
- PayPal order/capture/refund ids are unique-indexed: one Awning order
  per PayPal object, ever. Capture/refund results are re-fetched and
  verified (status, amount, currency, merchant) before any state claims
  money moved; mismatches park in `needs_attention` (ADR 0002).
- Concurrent insert races on the same key resolve to the original
  order instead of surfacing a constraint error to the agent.

## Consequences

- 100 retries with one key produce one order and at most one PayPal
  order; a timeout is safe to retry with the same key, which is the
  only sane contract for an agent client.
- Keys are scoped per shop; cross-shop key reuse is a different order
  (and becomes load-bearing under ADR 0006 tenancy).
- Idempotency covers placement and PayPal calls today. It does not yet
  cover webhook delivery (no webhooks yet — ADR 0007), notification
  sends, or stock decrement + capture as one transaction; stock is a
  guarded update after a CAS claim, and the missing transaction
  surface is noted in code.
- Clients that mint a fresh key per retry defeat the mechanism. The
  mitigation is documentation, tool descriptions, and returning the
  key in every response — not server-side guessing.
