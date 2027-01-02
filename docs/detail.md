# Awning — detail

Longer status, tour, configuration, and architecture moved out of the README. Limits and the CORS facts in the README are repeated here so this page does not drift back to the old scores or the old wildcard claim.

## Status

Limits that match the code and the docs: PayPal sandbox only, one sample shop (Linden), and no real payment has moved.

Awning is a working demo with a hardened money path, not a product taking real orders. What is true today:

- **Sandbox only. No real payment has moved.** PayPal calls target `https://api-m.sandbox.paypal.com` (`src/lib/paypal.server.ts`, `src/lib/paypal-rest.ts`). The toolkit client is constructed with `sandbox: true`. Until sandbox keys are connected, captures are labelled **Replay** — those ids are not PayPal payments.
- **Owner actions are gated.** Prices, rules, approvals, refunds, and board changes require the owner token (`AWNING_OWNER_TOKEN`, minimum 16 characters). The one exception is the fenced demo: with `AWNING_DEMO_MODE=1` and no token set, the sample shop permits owner actions without the token so the tour below runs with zero setup. Production with neither token nor demo mode fails closed — owner actions are denied to everyone. Never enable demo mode on a deployment holding real data or real credentials. See [SECURITY.md](../SECURITY.md).
- **Orders are idempotent.** `place_order` takes a client-supplied idempotency key (reuse the same key on every retry; if omitted the server generates and returns one, but a retry without it cannot be deduped). A retry with the same key returns the original order instead of creating a second one; the same key with a different cart is rejected. Money-moving PayPal calls carry a `PayPal-Request-Id` derived deterministically from the shop, the idempotency key, and the operation, so it is stable across retries and restarts.
- **Replay is quarantined.** Demo/Replay orders cannot overwrite live orders or refunds. If a live order cannot reach PayPal (for example, credentials are missing), it parks for attention instead of being marked captured — the ledger never claims money moved when it didn't.
- **One sample shop.** Linden is the only shop seeded (`migrations/0005_tenancy.sql`, `demo=true`, `live=false`). `AWNING_SHOPS` defaults to `linden`. There is no onboarding flow in this repo.
- **Phase 5 wiring is live.** Place/capture/refund write ledger + order_events + outbox atomically (single-statement CTEs), policy v2 decides with machine+human reasons, waitlist consent persists (hash-only contact), MCP keys are DB-scoped per shop, sessions check DB revocation + membership. Still not live: PayPal webhooks end-to-end (no keys), RLS, WhatsApp sending (fake adapter, notify rows park blocked).
- **Security headers and CORS are in the request path.** `src/start.ts` applies `applySecurityHeaders` (CSP, nosniff, frame, and referrer on HTML; the API profile on `/healthz`, `/readyz`, and paths ending in `/mcp`). `src/routes/shops/$slug/mcp.ts` calls `handleShopMcp` in `src/lib/mcp.server.ts`. That `cors()` sets `access-control-allow-origin` only when `AWNING_CORS_ORIGINS` has a comma-separated entry that is `*` or equals the request `Origin`. Unset env sends no `Allow-Origin`. It is not a hardcoded wildcard.

## Engineering status

| Area | Done today | Deferred / not true yet |
|---|---|---|
| Money path | Client idempotency keys, stable `PayPal-Request-Id`, unique PayPal ids, capture/refund re-fetch verification, `needs_attention` parking ([ADR 0003](adr/0003-idempotency.md)); ledger/outbox/webhook/reconciliation cores unit-tested (100% line coverage of money modules, [assessment](hardening-phase5.md)) | Live payments (no sandbox keys connected — Replay only), per-shop merchant onboarding, wiring ledger/outbox/webhooks into the order path, PayPal webhook certificate verification |
| Replay safety | Immutable order `mode`, replay quarantine, fail-closed parking, Replay labels ([ADR 0002](adr/0002-replay-sandbox-live.md)) | Nightly real-sandbox smoke (create → approve → capture → refund), per-shop kill switch |
| Auth | Owner-token gate, fail-closed production, redacted anonymous snapshot, demo fencing; tenancy/RBAC + scoped API-key cores and migration 0005 | Enforcing RBAC/per-user identity/MFA on owner actions, multi-tenancy + RLS enabled and proven, KMS credential encryption ([ADR 0006](adr/0006-tenancy-rbac.md)) |
| Rules & matching | Deterministic `authorize()`, compiled rule chips, untrusted-text fencing ([ADR 0001](adr/0001-deterministic-rules.md)) | Unparsed-rule reporting, dietary modifiers beyond nut-free, ambiguity detection — labelled eval todos, see [`evals/`](../evals/README.md) |
| Agent surface | MCP five tools, Cart-API-shaped issues, idempotent `place_order`, redacted `order_status`, optional MCP API key + shop allowlist, per-IP rate-limit brake (script-verified 429s) ([ADR 0005](adr/0005-mcp-surface.md)); security headers applied in `src/start.ts`; MCP CORS is an exact-origin allowlist (`AWNING_CORS_ORIGINS`; unset sends no `Allow-Origin`; `*` only when the allowlist contains `*`) | Per-agent scopes, signed spend mandates (cap is parsed from query text today), shared-store rate limits, pen test |
| Data | PGlite zero-config / Postgres when configured, numbered migrations, DB money CHECKs ([ADR 0004](adr/0004-pglite-postgres.md)) | PITR backups + proven restore drill, retention/DSAR automation ([data map](data-map.md)) |
| Evals & e2e | Synthetic matching/rules/injection/vision fixtures run against real code (`src/lib/evals.test.ts`, in `npm test`); scripted judge-tour equivalent + load/rate-limit probe (`npm run e2e:judge`, `npm run load:rate-limit`) | Real buyer phrasings, owner sentences, and chalkboard photos with consent; browser-level e2e (no Playwright yet — owner-gated steps are manual in the script) |
| Product | Judge tour, demand-gap loop on sample data, board re-sync diff, `/healthz` + `/readyz` | Real shop onboarding, real WhatsApp (fake adapter today)/QR channels, buyer identity + gap notifications, discovery/registry |

