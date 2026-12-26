# Contributing

Thanks for looking. Awning is pre-1.0 and Phase 0 is about truth and safety, so small, verified changes beat large speculative ones.

## Setup

Requires Node 24 (`.nvmrc`). Zero keys needed for the demo:

```bash
npm ci
AWNING_DEMO_MODE=1 VITE_AUTH_ENABLED=false npm run dev
```

Open http://localhost:8080 and choose **Judge**. Configuration is documented in [.env.example](.env.example); demo mode and the owner token are explained in [SECURITY.md](SECURITY.md).

## Before you open a PR

Run the same checks CI runs, and make sure they pass:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

In the PR description: what changed, why, the risk (especially anything touching orders, payments, auth, or allergens), and the test evidence. Screenshots for UI changes.

## Money-path rules

These are not style preferences; breaking one is a bug even if tests pass:

- **Idempotency is client-supplied.** `place_order` requires a key; retries return the original order. Never mint a fresh key server-side per call.
- **Replay never touches live.** Demo/Replay state cannot overwrite live orders or refunds. Missing credentials park an order for attention — never fake a capture.
- **Never invent food facts.** Prices and allergens come from the owner, never from a model, a heuristic, or a keyword guess. Unknown allergen means "ask the shop".
- **The model proposes, code decides.** Rules are enforced by deterministic code; buyer-agent text stays untrusted data and cannot trigger tools.
- **No secrets in the repo.** Not in code, tests, fixtures, or `VITE_`-prefixed variables (those ship to the browser). Sandbox keys are pasted in the UI only.
- **Honest labels.** Linden is sample data, Replay ids are not PayPal payments, sandbox is not live. Docs and UI must keep saying so.

## Scope

Check the deferred list in the README before building something large — several obvious features (webhooks, ledger, RBAC, multi-tenancy) are sequenced deliberately. For anything beyond a small fix, open an issue first so the approach can be agreed before code is written.
