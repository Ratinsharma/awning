# ADR 0005 — MCP surface: five tools, untrusted text, no silent authority

- Status: Accepted (anonymous surface); per-agent keys and scopes deferred
- Date: 2026-12-27

## Context

Awning's agent channel is an MCP server per shop
(`/shops/<slug>/mcp`, Streamable HTTP, official TypeScript SDK). MCP is
a public API whether we call it one or not: any agent on the internet
can call it, prompt-inject through it, flood it, and probe it for
other shops' data. The surface must be small, shaped for agents
(validation issues with resolution options, not prose errors), and
incapable of granting authority the caller did not present.

## Decision

- Five tools only: `browse_menu`, `ask`, `quote`, `place_order`,
  `order_status`. Inputs are zod-validated; buyer text passes
  `buyerFields` (length caps, control-character and fence-tag
  stripping, `<untrusted_input>` wrapping) before any use (ADR 0001).
- `ask`/`quote` return Cart-API-shaped `validation_issues` and
  `resolution_options` (`SUGGEST_ALTERNATIVE`, `REMOVE_ITEM`,
  `WAIT_FOR_RESTOCK`, `MODIFY_CART`) so an agent can act without
  parsing sentences. Alternatives are named offers requiring explicit
  acceptance (`use_alternatives`), never silent substitution.
- `place_order` requires the idempotency contract of ADR 0003 and
  returns the key, duplicate flag, mode, and validation issues.
  `order_status` returns a redacted projection (no notes, signatures,
  PayPal capture/refund ids, or idempotency keys).
- Owner actions are not MCP tools. Prices, rules, approvals, and
  refunds require the owner token on server functions (ADR 0006);
  nothing a buyer agent types — including calling itself "owner" —
  grants them (injection inj-036).
- Abuse brake today: per-IP in-memory token bucket on MCP POSTs
  (60/min) plus the shop's deterministic rate rule. That bucket is a
  Phase 0 brake, not a quota system. CORS is an exact-origin allowlist
  (`AWNING_CORS_ORIGINS` in `src/lib/mcp.server.ts`). Unset sends no
  `access-control-allow-origin`. `*` is sent only when the allowlist
  contains `*`. Security headers are applied in `src/start.ts`.

## Consequences

- The surface is contract-testable and small enough to threat-model
  (`docs/threat-model.md`). The injection corpus in `evals/` is the
  regression suite for the text boundary.
- Known gaps, recorded not hidden: anonymous `place_order` (no
  per-agent API keys or browse/quote/order scopes), spend cap parsed
  from the query itself instead of a server-verified signed mandate
  (inj-015), self-asserted agent names, `order_status` authorised by
  unguessable id alone (no 128-bit access token hashed at rest yet),
  `*` CORS only when the operator puts `*` in `AWNING_CORS_ORIGINS`,
  single-instance rate limiting, and vision/LLM cost
  exposure if board-reading is ever exposed without the owner gate.
- Deferred in order: per-agent hashed API keys with scopes, signed
  spend mandates, token buckets in a shared store, MCP schema snapshot
  contract test (breaking change
  = visible diff), and generated MCP docs from the zod schemas so docs
  cannot drift.