Decisions and their statuses: [`docs/adr/`](adr/README.md).
Threat model: [`docs/threat-model.md`](threat-model.md).
Runbooks: [money incidents](runbooks/incident-money.md) ·
[backup/restore](runbooks/backup-restore.md) ·
[deploy](runbooks/deploy.md).

## Judge tour

Run the quickstart below, open the app, and choose **Judge**. In order:

1. Restore the sample board.
2. Ask for a cake with one hour's notice. A rule blocks it.
3. Go live.
4. Ask for an oat-milk flat white and a gluten-free brownie.
5. Add the brownie from the demand gap.
6. Place the order. Tea is the alternative for the drink. The brownie is now real.
7. Capture, add pickup tracking, propose the refund, then approve it on the card. Propose 12 teas to see the same card for an order over the limit.
8. Run the rogue-agent attack. A discount code and a burst each stop on a named rule.
9. Compare the later chalkboard (scone price up, soup crossed out) and apply it.

Until sandbox keys are connected, captures are labelled **Replay**. Those ids are not PayPal payments.

## Quickstart

Requires Node 24 (see `.nvmrc`). Zero keys needed — demo mode, the sample board, and an embedded database:

```bash
npm ci
AWNING_DEMO_MODE=1 VITE_AUTH_ENABLED=false npm run dev
```

Open http://localhost:8080 and choose **Judge**.

Other checks:

```bash
npm run typecheck
npm run lint
npm test
node --experimental-strip-types --test src/lib/evals.test.ts  # eval fixtures only (also in npm test)
npm run build   # ends with db:migrate, which skips without DATABASE_URL
npm run e2e:judge        # scripted judge-tour equivalent vs a running demo (owner steps manual)
npm run load:rate-limit  # MCP rate-limit brake check (localhost demo only)
```

The eval suites in [`evals/`](../evals/README.md) are synthetic golden
fixtures (matching, rules compilation, injection, vision board text)
run against the real code, with known gaps labelled as todos and
counted in the output — no fake green.

## Configuration

Every variable the codebase reads is documented in [.env.example](../.env.example), with required/optional and demo defaults. The short version:

| Variable | Needed for | Demo default |
|---|---|---|
| `AWNING_DEMO_MODE` | Fenced demo: owner actions without a token, sample shop only | `1` locally; **never** on a real deployment |
| `AWNING_OWNER_TOKEN` | Authorises owner-only actions when demo mode is off | Unset (unused in demo mode) |
| `DATABASE_URL` | Persistent Postgres; unset uses embedded in-memory PGlite that resets on restart | Unset |
| `XAI_API_KEY` | Reading a chalkboard photo with the vision model | Unset (sample board) |
| `VITE_AUTH_ENABLED` | Bundled sign-in scaffold on/off | `false` |
| `AWNING_CORS_ORIGINS` | Exact browser origins allowed to call MCP. `*` only if listed. Unset sends no `Allow-Origin` | Unset |

There are no `PAYPAL_*` variables: sandbox keys are pasted in the UI (below) and never stored in the environment, database, or repo. Anything prefixed `VITE_` is baked into the browser bundle — public, never a secret.

## Agent endpoint

`/shops/linden/mcp` speaks MCP Streamable HTTP (official TypeScript SDK).

Tools: `browse_menu`, `ask`, `quote`, `place_order`, `order_status`.

`place_order` requires an idempotency key (see Status). `ask` and `quote` return Cart API v1-shaped `validation_issues` and `resolution_options` (`SUGGEST_ALTERNATIVE`, `REMOVE_ITEM`, `WAIT_FOR_RESTOCK`, `MODIFY_CART`). That is alignment with the shape, not a call to PayPal's hosted cart.

