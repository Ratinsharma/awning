# Phase 5 hardening (Team E) — assessment, scripts, wiring notes

Date: 2026-12-27. Branch `wt5-e`. Ownership honoured: README, `docs/*`,
`scripts/*`, one new module (`src/lib/security-headers.ts`), one new
test file (`src/lib/hardening-phase5.test.ts`), `package.json` scripts
only. No routes/components/app/domain/rules/evals were edited — where
integration points live there, the exact snippet is below for the
integrator.

## Honest status

Engineering Phases 0–4 are done as **cores + tests + migrations**:
Phase 0 truth/safety (owner gate, idempotency, replay quarantine),
domain/money-infra/tenancy/channels cores, evals/ADRs/runbooks, UX,
health routes, boundaries gate. Phase 5 (prove/harden it) is **in
progress** — this document is part of it.

"Core done" is not "live": `src/infra/money/*` (ledger, outbox,
webhook, reconciliation, secrets, quote-signing), tenancy/RBAC and the
WhatsApp adapter are unit-tested libraries that the order path does
not call yet (only `src/infra/db/shop-repo` is wired in). No real
payment has ever moved; PayPal is sandbox/Replay only.

Rating, two axes so neither flatters the other:

- **As a demo / engineering artefact: 5.5/10.** Deterministic rules,
  idempotent money decisions, redacted agent surface, 310+ tests,
  honest docs. Held back by unwired cores and missing response
  headers (below).
- **As a product taking real orders: 2/10.** One sample shop, no live
  payments, no onboarding/discovery, no RLS, no MFA, no real WhatsApp,
  no pen test. The blockers list at the end is the distance to 3+.

## Money-module coverage assessment

Method: Node 24 built-in coverage
(`node --experimental-strip-types --experimental-test-coverage --test …`)
over the money-adjacent suites. It only reports files those suites
import — it is **not** whole-repo coverage, and I/O modules that no
suite imports (below) are invisible to it, which is itself the finding.

Before this change (money-core + hardening + money-infra + domain):

| File                                | Line % | Branch % | Gap                                          |
| ----------------------------------- | ------ | -------- | -------------------------------------------- |
| `src/domain/money.ts`               | 92.3   | 86.7     | `subMoney`/`cmpMoney`/`formatMoney` untested |
| `src/lib/money-core.ts`             | 100    | 93.4     | —                                            |
| `src/lib/paypal-id.ts`              | 100    | 50.0     | rejection branches untested                  |
| `src/infra/money/ledger.ts`         | 100    | 88.9     | chargeback, invalid amounts                  |
| `src/infra/money/secrets.ts`        | 90.0   | 66.7     | `secretBoxFromEnv` untested                  |
| `src/infra/money/webhook.ts`        | 100    | 75.0     | malformed payloads                           |
| `src/infra/money/reconciliation.ts` | 100    | 83.3     | clean-match + boundary                       |
| `src/infra/money/outbox.ts`         | 100    | 91.7     | backoff cap, future/dup rows                 |
| `src/infra/money/events.ts`         | —      | —        | not imported by any suite                    |

After adding `src/lib/hardening-phase5.test.ts` (24 tests): every
money file above is at **100% line coverage**, branch coverage
89–100% (`money-core` 96.1, `security-headers` 92.3, `sign` 73.3 —
the uncovered sign branches are the env-key/warning paths).

Known gaps pinned as tests, **not** fixed (owners: domain/money-core):

1. `domain/money.ts` `cents()` accepts negative and unsafe-integer
   (`2**53`) values; only `Number.isInteger` is checked.
   `parseMoneyToCents` already rejects unsafe magnitudes.
2. `verifyCaptureDecision` does not trim the provider status:
   `" COMPLETED"` parks in `needs_attention`. Fail-closed, but a
   padding provider would park every capture.

**Untested money I/O (the real risk, unchanged by this change):**
`src/app/orders-money.ts` (324 lines: capture/track/refund execution),
`src/lib/paypal-rest.ts` (387), `src/lib/paypal.server.ts` (427) and
`src/lib/mcp.server.ts` (206) have no unit suites; they are exercised
only via the e2e script below (Replay mode) and the judge tour. A
recorded-fixture suite for PayPal REST responses (create/capture/
refund/track, error bodies, timeouts) is the highest-value next test
investment. It needs sandbox keys to record real fixtures — blocker.

## E2E judge-tour script

`scripts/e2e-judge-tour.mjs` (`npm run e2e:judge`). Playwright is not
a dependency and was **not** added: a browser stack (download, CI
weight, flake surface) is not justified to re-click nine buttons whose
backend is reachable over HTTP/MCP. Revisit when there is a real
onboarding flow or a second shop to regress.

It drives `/healthz`, `/readyz`, `/judge` (SSR shell) and MCP
`browse_menu`/`ask`/`place_order`/`order_status`, including cake
lead-time refusal, demand-gap + swap offer, idempotent retry,
same-key/different-cart rejection, `order_status` redaction,
over-limit non-capture and rogue-discount non-discount. Owner-gated
server-function steps (restore, publish, add-gap, capture/pickup/
refund, board commit) print `MANUAL` — never counted as passed.

Verified 2026-12-27 against a local demo dev server
(`AWNING_DEMO_MODE=1`, port 18081): **14 pass, 0 fail, 3 warn,
6 manual**. The 3 warns are the headers/CORS findings below.
`--expect-headers` promotes header warns to failures (verified: exit
1 today) — flip it on in CI the day the wiring lands.
Mutating steps refuse non-localhost bases without `--allow-remote`;
`--read-only` skips them.

## Load / rate-limit script

