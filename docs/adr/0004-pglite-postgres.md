# ADR 0004 — PGlite for zero-config, Postgres when configured

- Status: Accepted (implemented)
- Date: 2026-12-27

## Context

Clone-to-demo must take minutes with zero keys (judges, contributors,
a café owner evaluating), but orders that vanish on restart are not a
product. Running two data layers (SQLite for demo, Postgres for prod)
invites dialect drift exactly where money invariants live. Awning
needs real Postgres semantics — unique indexes, CHECK constraints,
JSONB, `interval` arithmetic — in both modes.

## Decision

- One SQL surface (`Sql` in `src/lib/db.ts`): tagged-template and
  `.query()` forms, parameterised, with result-type normalisation so
  drivers agree (int8 → number, date → `YYYY-MM-DD`, interval → text).
- `DATABASE_URL` set → real Postgres via `pg` (Neon or any Postgres).
  Unset/blank → embedded PGlite (Postgres compiled to WASM), in-memory,
  one instance per process, migrating itself from `migrations/*.sql`
  at startup. Blank is treated as unset so a deploy-UI typo cannot
  silently select the ephemeral database in production… it can still
  select it by omission, which is why deploy docs treat
  `DATABASE_URL` as required for anything real
  (`docs/runbooks/deploy.md`).
- Schema lives only in numbered `migrations/*.sql`, applied by both
  paths: PGlite at startup, `scripts/migrate.mjs` as a release step
  for `DATABASE_URL` (build runs it; it skips without a URL). No
  in-code DDL. Migrations are forward-only; constraint additions use
  `NOT VALID` + best-effort `VALIDATE` so legacy bad rows cannot brick
  a deploy while new rows are still checked.
- Money invariants are enforced in the database as the third wall
  (types, domain logic, DB): unique PayPal ids, unique
  `(shop_id, idempotency_key)`, CHECKs on totals/prices/stock/mode/
  status.

## Consequences

- Zero-config demo and CI run the same schema and constraints as
  production; constraint violations found in demo are real bugs, not
  dialect artefacts.
- PGlite data resets on restart. That is a feature for the judge tour
  and a data-loss trap if mistaken for persistence; README, SECURITY,
  and the deploy runbook say so, and backup/restore
  (`docs/runbooks/backup-restore.md`) only applies to real Postgres.
- In-memory single-instance state elsewhere (rate-limit buckets,
  pasted PayPal sandbox keys in process memory) has the same
  demo-grade caveat and is labelled as such.
- Deferred: expand → migrate → contract discipline with checksums and
  advisory locks, PITR backups with a timed restore drill, RLS
  (ADR 0006), and a transaction surface on `Sql` for multi-statement
  money transitions (ADR 0007). Migration files must stay
  PGlite-compatible until demo mode stops mattering.
