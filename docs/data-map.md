# Data map — what Awning holds, why, and for how long

Status: Phase 0, one sample shop, PayPal sandbox only. Retention
periods below are **proposed policy from the plan**, not implemented
deletion jobs — today nothing is automatically deleted, and this map
says so where it matters. This is an engineering record, not legal
advice; lawful basis, DPA, and sub-processor terms need owner/legal
confirmation before real shops or live money.

## Data inventory

| Data                                                                                                                                                                                                   | Where                                                         | Purpose                                            | Proposed retention                                                 | Today                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Shop + board (name, items, prices, allergens, rules, live flag)                                                                                                                                        | `shops`, `products`                                           | Catalogue truth                                    | Life of shop + 90 days after closure                               | Sample data only; no deletion path                                                                |
| Orders (lines with frozen prices, totals, status, mode, blocked rule, agent name, buyer notes, intent JSON, pickup, PayPal order/capture/refund ids, idempotency key/hash, attention reason, tracking) | `orders`                                                      | Fulfilment, payment verification, dispute evidence | 7 years (tax/accounting), then delete/anonymise                    | Kept indefinitely; no erasure tooling                                                             |
| Demand gaps (normalised query text, ask count, status)                                                                                                                                                 | `demand_gaps`                                                 | Demand signal for owner decisions                  | 12 months, then aggregate-only                                     | Kept indefinitely; query text may contain personal data a buyer typed                             |
| Agent events (agent name, kind, detail incl. wrapped query/reason)                                                                                                                                     | `agent_events`                                                | Abuse detection, owner visibility                  | 12 months                                                          | Kept indefinitely                                                                                 |
| Board photos                                                                                                                                                                                           | Sent to vision provider on owner action; not stored by Awning | Catalogue extraction                               | 90 days if ever stored                                             | Not stored; provider handling per its terms (pin consent/no-training/residency before real use)   |
| Owner token, signing key, DB URL, vision API key                                                                                                                                                       | Server environment / host secret store                        | Auth, signatures, infrastructure                   | Rotate on suspicion; signing-key rotation needs dual-verify window | Env only, never DB/repo                                                                           |
| PayPal sandbox Client ID/Secret                                                                                                                                                                        | Browser session storage + server process memory               | Sandbox checkout                                   | Session/process lifetime                                           | Never DB/repo/env; shared per process (demo-grade)                                                |
| Card data                                                                                                                                                                                              | PayPal hosted pages only                                      | Payment                                            | n/a                                                                | Never touches Awning (SAQ-A posture; direct-card feature = stop and re-scope)                     |
| Auth scaffold accounts/sessions (if enabled)                                                                                                                                                           | Auth tables / provider                                        | Sign-in                                            | Account lifetime                                                   | Disabled in demo (`VITE_AUTH_ENABLED=false`); RBAC deferred (ADR 0006)                            |
| Logs                                                                                                                                                                                                   | Host platform                                                 | Debugging, abuse detection                         | 30–90 days                                                         | Must stay PII-redacted; wrapped untrusted text may appear in events — treat logs as personal data |

Buyer PII is minimised by design today: no buyer accounts, no email/
phone collection, pickup identity is whatever the buyer/agent puts in
notes. That changes the day gap notifications ("tell me when you add
it") ship: contact details then need explicit consent, double opt-in,
one-tap opt-out, and a 90-day consent expiry, recorded per buyer.

## Roles and processors (to confirm before real data)

- Controller: the shop (for its customers' order data) and/or Awning
  as platform — merchant-of-record decision determines this; not yet
  decided, recorded here so it is decided explicitly.
- Processors/sub-processors: PayPal (payments), vision model provider
  (board photos), Postgres/host provider, email/WhatsApp provider
  (future notifications). Each needs a DPA, EU residency check, and
  no-training terms for model providers before real shop data flows.

## DSAR (access) procedure — manual today

1. Verify the requester (owner token holder for shop data; for buyer
   data, the order id + details only the buyer would know — there are
   no buyer accounts to authenticate against, which limits what can
   be disclosed safely).
2. Export, scoped to the shop: orders (including notes/intent),
   demand gaps, agent events. SQL shape:
   ```sql
   select * from orders where shop_id = $1 order by created_at;
   select * from demand_gaps where shop_id = $1;
   select * from agent_events where shop_id = $1 order by created_at;
   ```
3. Redact third-party data (other buyers' notes, PayPal ids beyond
   the requester's own orders) and secrets (never export tokens/keys;
   they are not in the DB).
4. Deliver in a machine-readable format (JSON/CSV) within the
   applicable statutory window; log the request, scope, and delivery.

## Erasure procedure — manual today, ledger-aware later

1. Buyer/order erasure: tombstone PII (notes, agent name, intent
   text) while keeping the financial skeleton (amounts, PayPal ids,
   timestamps) required for tax/dispute retention. When the ledger
   lands (ADR 0007), tombstoning must leave debits = credits.
2. Gap/event erasure: delete rows or strip query/detail text; keep
   aggregate counts only.
3. Shop closure: export shop data to the owner, then delete shop,
   products, gaps, events; orders retained per tax period under
   restricted access, then deleted.
4. Backups: erasure propagates on backup rotation; restored backups
   must re-apply erasures before use (backup runbook). Record each
   erasure so a restore can replay it.
5. Nothing financial is soft-deleted silently: every erasure is
   logged with requester, scope, approver, and date.

## Gaps before real personal data

Automated retention/deletion jobs, DSAR/erasure tooling, consent
records for notifications, DPA/sub-processor list with residency,
PII-redacted structured logging enforcement, and per-shop data
isolation (ADR 0006). Until then: sample data and sandbox only.
