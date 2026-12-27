-- Phase 0 money core: client idempotency, PayPal id uniqueness, money CHECKs.
--
-- Applied by both migration paths with no code change needed elsewhere:
-- PGlite auto-applies migrations/*.sql at startup (src/lib/db.ts) and the
-- deploy migrator applies the same files to DATABASE_URL (scripts/migrate.mjs).
-- There is no in-code DDL creating these tables; 0002_awning.sql is the base.
--
-- Unique indexes are plain (fail loud): if a legacy database already holds
-- duplicate PayPal ids, that is exactly the double-charge evidence a human
-- must resolve before the invariant can be enforced. CHECKs are added
-- NOT VALID then validated when possible, so pre-existing bad rows cannot
-- brick a deploy while every new/updated row is still checked.

-- Client-supplied idempotency key for place_order (see src/lib/money-core.ts).
-- NULL on rows created before this migration; the partial unique index below
-- still allows any number of those while enforcing one order per
-- (shop_id, idempotency_key) for every keyed order.
alter table orders add column if not exists idempotency_key text;
alter table orders add column if not exists idempotency_request_hash text;

-- Refund evidence + why an order parked in needs_attention. Mode is never
-- rewritten to explain a failure; attention_reason carries the reason.
alter table orders add column if not exists paypal_refund_id text;
alter table orders add column if not exists attention_reason text;

create unique index if not exists orders_shop_idempotency_key_uidx
  on orders (shop_id, idempotency_key)
  where idempotency_key is not null;

-- One Awning order per PayPal order / capture / refund, ever. Partial so
-- blocked/owner-review rows with no PayPal ids yet do not collide on NULL.
create unique index if not exists orders_paypal_order_id_uidx
  on orders (paypal_order_id)
  where paypal_order_id is not null;

create unique index if not exists orders_paypal_capture_id_uidx
  on orders (paypal_capture_id)
  where paypal_capture_id is not null;

create unique index if not exists orders_paypal_refund_id_uidx
  on orders (paypal_refund_id)
  where paypal_refund_id is not null;

-- Money and state invariants. NOT VALID + best-effort VALIDATE (see header).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'products_price_cents_nonnegative') then
    alter table products add constraint products_price_cents_nonnegative
      check (price_cents >= 0) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_stock_nonnegative') then
    alter table products add constraint products_stock_nonnegative
      check (stock >= 0) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_total_cents_positive') then
    alter table orders add constraint orders_total_cents_positive
      check (total_cents > 0) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_mode_known') then
    alter table orders add constraint orders_mode_known
      check (mode in ('live', 'replay')) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_status_known') then
    alter table orders add constraint orders_status_known
      check (status in (
        'blocked', 'owner_review', 'awaiting_approval', 'capture_pending',
        'captured', 'tracked', 'refund_proposed', 'refund_pending',
        'refunded', 'needs_attention'
      )) not valid;
  end if;
end
$$;

do $$
declare
  constraint_name text;
begin
  foreach constraint_name in array array[
    'products_price_cents_nonnegative',
    'products_stock_nonnegative',
    'orders_total_cents_positive',
    'orders_mode_known',
    'orders_status_known'
  ]
  loop
    begin
      execute format('alter table %I validate constraint %I',
        case when constraint_name like 'products_%' then 'products' else 'orders' end,
        constraint_name);
    exception when others then
      raise notice 'awning 0003: % left NOT VALID (legacy rows violate it); new rows are still checked',
        constraint_name;
    end;
  end loop;
end
$$;
