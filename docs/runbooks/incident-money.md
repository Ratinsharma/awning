# Runbook — money incidents: duplicate charge, stuck capture, reconciliation diff

Applies to PayPal **sandbox** today (no live money has ever moved) and
is written to survive the move to live. Until ADR 0007 (ledger /
outbox / webhooks) lands, reconciliation is manual and this runbook is
the procedure, not a description of automation.

## First five minutes (every money incident)

1. **Stop the bleeding, not the evidence.** If duplicates are still
   being created, pause ordering for the shop (demo: unset demo mode /
   rotate the owner token and restart; there is no per-shop kill
   switch yet). Never pause refunds.
2. **Do not** re-capture, re-refund, edit `orders.mode`, delete rows,
   or "fix" a status by hand to make a dashboard agree. Mode is
   immutable (ADR 0002); a hand-edited status destroys the evidence
   needed to prove what happened.
3. Capture evidence before touching anything: order id, idempotency
   key, PayPal order/capture/refund ids, amounts, timestamps, the
   agent/buyer report, and screenshots/exports from the PayPal
   dashboard. PayPal's record is the external truth until webhooks
   exist.
4. Classify: duplicate charge, stuck capture, or reconciliation diff
   (below). One incident, one owner, one timeline log.

## Duplicate charge (buyer charged twice, or two captures for one order)

1. Confirm in PayPal first: two distinct capture ids? Same capture id
   seen twice (a display/dedupe bug, not a charge)? Sandbox vs live
   account confusion? Replay id mistaken for a payment (check
   `orders.mode`)?
2. Query Awning (read-only):
   ```sql
   select id, status, mode, total_cents, currency, paypal_order_id,
          paypal_capture_id, paypal_refund_id, idempotency_key,
          attention_reason, created_at
   from orders
   where shop_id = 'linden'  -- single sample shop today; scope per shop under ADR 0006
     and (id = $1 or paypal_capture_id = $2 or idempotency_key = $3);
   ```
   Two rows with different idempotency keys = client minted fresh keys
   per retry (contract issue, ADR 0003) or two genuine orders. One row
   with two PayPal captures = capture path bug; check whether
   `PayPal-Request-Id` derivation changed between attempts.
3. Refund the duplicate capture in full via the owner approval path
   (never by editing state). Verify the refund by re-fetch; record
   the refund id on the order through the normal refund flow.
4. Tell the buyer/owner what happened, what was refunded, and the
   PayPal refund id. Sandbox: say sandbox plainly.
5. Post-incident: add a regression test/fixture that reproduces the
   retry pattern before closing. Duplicate charges are a guardrail
   metric with a zero budget; feature work stops until understood.

## Stuck capture (order in `capture_pending` / `needs_attention`, goods not released)

1. Read `attention_reason` first — it states why the order parked
   (missing credentials, unverified amount/currency/merchant, PayPal
   status not approved, no capture id, stock shortfall).
2. Check PayPal for the order/capture state. Timeout ≠ failure:
   query before retrying, and retry with the **same** idempotency key
   / request id so PayPal dedupes (ADR 0003).
3. Common causes:
   - Sandbox keys disconnected mid-flight → reconnect the same
     merchant's keys, then use the deliberate retry exit from
     `needs_attention`. The order must not be converted to replay.
   - Amount/currency/merchant mismatch → do not force it. This is
     either tampering or a pricing bug; keep parked, preserve
     evidence, treat as a security incident (SECURITY.md).
   - Buyer never approved → order expires; void/release stock per
     the approval TTL rather than capturing late.
   - Stock shortfall after verified capture → owner decision:
     fulfil partially with buyer consent or refund. Never silently
     oversell.
4. Exit only through the deliberate retry/approval paths, which
   re-verify against PayPal. If verification still fails, it stays
   parked and escalates to a human with the evidence bundle.

## Reconciliation diff (PayPal and Awning disagree)

Today there is no ledger or reconciliation job (ADR 0007 proposed);
this is a manual comparison, weekly at minimum once sandbox volume is
real, and after every incident above.

1. Export PayPal transactions for the period (captures, refunds,
   fees) and Awning orders:
   ```sql
   select id, status, mode, total_cents, paypal_order_id,
          paypal_capture_id, paypal_refund_id, created_at
   from orders
   where shop_id = 'linden' and mode = 'live'
     and created_at >= $1 and created_at < $2
   order by created_at;
   ```
   Exclude `mode = 'replay'` — Replay ids are not PayPal payments and
   including them manufactures diffs.
2. Match on PayPal capture/refund id. Classify each diff:
   - In PayPal, not in Awning → possible duplicate/orphan capture:
     refund if no matching order, investigate how it was created.
   - In Awning as captured, not in PayPal → false capture claim:
     severity-1; park affected orders, find the code path.
   - Amount/currency mismatch → treat as stuck-capture mismatch
     above; never adjust Awning to match without understanding why.
   - Refund in one system only → complete or reverse through the
     owner refund path with verification.
3. Record the diff list, resolution per row, and who approved each
   money movement. "Clean" means zero unexplained rows, not zero rows.

## Escalation and comms

- Owner token possibly leaked, tampering suspected, or cross-shop
  data seen: follow SECURITY.md (rotate token, private reporting),
  preserve logs, and do not announce details publicly before fixing.
- Buyer-facing message template: what happened, amount, what we did,
  PayPal id, when funds return (PayPal timelines, not ours), and a
  contact. No internal vocabulary (replay, mandate, capture_pending)
  in buyer/owner messages.