`scripts/load-rate-limit.mjs` (`npm run load:rate-limit`), zero deps.
Default: 90 MCP `browse_menu` POSTs at concurrency 10; the per-IP
in-memory bucket (60 burst, refill 60/min, `mcp.server.ts`) should
start returning 429. `--mode health` load-checks `/healthz` instead.
Localhost-only unless `--allow-remote`; hard cap 300 requests. This
proves the brake exists on one instance — not a shared-store quota,
not per-shop/per-key limits, and the bucket keys on
`x-forwarded-for`, so behind a proxy that does not strip client
supplied XFF the limit is spoofable. Shared-store limiting is still
deferred (ADR 0005).

Verified 2026-12-27 (same demo server, after the e2e run had spent
some bucket): **56×200, 34×429, first 429 at request #54**, p50
375ms / p95 1010ms (dev server + PGlite; not a performance claim).
Health mode: 50×200, p50 100ms.

## Security headers / CORS: findings + module

Inspected live (demo dev server, 2026-12-27): `/healthz`, `/readyz`,
`/judge` and `/shops/linden/mcp` returned **no** CSP,
`x-content-type-options`, `x-frame-options`, `referrer-policy` or
`permissions-policy`. MCP answered
`access-control-allow-origin: *` (hardcoded in `mcp.server.ts`
`cors()`), and an `OPTIONS` preflight was answered by Vite's dev
middleware, not the app — production preflight behaviour is therefore
unverified. `vercel.json` sets no headers either.

New module `src/lib/security-headers.ts` (pure, 100% line coverage):

- `securityHeaders({profile, https, cspReportOnly})` — `html` profile:
  CSP (`default-src 'self'`, `frame-ancestors 'none'`, `object-src
'none'`, `form-action 'self'`; `'unsafe-inline'` for script/style
  because SSR hydration/Tailwind inject inline — documented weakness,
  nonce plumbing is future work; Google Fonts origins allowed until
  fonts are self-hosted), `x-frame-options: DENY`, COOP/CORP
  `same-origin`. `api` profile (MCP/health): nosniff + referrer +
  permissions only, so cross-origin agent clients are not broken by
  CORP. HSTS + `upgrade-insecure-requests` only when `https` is true;
  no HSTS `preload` (irreversible-ish ops decision).
- `applySecurityHeaders(response, options)` — preserves
  status/body/multiple `Set-Cookie`.
- `parseOriginAllowlist` + `corsDecision(origin, allowlist)` — exact
  origin echo + `Vary: Origin`; unlisted/no origin gets no CORS grant
  (non-browser agents unaffected); wildcard only on explicit operator
  opt-in and never with credentials.
- `missingSecurityHeaders(...)` for scripts/CI.

### Wiring needed (integrator — routes/root/start are not Team E's)

1. New `src/start.ts` (verify auto-discovery against the installed
   TanStack Start version before relying on it; if it is not picked
   up, register the same middleware wherever the Start instance is
   created):

```ts
import { createMiddleware, createStart } from "@tanstack/react-start";
import { applySecurityHeaders } from "@/lib/security-headers";

const securityHeadersMiddleware = createMiddleware({ type: "request" }).server(
  async ({ request, pathname, next }) => {
    const result = await next();
    const isApi = pathname === "/healthz" || pathname === "/readyz" || pathname.endsWith("/mcp");
    const https =
      new URL(request.url).protocol === "https:" ||
      request.headers.get("x-forwarded-proto") === "https";
    return {
      ...result,
      response: applySecurityHeaders(result.response, {
        profile: isApi ? "api" : "html",
        https,
        // First deploy only: prove the CSP report-only, then drop this.
        cspReportOnly: process.env.AWNING_CSP_REPORT_ONLY === "1",
      }),
    };
  },
);

export const startInstance = createStart(() => ({
  requestMiddleware: [securityHeadersMiddleware],
}));
```

2. MCP CORS: in `src/lib/mcp.server.ts`, replace the hardcoded
   wildcard `cors()` with `corsDecision(request.headers.get("origin"),
parseOriginAllowlist(process.env.AWNING_CORS_ORIGINS))` and merge
   `decision.headers` (demo keeps `AWNING_CORS_ORIGINS=*` explicitly;
   unset = no browser CORS grant). Document the new env var in
   `.env.example` in the same change.
3. Then run `node scripts/e2e-judge-tour.mjs --expect-headers
--strict-cors` against the demo and add it to CI; both must pass
   before this is called done. Also re-check `OPTIONS` preflight on
   the production build (Nitro/Vercel), not just Vite dev.

Until 1–3 land, headers/CORS are **implemented as a module, not live**
— README says so.

## Blockers (unchanged, named so Phase 5 cannot fake past them)

- **PayPal keys**: no sandbox credentials connected, so no real
  sandbox create → approve → capture → refund has ever run; captures
  are Replay. Also blocks recorded-fixture tests and webhook
  certificate verification (needs webhook id + cert fetch).
- **WhatsApp**: adapter core + fake only; no Meta WhatsApp Business
  account, number, approved templates, or webhook route wired.
- **RLS**: tenancy/RBAC core + migration 0005 exist; Postgres
  row-level security policies are not enabled/proven, and the app
  still serves one sample shop. Do not onboard shop #2 before this.
- **MFA**: owner access is a shared token (Phase 0 gate); Better Auth
  scaffold exists but per-user identity + MFA are not enforced on
  owner actions.
- **Pen test**: none has been run. Threat model + injection evals
  exist; an external test (or at minimum a structured internal one
  against a non-demo deployment with headers wired) is required
  before live money.
- Also deferred: shared-store rate limits, KMS credential encryption,
  PITR backup/restore drill, signed spend mandates, self-hosted
  fonts (drops two CSP origins), CSP nonces.
