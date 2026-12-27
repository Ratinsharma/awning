# ADR 0007 — Append-only ledger, outbox, and webhooks as source of truth

- Status: Accepted (core implemented; RLS/KMS/real-provider wiring deferred) — not implemented. Today: order status + API
  response verification, no ledger, no outbox, no webhooks.
- Date: 2026-12-27

## Context

Today an order's status string and the last PayPal API response are
the record of money. That cannot answer "prove debits equal credits",
cannot reconcile against PayPal automatically, loses events when a
worker dies between an external call and a database write, and treats
polling as truth. Phase 0 made placement idempotent and captures
verified (ADR 0003); the next step is making money a ledger, not a
status.

## Decision (target)

- Explicit order state machine (`quoted → owner_review →
awaiting_buyer_approval → approved → capture_pending → captured →
fulfilled`, with blocked/expired/voided/capture_failed/
  refund_pending → partially_refunded → refunded/chargeback/
  needs_attention branches). Illegal transitions throw; DB CHECK enum
  plus `version` compare-and-swap on every transition.
- Append-only double-entry-lite `ledger_entries` (no UPDATE/DELETE
  grants): buyer_clearing, shop_payable, platform_fee, paypal_fees,
  refunds, chargebacks. Debits equal credits per order/currency;
  a nightly invariant job proves it; balances are rebuildable from
  events. Nothing financial is soft-deleted; price changes never
  mutate historical order lines (frozen snapshots).
- Transactional outbox: every transition writes state + ledger +
  audit event + outbox row in one DB transaction. External calls
  (PayPal, notifications) happen only from outbox workers, with the
  stable request ids of ADR 0003, so a crashed worker completes
  exactly once on retry.
- PayPal webhooks are the source of truth for payment state:
  signature-verified, raw body stored, `UNIQUE(event_id)` dedupe,
  out-of-order safe. Polling/re-fetch is fallback and verification,
  not truth. Refunds are bounded in-transaction
  (refund ≤ captured − already refunded); partial refunds are
  first-class.
- Hourly reconciliation per shop (PayPal vs ledger): safe diffs
  auto-heal, the rest queue in `needs_attention` with evidence.
  Reconciliation cleanliness is a health signal with an SLO, and the
  manual procedure until then is `docs/runbooks/incident-money.md`.

## Interim (today)

- Capture/refund verification by re-fetch (status, amount, currency,
  merchant), unique PayPal ids, `needs_attention` parking instead of
  false states (ADR 0002), guarded stock decrement after a CAS claim.
  The missing transaction surface on `Sql` is noted where it bites.

## Consequences

- Until this lands, duplicate-charge and stuck-capture response is
  manual (runbook), reconciliation is a human comparing PayPal and
  the orders table, and "the ledger never lies" means only that
  Awning does not claim captures it did not verify.
- Schema work must not paint this into a corner: keep `mode`
  immutable, keep PayPal ids unique, keep order lines frozen, and do
  not add status values outside the CHECK enum without updating the
  state-machine design.
- Acceptance when built: kill worker mid-capture → completes exactly
  once; duplicate webhook ×5 → one ledger posting; concurrent
  capture ×10 → one PayPal capture; three injected sandbox
  discrepancies detected, safe one auto-healed, rest queued.
