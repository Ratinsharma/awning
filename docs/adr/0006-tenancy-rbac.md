# ADR 0006 — Tenancy and RBAC: shop_id everywhere, roles, RLS as second wall

- Status: Accepted (core implemented; RLS/KMS/real-provider wiring deferred) — not implemented. Today: one hardcoded sample shop
  (`linden`) and a Phase 0 owner-token gate.
- Date: 2026-12-27

## Context

Awning is a demo of one sample café. A product is many shops whose
data, money, and credentials must never cross. The current shape —
`const SHOP = "linden"`, one shared owner token, pasted PayPal sandbox
keys in process memory shared by every visitor of that process — is
safe only because the tenant is fictional. Retrofitting tenancy after
real shops exist is how cross-tenant leaks happen; the decision is
recorded now so new code stops deepening the single-shop assumption.

## Decision (target)

- Every row carries `shop_id`; every query is tenant-scoped by an
  explicit tenant context, and the query layer rejects unscoped
  queries. Postgres row-level security is the second wall, not the
  only one. Cross-tenant read is a severity-1 bug, fuzz-tested on
  every endpoint.
- Actors: owner, staff, buyer-agent, platform-admin, anonymous
  (browse only). Membership is `shop_members(shop_id, user_id, role)`;
  authorisation lives in one policy module, deny-by-default, with an
  actor × function matrix generated in CI (a new function without a
  matrix row fails the suite). Staff: view/mark pickup. Owner-only:
  prices, rules, refunds, approvals, credentials. MFA required before
  connecting payments or approving refunds over threshold.
- Sessions: httpOnly/Secure/SameSite cookies, CSRF origin checks
  actually called, magic-link/phone-OTP sign-in. The bundled auth
  scaffold is either wired for real or deleted — no third option.
- Per-shop credentials (PayPal merchant, signing keys) are envelope
  encrypted (AES-256-GCM, per-tenant DEK, KMS-wrapped), never in
  browser session storage or process-global memory.
- `getShop` splits into `publicMenu` vs `ownerSnapshot`;
  `order_status` requires a 128-bit access token, hashed at rest.
  Demo restore exists only on the fenced demo tenant.

## Interim (today)

- Owner token gate (`src/lib/owner-gate.ts`): token mode, explicit
  demo mode, implicit local demo, or locked (fail closed). Anonymous
  callers get a redacted snapshot (no orders, gaps, agents, blocked
  notes, or PayPal product ids). See SECURITY.md for token guidance
  and demo-mode warnings.

## Consequences

- Until this lands, Awning must not hold a second real shop, real
  customer data, or live credentials; README and SECURITY say so.
- New tables/queries added before tenancy must still carry and filter
  `shop_id` (existing tables already do) so the migration is a policy
  change, not a schema rescue.
- The owner token is a single all-powerful secret with no per-user
  audit trail. Rotation is restart-based; compromise response is in
  SECURITY.md. This is accepted Phase 0 risk for a sample shop only.
