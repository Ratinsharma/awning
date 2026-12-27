-- Tenancy / auth / channels / discovery (PLAN-10-10 §1 law 1, §3, §4).
--
-- Additive and idempotent-ish: shops + demand_gaps already exist (0002),
-- so this extends them and adds shop_members, api_keys, waitlist_entries,
-- gap_asks, policy_versions. Safe to re-run by hand; the migration runner
-- records applied files by name and never re-runs them anyway.
-- Postgres + PGlite compatible (no extensions required).
--
-- Deferred, deliberately NOT here: Postgres RLS. Enabling RLS without an
-- app role + per-request `set local app.shop_id` + policies on every
-- table would either break the PGlite demo or create decorative security.
-- Application-layer RBAC/IDOR guards live in src/infra/tenancy/tenancy.ts;
-- RLS lands as the second wall once the DB layer threads tenant context.
-- Also deferred: envelope encryption of waitlist contact details
-- (contact_encrypted is reserved; contact_hash is the only populated
-- contact column until KMS/DEK wiring exists — never store plaintext).

-- ---------------------------------------------------------------- shops
-- Create-if-missing covers a fresh DB where 0005 runs standalone in tests;
-- on the real path 0002 already created it and the ALTERs below extend it.
create table if not exists shops (
  id text primary key,
  slug text not null unique,
  name text not null,
  rules_json jsonb not null default '[]'::jsonb,
  live boolean not null default false,
  created_at timestamptz not null default now()
);

alter table shops add column if not exists timezone text not null default 'Europe/Dublin';
alter table shops add column if not exists currency text not null default 'EUR';
alter table shops add column if not exists demo boolean not null default false;
alter table shops add column if not exists description text;
alter table shops add column if not exists updated_at timestamptz not null default now();

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'shops_currency_iso4217') then
    alter table shops add constraint shops_currency_iso4217
      check (currency ~ '^[A-Z]{3}$') not valid;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'shops_slug_shape') then
    alter table shops add constraint shops_slug_shape
      check (slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$') not valid;
  end if;
end
$$;

-- ---------------------------------------------------------- shop_members
-- RBAC source of truth: who may act on which shop, in which role.
-- user_id is text (Better Auth ids / preview 'dev-user'), not uuid.
create table if not exists shop_members (
  shop_id text not null references shops (id) on delete cascade,
  user_id text not null,
  role text not null check (role in ('owner', 'staff')),
  invited_by text,
  created_at timestamptz not null default now(),
  primary key (shop_id, user_id)
);

create index if not exists shop_members_user_idx on shop_members (user_id);

-- -------------------------------------------------------------- api_keys
-- Per-shop buyer-agent keys. Only sha256(plaintext) is stored; prefix is
-- the public lookup id. Scopes: browse / quote / order.
create table if not exists api_keys (
  id text primary key,
  shop_id text not null references shops (id) on delete cascade,
  name text not null default '',
  prefix text not null unique,
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] not null default '{}'
    check (scopes <@ array['browse', 'quote', 'order']::text[] and cardinality(scopes) > 0),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);

create index if not exists api_keys_shop_idx on api_keys (shop_id);

-- ------------------------------------------------------ demand gap truth
-- Normalised clustering key ("GF brownie" = "gluten free brownie") and a
-- unique-buyer counter maintained from gap_asks, so one spamming agent
-- cannot fake demand: owner sees "7 different people", not "43 asks".
create table if not exists demand_gaps (
  id text primary key,
  shop_id text not null references shops (id),
  query text not null,
  asks integer not null default 1,
  status text not null default 'open',
  updated_at timestamptz not null default now(),
  unique (shop_id, query)
);

alter table demand_gaps add column if not exists normalised_key text;
alter table demand_gaps add column if not exists unique_buyer_count integer not null default 0;
alter table demand_gaps add column if not exists created_at timestamptz not null default now();

create index if not exists demand_gaps_shop_normalised_idx
  on demand_gaps (shop_id, normalised_key);

create unique index if not exists demand_gaps_shop_normalised_uidx
  on demand_gaps (shop_id, normalised_key)
  where normalised_key is not null;

-- One row per (gap, buyer): buyer_hash = sha256 of normalised contact /
-- agent identity, never plaintext. Unique constraint is the dedupe.
create table if not exists gap_asks (
  id text primary key,
  shop_id text not null references shops (id) on delete cascade,
  gap_id text not null references demand_gaps (id) on delete cascade,
  buyer_hash text not null check (buyer_hash ~ '^[0-9a-f]{64}$'),
  channel text not null default 'mcp'
    check (channel in ('mcp', 'whatsapp', 'qr-pwa', 'instagram', 'web')),
  created_at timestamptz not null default now(),
  unique (gap_id, buyer_hash)
);

create index if not exists gap_asks_shop_idx on gap_asks (shop_id, created_at desc);

-- ------------------------------------------------------- waitlist_entries
-- "Notify me" consent records (PLAN §4): double opt-in, one-tap opt-out,
-- 90-day expiry, exactly one notification (notified_at). Contact is a
-- hash for dedupe; the reachable address belongs in contact_encrypted
-- once envelope encryption exists — do not put plaintext in either.
create table if not exists waitlist_entries (
  id text primary key,
  shop_id text not null references shops (id) on delete cascade,
  gap_key text not null,
  contact_channel text not null check (contact_channel in ('whatsapp', 'email')),
  contact_hash text not null check (contact_hash ~ '^[0-9a-f]{64}$'),
  contact_encrypted text,
  consent_status text not null default 'unknown'
    check (consent_status in ('granted', 'denied', 'unknown')),
  consent_at timestamptz,
  consent_source text,
  opt_out_at timestamptz,
  expires_at timestamptz,
  notified_at timestamptz,
  created_at timestamptz not null default now(),
  unique (shop_id, gap_key, contact_hash),
  check (consent_status <> 'granted' or consent_at is not null)
);

create index if not exists waitlist_shop_gap_idx
  on waitlist_entries (shop_id, gap_key)
  where notified_at is null and opt_out_at is null;

-- -------------------------------------------------------- policy_versions
-- Versioned compiled rules: every order decision cites the version that
-- made it (PLAN §4). Append-only by convention; no update path in app.
create table if not exists policy_versions (
  id text primary key,
  shop_id text not null references shops (id) on delete cascade,
  version integer not null check (version > 0),
  rules_json jsonb not null default '[]'::jsonb,
  source_text text,
  created_by text,
  created_at timestamptz not null default now(),
  unique (shop_id, version)
);

-- ------------------------------------------------------------------ seed
-- Demo tenant. Explicitly demo=true, live=false: fenced judge sandbox,
-- never a fallback for unknown slugs (resolveShopBySlug returns null).
insert into shops (id, slug, name, timezone, currency, demo, live)
values ('linden', 'linden', 'Linden', 'Europe/Dublin', 'EUR', true, false)
on conflict do nothing;