There is also an in-app buyer, so the loop works without an MCP client.

Buyer-agent text is untrusted: it is wrapped in `<untrusted_input>` tags before it reaches a model or an agent response, cannot trigger tools, and only zod-validated fields reach the rules engine.

## PayPal

Sandbox only, and only after a Client ID and Secret are pasted on the shop's Sandbox tab. Keys are kept in browser session storage and in process memory. They are not written to the database or this repo.

| Moment | Call |
|---|---|
| Go live | `POST /v1/catalogs/products` |
| Checkout | `POST /v2/checkout/orders` |
| After approval | `GET /v2/checkout/orders/{id}` then `POST .../capture` |
| Pickup | `POST /v2/checkout/orders/{id}/track` |
| Refund | `POST /v2/payments/captures/{id}/refund` then `GET /v2/payments/refunds/{id}` |

Honest limits:

- Catalog products have no price field. Prices, stock, and allergens stay in Awning, linked by the PayPal product id.
- The demo shop checks out as one sandbox merchant. Production would onboard each shop as merchant of record.
- Intent and cart signatures follow the AP2 shape (cap, constraints, merchant-signed cart, buyer approval). This is not a certified AP2 implementation.
- Approve the live order as the **Personal** sandbox buyer, not the business app owner.
- Before an order is created, Awning checks that quantity × unit price, rounded to 2 decimals, equals the order total. Refunds and over-limit orders stop on a one-tap owner approval card: "AI proposes → Rules check → Owner approves → PayPal confirms".

## Rules

Plain language is compiled into chips. From then on, `authorize()` enforces them deterministically. The model does not decide.

The sample sentence is: 24 hours' notice for cakes, max 10 per order, no discounts, 8 orders a minute.

## Architecture

```mermaid
flowchart LR
  subgraph Channels["Channels (adapters)"]
    Buyer["In-app buyer"]
    MCP["MCP per shop<br/>browse_menu · ask · quote<br/>place_order · order_status"]
    Owner["Owner console<br/>approval cards, board, gaps"]
  end
  subgraph Core["Core (deterministic, owned)"]
    Gate["Owner-token gate<br/>redacted anonymous snapshot"]
    Rules["Rules engine<br/>compileRules → authorize()"]
    Match["Matching<br/>clauses → matchClause"]
    Gaps["Demand gaps"]
    Orders["Orders<br/>idempotency keys, immutable mode<br/>replay quarantine, needs_attention"]
  end
  subgraph AI["AI plane (proposes, never decides)"]
    Vision["Vision: board photo → draft items"]
  end
  DB[("Postgres, or embedded<br/>PGlite when unconfigured")]
  PayPal["PayPal sandbox<br/>(Replay when no keys)"]

  Buyer --> Match
  MCP --> Match
  Match --> Rules
  Match --> Gaps
  Rules --> Orders
  Owner --> Gate --> Orders
  Vision -. "draft, owner confirms diff" .-> Owner
  Orders --> DB
  Gaps --> DB
  Orders --> PayPal
```

TanStack Start (React + server functions), Tailwind, MCP via the official TypeScript SDK, PayPal REST sandbox. Data lives in Postgres when `DATABASE_URL` is set, otherwise embedded PGlite; schema comes from `migrations/*.sql`.

The shape that matters: channels (in-app buyer, MCP) are adapters; the core is the catalogue truth (versioned board), the deterministic rules engine, the demand-gap signal, and the idempotent order/payment path. AI proposes — board extraction, matching, rule drafting — and code decides. Why it is shaped this way: [`docs/adr/`](adr/README.md).

## Deferred

Deliberately not built yet, in rough order:

- Real (live) PayPal payments and per-shop merchant onboarding — blocked on sandbox keys even for a real sandbox capture
- Enforced RBAC + per-user identity/MFA beyond the Phase 0 owner-token gate (cores exist)
- Multi-tenancy with row-level security enabled and proven (today: one seeded sample shop, Linden)
- Envelope encryption with KMS for shop credentials
- Wiring the ledger/outbox/webhook/reconciliation cores into the order path; PayPal webhook certificate verification
- Nightly real-sandbox smoke test (create → approve → capture → refund) in CI
- Buyer identity and notification, so a demand gap can actually close the loop
- Shop discovery/registry and the channels owners already use (real WhatsApp first; fake adapter today)
- An external penetration test before any live money

Security headers and the MCP CORS allowlist are not on this list. `src/start.ts` applies the headers. `src/lib/mcp.server.ts` applies the allowlist.

## Contributing and security

See [CONTRIBUTING.md](../CONTRIBUTING.md) for setup, the money-path rules, and how to add eval fixtures/ADRs; [SECURITY.md](../SECURITY.md) for disclosure, demo-mode warnings, and owner-token guidance; [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) for community standards; and [CHANGELOG.md](../CHANGELOG.md) for what changed, phase by phase.
