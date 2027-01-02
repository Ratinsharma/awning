# Awning

A chalkboard café, open to AI agents, paid through PayPal.

## What it does

Awning is the on-ramp for a shop with no website and no catalog. An agent asks for something that is not on the board, the owner adds it in one tap, and that same agent can buy it. Asks the counter would miss stay visible as demand gaps.

Linden is the sample shop. Agents call `/shops/linden/mcp` (MCP Streamable HTTP). Tools: `browse_menu`, `ask`, `quote`, `place_order`, `order_status`. An in-app buyer runs the same loop. Buyer text is untrusted: it is fenced before a model sees it, and only zod-validated fields reach the rules. Plain-language rules compile to chips. `authorize()` enforces them. The model does not decide.

`place_order` is idempotent on a client key. The same key returns the original order. The same key with a different cart is rejected. PayPal calls send a `PayPal-Request-Id` derived from the shop, the key, and the operation. Replay orders cannot overwrite live orders. A live order that cannot reach PayPal parks for attention and is not marked captured.

Owner actions (prices, rules, approvals, refunds, board changes) require `AWNING_OWNER_TOKEN` of at least 16 characters. `AWNING_DEMO_MODE=1` with no token opens those actions on the sample shop so a local tour needs no setup. Production with neither token nor demo mode denies owner actions. Do not set demo mode where real data or credentials live. See [SECURITY.md](SECURITY.md).

`src/start.ts` applies `applySecurityHeaders` on every request. HTML responses get CSP, nosniff, frame, and referrer headers. `/healthz`, `/readyz`, and paths ending in `/mcp` get the API profile. MCP CORS is an exact-origin allowlist in `src/lib/mcp.server.ts`. It sets `access-control-allow-origin` only when `AWNING_CORS_ORIGINS` has a comma-separated entry that is `*` or equals the request `Origin`. Unset means no `Allow-Origin`. It is not a hardcoded wildcard.

With no `DATABASE_URL`, `src/lib/db.ts` uses an in-memory PGlite instance and resets it when the process restarts. A set `DATABASE_URL` selects the Neon client. Schema comes from `migrations/*.sql`.

The sample rules are 24 hours' notice for cakes, a max of 10 per order, no discounts, and 8 orders a minute.

Status table, judge tour, configuration, PayPal calls, and the architecture diagram: [docs/detail.md](docs/detail.md).

## What it can't do

- **PayPal sandbox only.** Checkout, capture, refund, catalog, and tracking use `https://api-m.sandbox.paypal.com`. The toolkit client is constructed with `sandbox: true`.
- **One sample shop.** `migrations/0005_tenancy.sql` seeds Linden (`demo=true`, `live=false`). `AWNING_SHOPS` defaults to `linden`.
- **No real payment has moved.** Without pasted sandbox keys, captures are labelled Replay. Those ids are not PayPal payments. Keys stay in browser session storage and process memory, not in the database or this repo.

## How to run it

Node 24 (see `.nvmrc`). No keys required:

```bash
npm ci
AWNING_DEMO_MODE=1 VITE_AUTH_ENABLED=false npm run dev
```

Open http://localhost:8080 and choose **Judge**. Every variable is listed in [.env.example](.env.example).

## Tests

`npm test` on 2027-01-02: **357 pass, 0 fail.**

## License

MIT. See [LICENSE](LICENSE).
