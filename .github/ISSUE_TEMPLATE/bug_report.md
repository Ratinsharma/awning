---
name: Bug report
about: Something behaves incorrectly (not a security vulnerability)
title: ""
labels: bug
assignees: ""
---

**Security issue?** Do not file it here. Use GitHub private
vulnerability reporting — see SECURITY.md.

## What happened

<!-- Expected vs actual. Quote exact labels: Replay vs sandbox,
     demo mode on/off, sample shop vs your deployment. -->

## Reproduction

<!-- Smallest steps or curl transcript against a local demo-mode
     instance. Include the exact buyer query / owner sentence /
     board text where relevant. -->

```bash
AWNING_DEMO_MODE=1 VITE_AUTH_ENABLED=false npm run dev
```

## Environment

- Commit:
- Node version (`.nvmrc` says 24):
- Database: PGlite (no `DATABASE_URL`) or Postgres
- PayPal: Replay (no keys) or sandbox keys connected
- Owner gate: demo mode / owner token / locked

## Impact

<!-- Money, allergen, auth, data loss, or cosmetic? Duplicate order,
     wrong item sold, or wrong label are severity-1 here — say so. -->

## Evidence

<!-- Logs (redact tokens/keys), order ids, screenshots. Never paste
     AWNING_OWNER_TOKEN, signing keys, or PayPal secrets. -->
