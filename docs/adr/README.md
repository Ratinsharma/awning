# Architecture decision records

One page each: context, decision, consequences, status. Statuses are
honest: **Accepted** means implemented in the tree today; **Proposed**
means the decision is recorded but the implementation is deferred, and
the ADR says what stands in its place meanwhile. An ADR is never
evidence that a feature exists.

| ADR                                    | Decision                                                | Status                                               |
| -------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------- |
| [0001](0001-deterministic-rules.md)    | Deterministic rules: model proposes, code decides       | Accepted                                             |
| [0002](0002-replay-sandbox-live.md)    | Replay / sandbox / live are separate universes          | Accepted (sandbox only; live deferred)               |
| [0003](0003-idempotency.md)            | Client-supplied idempotency, stable PayPal request ids  | Accepted                                             |
| [0004](0004-pglite-postgres.md)        | PGlite for zero-config, Postgres when configured        | Accepted                                             |
| [0005](0005-mcp-surface.md)            | MCP as a public API surface, five tools                 | Accepted (anonymous); per-agent keys/scopes deferred |
| [0006](0006-tenancy-rbac.md)           | Tenancy and RBAC: `shop_id` everywhere, roles, RLS      | Proposed — single sample shop + owner token today    |
| [0007](0007-ledger-outbox-webhooks.md) | Append-only ledger, outbox, webhooks as source of truth | Proposed — not implemented                           |

New decisions get the next number, are added to this index in the same
PR, and supersede rather than edit an accepted ADR (mark the old one
Superseded by NNNN).
