# Runbook — backup and restore

## What exists today (honest state)

- **PGlite (no `DATABASE_URL`)**: in-memory, resets on restart. There
  is nothing to back up and nothing to restore. Demo data is
  re-seeded (sample board) on boot. Never run anything real on it.
- **Postgres (`DATABASE_URL` set)**: durability is whatever the
  Postgres provider gives you. Awning ships no backup job, no PITR
  configuration, and no restore automation today. Targets from the
  plan (RPO 5m / RTO 1h, quarterly timed restore drill) are
  **proposed, not proven**.
- Secrets are not in the database: owner token and signing key live in
  the server environment; PayPal sandbox keys live in browser session
  storage + process memory. A database restore does not restore them,
  and they must be re-provisioned from the secret store (deploy
  runbook). Card data never touches Awning (hosted PayPal approval).

## Backup (Postgres)

1. Prefer provider PITR/snapshots (e.g. Neon) with retention ≥ 7 days
   for a pilot, ≥ 30 days before live money. Verify the setting in
   the provider console; do not assume defaults.
2. Additionally, before any migration or risky deploy, take a logical
   dump:
   ```bash
   pg_dump "$DATABASE_URL" --format=custom --file "awning-$(date -u +%Y%m%dT%H%M%SZ).dump"
   ```
   Store it encrypted, access-logged, outside the repo. A dump
   contains buyer notes and agent names — treat as personal data
   (`docs/data-map.md`).
3. Record: timestamp (UTC), schema/migration level
   (`select * from _migrations;` if present, else list
   `migrations/*.sql` at the deployed commit), app commit, and who
   took it.

## Restore

1. Restore into a **new** database first, never over the live one:
   ```bash
   createdb awning_restore_check
   pg_restore --dbname "postgres://…/awning_restore_check" --no-owner awning-<ts>.dump
   ```
2. Run migrations against the restored copy
   (`DATABASE_URL=… node scripts/migrate.mjs`) and confirm they apply
   cleanly; a restore that cannot migrate is not a restore.
3. Smoke-check the restored data (read-only):
   ```sql
   select mode, status, count(*) from orders group by 1, 2 order by 1, 2;
   select count(*) from orders where mode = 'live' and paypal_capture_id is null
     and status = 'captured';  -- must be 0
   ```
4. Point a staging instance at the restored DB with demo mode **off**
   and a fresh owner token; run the judge tour read paths and
   `order_status` on a known order. Do not connect PayPal keys to a
   restored copy until money state is reconciled
   (`docs/runbooks/incident-money.md`): restored orders may be behind
   PayPal, and capturing from stale state is how duplicates happen.
5. Cut over only with a recorded decision: old DB retained read-only,
   `DATABASE_URL` swapped, migrations run as a release step, smoke
   checks repeated, rollback = swap back (with the same stale-state
   warning in reverse).

## Restore drill (quarterly, timed)

- Restore the latest backup to a scratch database, migrate, smoke,
  and time it. Record duration, data age (RPO achieved), and gaps.
- A drill that has never run is a hypothesis. Log results in the
  changelog/ops notes; two consecutive failed drills block live-money
  work until fixed.
- Also drill the non-database losses: owner token rotation, signing
  key rotation (old cart/intent signatures stop verifying — plan the
  dual-verify window before rotating in anger), and PayPal key
  reconnection.
