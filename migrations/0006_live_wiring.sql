-- Phase 5 Team A live-path wiring: policy decision record on orders,
-- session revocation, gap conversion attribution.
--
-- Blockers deliberately NOT papered over here:
-- - RLS: still deferred (see 0005 header). Needs an app DB role +
--   per-request tenant context in src/lib/db.ts (other team) before
--   policies can be enabled without breaking the PGLite demo.
-- - Waitlist contact encryption: contact_encrypted (0005) stays null
--   until a KMS/envelope key exists; only contact_hash is stored, so
--   waitlist notifications cannot be addressed yet (outbox rows park as
--   blocked, see src/infra/money/outbox.ts BlockedDelivery).
-- - MFA: no MFA provider credentials; session issue is gated by the
--   owner token until Better Auth/MFA wiring lands (src/lib/auth).

-- Policy v2 decision that authorized/blocked this order: version +
-- [{code, human, ruleVersion}] (src/infra/money/policy-live.ts).
alter table orders add column if not exists policy_version integer;
alter table orders add column if not exists policy_reasons_json jsonb;

-- Server-side session revocation (src/infra/tenancy/session.ts).
-- A revoked jti is rejected even before exp; rows can be pruned after
-- expires_at. Membership re-check uses shop_members (0005).
create table if not exists session_revocations (
  jti text primary key,
  shop_id text not null,
  user_id text not null,
  reason text,
  revoked_at timestamptz not null default now(),
  expires_at timestamptz
);
create index if not exists session_revocations_shop_idx
  on session_revocations (shop_id, revoked_at desc);

-- Gap conversion attribution: which product filled the gap, when.
alter table demand_gaps add column if not exists converted_product_id text;
alter table demand_gaps add column if not exists converted_at timestamptz;

-- Waitlist conversion attribution (order placed after notification).
alter table waitlist_entries add column if not exists converted_order_id text;
alter table waitlist_entries add column if not exists converted_at timestamptz;

-- Ledger reporting by kind (live capture/refund vs *_replay quarantine).
create index if not exists ledger_kind_idx on ledger_entries (shop_id, kind, created_at);
