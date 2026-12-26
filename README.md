# Awning

A chalkboard café, open to AI agents, paid through PayPal.

Awning is the on-ramp for a shop that has no website and no catalog. It is not another "agent-ready storefront" pitch. The loop that matters: an agent asks for something that is not on the board, the owner adds it in one tap, and that same agent buys it. Turned-away demand — the asks a shop never sees — becomes a visible, quantified signal instead of a shrug at the counter.

Linden, the café in the demo, is sample data. It is not a real shop, and no real owner has run a day through Awning yet.

## Status: Phase 0 (truth & safety)

Awning is a working demo with a hardened money path, not a product taking real orders. What is true today:

- **Sandbox only. No real payment has ever moved.** PayPal calls target the sandbox, and until sandbox keys are connected, captures are labelled **Replay** — those ids are not PayPal payments.
- **Owner actions are gated.** Prices, rules, approvals, refunds, and board changes require the owner token (`AWNING_OWNER_TOKEN`, minimum 16 characters). The one exception is the fenced demo: with `AWNING_DEMO_MODE=1` and no token set, the sample shop permits owner actions without the token so the tour below runs with zero setup. Production with neither token nor demo mode fails closed — owner actions are denied to everyone. Never enable demo mode on a deployment holding real data or real credentials. See [SECURITY.md](SECURITY.md).
- **Orders are idempotent.** `place_order` requires a client-supplied idempotency key. A retry with the same key returns the original order instead of creating a second one; the same key with a different cart is rejected. Money-moving PayPal calls carry a `PayPal-Request-Id` derived deterministically from the shop, the idempotency key, and the operation, so it is stable across retries and restarts.
- **Replay is quarantined.** Demo/Replay orders cannot overwrite live orders or refunds. If a live order cannot reach PayPal (for example, credentials are missing), it parks for attention instead of being marked captured — the ledger never claims money moved when it didn't.
- **One sample shop.** Linden is hardcoded sample data. There is no onboarding, registry, or discovery yet, and buyer agents have no route to find a real shop. That is the next phase's problem, stated plainly.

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

Checks (the same ones CI runs):

```bash
npm run typecheck
npm run lint
npm test
npm run build   # ends with db:migrate, which skips without DATABASE_URL
```

## Configuration

Every variable the codebase reads is documented in [.env.example](.env.example), with required/optional and demo defaults. The short version:

| Variable | Needed for | Demo default |
|---|---|---|
| `AWNING_DEMO_MODE` | Fenced demo: owner actions without a token, sample shop only | `1` locally; **never** on a real deployment |
| `AWNING_OWNER_TOKEN` | Authorises owner-only actions when demo mode is off | Unset (unused in demo mode) |
| `DATABASE_URL` | Persistent Postgres; unset uses embedded in-memory PGlite that resets on restart | Unset |
| `XAI_API_KEY` | Reading a chalkboard photo with the vision model | Unset (sample board) |
| `VITE_AUTH_ENABLED` | Bundled sign-in scaffold on/off | `false` |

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

TanStack Start (React + server functions), Tailwind, AG Grid community (catalog, demand gaps, agent ledger, blocked attempts), MCP via the official TypeScript SDK, PayPal REST sandbox. Data lives in Postgres when `DATABASE_URL` is set, otherwise embedded PGlite; schema comes from `migrations/*.sql`.

The shape that matters: channels (in-app buyer, MCP) are adapters; the core is the catalogue truth (versioned board), the deterministic rules engine, the demand-gap signal, and the idempotent order/payment path. AI proposes — board extraction, matching, rule drafting — and code decides.

## Deferred

Deliberately not built yet, in rough order:

- Real (live) PayPal payments and per-shop merchant onboarding
- Full RBAC (owner/staff/buyer-agent roles) beyond the Phase 0 owner-token gate
- Multi-tenancy with row-level security (today: one sample shop)
- Envelope encryption with KMS for shop credentials
- PayPal webhooks as the source of truth for payment state (today: API responses + re-fetch)
- Append-only double-entry ledger and reconciliation
- Nightly real-sandbox smoke test (create → approve → capture → refund) in CI
- Buyer identity and notification, so a demand gap can actually close the loop
- Shop discovery/registry and the channels owners already use (WhatsApp first)

## Contributing & security

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and the money-path rules, and [SECURITY.md](SECURITY.md) for disclosure, demo-mode warnings, and owner-token guidance.

## License

MIT.
