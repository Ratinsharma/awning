# Runbook — deploy

## Configurations (pick one, consciously)

| Config           | Env                                                                                  | Use                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Zero-config demo | `AWNING_DEMO_MODE=1`, `VITE_AUTH_ENABLED=false`, no `DATABASE_URL`, no owner token   | Local judge tour only. Owner actions open to anyone who can reach it; data resets on restart.                            |
| Gated demo       | `AWNING_DEMO_MODE=1` + `AWNING_OWNER_TOKEN` (≥16 chars)                              | Shareable demo: restore/attack exist but require the token. Still sample data only.                                      |
| Real deployment  | No demo mode, `AWNING_OWNER_TOKEN` set, `DATABASE_URL` set, `AWNING_SIGNING_KEY` set | Anything holding real data/credentials. Production with neither token nor demo mode fails closed (owner actions denied). |

Full variable list with required/optional and warnings:
[`.env.example`](../../.env.example). Rules that bite: `VITE_`-prefixed
variables are baked into the public browser bundle (never secrets);
`AWNING_DEMO_MODE` must be exactly `1`; a too-short owner token locks
owner functions rather than weakening them; there are no `PAYPAL_*`
variables (sandbox keys are pasted in the UI, kept in session storage

- process memory — single-instance, shared by that process's visitors,
  so demo deployments stay throwaway).

## Pre-deploy checks (same as CI)

```bash
npm ci
npm run typecheck
npm run lint
npm test
node --experimental-strip-types --test src/lib/evals.test.ts  # not in npm test yet
npm run build   # ends with db:migrate; skips without DATABASE_URL
```

## Deploy steps

1. Back up first if `DATABASE_URL` points at real data
   (`docs/runbooks/backup-restore.md`), especially before migrations.
2. Set env in the host's secret store, never in the repo. Generate
   secrets with `openssl rand -hex 32` (owner token, signing key).
3. Build and release. Migrations run as a release step
   (`node scripts/migrate.mjs` via `npm run build`), not at boot in
   production. Forward-only: a bad migration is fixed by a new
   migration, not by editing an applied one.
4. Serve over HTTPS anywhere the owner token travels.

## Post-deploy smoke (5 minutes, every deploy)

1. App loads; sample/real board renders with correct prices/allergens.
2. Anonymous view is redacted: no orders, gaps, agent stats, or
   PayPal ids visible without the owner token.
3. Owner action without token → denied; with token → allowed
   (gated/real configs). Demo-only restore absent when demo mode off.
4. MCP `browse_menu` and `ask` respond; `place_order` retry with the
   same idempotency key returns `duplicate: true` and one order.
5. Judge tour end-to-end in demo config; in real config, one sandbox
   order → capture → refund with ids verified in the PayPal
   dashboard before calling the deploy good.
6. Logs show no signing-key fallback warning, no demo-mode warning on
   a real deployment, and no secrets.

## Rollback

- App rollback: redeploy the previous commit. Schema rollback: there
  is none (forward-only); if a migration is the problem, ship a
  corrective migration or restore from backup with the stale-money
  warning in the backup runbook.
- Secret compromise: rotate owner token (change value + restart; old
  value dies immediately), rotate signing key (existing cart/intent
  signatures stop verifying), disconnect PayPal keys, then follow
  SECURITY.md.
- Bad money state after deploy: `docs/runbooks/incident-money.md`.
  Do not roll back the database to make money agree.
