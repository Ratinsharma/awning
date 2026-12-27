-- Phase 1-4 money core: ledger, audit events, outbox, webhook dedupe.
create table if not exists ledger_entries (
  id text primary key, shop_id text not null, order_id text not null,
  account text not null check (account in ('buyer_clearing','shop_payable','platform_fee','paypal_fees','refunds','chargebacks')),
  debit_cents bigint not null default 0 check (debit_cents >= 0),
  credit_cents bigint not null default 0 check (credit_cents >= 0),
  currency text not null, kind text not null, created_at timestamptz not null default now(),
  check (debit_cents = 0 or credit_cents = 0)
);
create index if not exists ledger_order_idx on ledger_entries (order_id, currency);
create index if not exists ledger_shop_idx on ledger_entries (shop_id, created_at);
-- Append-only is enforced by app discipline + grants in prod (revoke update/delete from app role).
create table if not exists order_events (
  id text primary key, shop_id text not null, order_id text not null,
  actor text not null, kind text not null, from_state text, to_state text,
  reason text, idempotency_key text, created_at timestamptz not null default now()
);
create index if not exists order_events_order_idx on order_events (order_id, created_at);
create table if not exists outbox (
  id text primary key, shop_id text not null, kind text not null, payload jsonb not null,
  status text not null default 'pending' check (status in ('pending','delivered','dead')),
  attempts int not null default 0, next_at timestamptz not null default now(),
  last_error text, created_at timestamptz not null default now()
);
create index if not exists outbox_pending_idx on outbox (status, next_at);
create table if not exists webhook_events (
  event_id text primary key, event_type text not null, raw_body text not null,
  outcome text not null, received_at timestamptz not null default now()
);
alter table orders add column if not exists refunded_cents bigint not null default 0;
alter table orders add column if not exists quote_id text;
alter table orders add column if not exists access_token_hash text;
