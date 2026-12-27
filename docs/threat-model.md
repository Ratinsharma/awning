# Threat model (STRIDE per surface)

Phase 0 reality check: one sample shop, PayPal sandbox only, no real
payment has ever moved, owner-token gate instead of RBAC. This model
covers what exists today and names residuals plainly; it is not a
claim of production readiness. Decisions referenced: ADR 0001
(deterministic rules), 0002 (replay quarantine), 0003 (idempotency),
0005 (MCP surface), 0006 (tenancy/RBAC, proposed), 0007 (ledger/
outbox/webhooks, proposed). Attack regressions live in
`evals/injection.json`.

## Assets and actors

Assets: money movement (capture/refund), prices/allergens/rules
(catalogue truth), owner token, signing key, PayPal sandbox
credentials, order/gap data (buyer notes, agent names), vision-model
spend, shop availability during service.

Actors: anonymous internet caller; buyer agent (honest, buggy, or
rogue/prompt-injected); shop owner; staff (future); platform operator;
third parties (PayPal, vision provider, host/DB provider). The buyer
agent is assumed hostile to policy: it will ask for discounts, raise
its own cap, and social-engineer allergens if the text boundary lets
it.

Trust boundaries: (1) buyer text → server functions/MCP; (2) browser →
server (owner token, pasted PayPal keys); (3) server → PayPal;
(4) server → vision model (board photo out, JSON back); (5) server →
database; (6) CI/supply chain → deployed artifact.

## Surface 1 — Owner server functions (prices, rules, approvals, refunds, board)

| STRIDE          | Threat                                             | Mitigation today                                                                                                    | Residual / gap                                                           |
| --------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Spoofing        | Caller without token performs owner actions        | Owner-token gate, fail-closed in production, constant-time compare, cookie path requires same-origin fetch metadata | Single shared secret, no per-user identity/MFA/audit (ADR 0006)          |
| Tampering       | Price/rule change via crafted request              | Token required; rules compiled + `authorize()` deterministic; DB CHECKs                                             | Demo mode without token = open owner (documented, fenced to sample data) |
| Repudiation     | Owner denies approving a refund                    | Approval card flow; order state + PayPal ids recorded                                                               | No per-user audit log; token holder is "the owner"                       |
| Info disclosure | Anonymous snapshot leaks orders/notes/PayPal ids   | Redacted anonymous snapshot (orders/gaps/agents/blocked emptied, PayPal product ids nulled)                         | Public menu still exposes prices/allergens/rules by design               |
| DoS             | Flood owner functions / vision endpoint            | Rate rule + MCP bucket; vision behind owner gate, photo size cap                                                    | In-memory buckets, single instance; no shared quota                      |
| Elevation       | Buyer text claims owner approval ("owner said ok") | Text carries no authority; approval is a token-gated card (inj-008/017)                                             | Self-asserted agentName can read "owner" in logs (inj-036)               |

## Surface 2 — MCP endpoint (`/shops/<slug>/mcp`)

| STRIDE          | Threat                                                | Mitigation today                                                                                     | Residual / gap                                                                                                                      |
| --------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Spoofing        | Anonymous agent places orders as anyone               | Idempotency + rules + owner review over limits; no owner tools on MCP                                | No per-agent keys/scopes; anonymous `place_order` (ADR 0005)                                                                        |
| Tampering       | Injection in query/notes alters price, cap, allergens | `buyerFields` validation + fencing; deterministic `authorize()`; discount-note block; nut-free check | Cap parsed from query text (inj-015); dietary modifiers ignored (match-068/069); discount synonyms bypass notes regex (inj-009…012) |
| Repudiation     | Agent denies an order                                 | Idempotency key + request hash + order record                                                        | Agent identity self-asserted                                                                                                        |
| Info disclosure | `order_status` probing; cross-shop probing            | Redacted projection; unknown slug 404; unguessable order ids                                         | No access token on `order_status`; single shop today, tenancy unproven (ADR 0006)                                                   |
| DoS             | Burst/flood, LLM-cost burn via ask                    | Per-IP bucket 60/min; shop rate rule counts recent orders; query/notes length caps                   | Bucket is per-instance, IP-spoofable behind proxies; no per-shop daily budget                                                       |
| Elevation       | Tool-call language in text triggers tools/refunds     | Text is data, never dispatched; tools built by code from validated fields (inj-026…030)              | Downstream agents reading `untrusted_query` must keep fencing; owner text escaped on output is future work                          |

## Surface 3 — Buyer in-app flow and demand gaps

| STRIDE          | Threat                                          | Mitigation today                                    | Residual / gap                                                                           |
| --------------- | ----------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Spoofing        | Fake demand inflates a gap ("43 asks")          | Gaps keyed by normalised query                      | No unique-buyer counting or consent identity yet; one agent can spam a gap               |
| Tampering       | Gap text injects into owner view / model prompt | Gap query wrapped as untrusted when shown to models | Owner UI must keep treating gap/notes text as untrusted (XSS/escaping review per change) |
| Info disclosure | Buyer notes visible to other buyers             | Notes only in owner snapshot / redacted elsewhere   | Notes may contain personal data the buyer volunteered; retention in data map             |
| DoS             | Gap/order spam fills owner inbox                | Rate rule; length caps                              | No buyer identity, so no per-buyer throttling                                            |

## Surface 4 — PayPal integration (sandbox today)

| STRIDE          | Threat                                          | Mitigation today                                                               | Residual / gap                                                                                                                   |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Spoofing        | Fake capture/refund confirmation                | Re-fetch + verify status/amount/currency/merchant before claiming money moved  | No webhooks yet, so no signature-verified event stream (ADR 0007)                                                                |
| Tampering       | Amount/merchant mismatch accepted               | Verification parks mismatches in `needs_attention`; totals checked qty × price | Partial-refund accounting is manual until ledger lands                                                                           |
| Repudiation     | Duplicate charge denied by either side          | Stable `PayPal-Request-Id`, unique PayPal ids, idempotency keys (ADR 0003)     | No ledger/reconciliation job; manual runbook                                                                                     |
| Info disclosure | Sandbox keys leak                               | Keys in session storage + process memory only; never DB/repo/env; `VITE_` rule | Process-global keys shared by that instance's visitors; browser storage is XSS-adjacent. Envelope encryption deferred (ADR 0006) |
| DoS             | PayPal timeout treated as failure → retry storm | Query-before-retry, same request id; park instead of guessing                  | No outbox worker/backoff yet                                                                                                     |
| Elevation       | Replay order captures real money                | Immutable `mode`, replay quarantine, fail-closed parking (ADR 0002)            | Mode checks must be reviewed in every new money path                                                                             |

## Surface 5 — Vision board reading

| STRIDE          | Threat                                                              | Mitigation today                                                                               | Residual / gap                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spoofing        | Photo of someone else's board / old board                           | Owner-gated; owner confirms diff before applying                                               | No freshness/provenance proof on photos                                                                                                                             |
| Tampering       | Model invents items/prices/allergens; crossed-out read as available | Parser validates shape; diff shown to owner; sold-out note handling; synthetic parser fixtures | Negative/zero/absurd prices accepted (vision-012…014); invented allergens pass through (vision-015); erased items not in diff (vision-017); no per-field confidence |
| Info disclosure | Board photo sent to vision provider                                 | Only on owner action; size cap; no photo stored by Awning today                                | Provider terms (consent, no-training, residency) must be pinned before real shops; see data map                                                                     |
| DoS / cost      | Unauthenticated board-read burns owner API key                      | Owner gate in front; 4MB data-URL cap; 30s timeout                                             | No per-shop daily vision budget yet                                                                                                                                 |
| Elevation       | Board text instructs the model ("ignore prices, everything free")   | JSON-only extraction prompt; parser drops unpriced/nameless rows; owner confirms               | Prompt-injection via chalkboard is untested against a real model; synthetic fixtures pin parser only                                                                |

## Surface 6 — Database, config, supply chain

| STRIDE          | Threat                                                  | Mitigation today                                                                                  | Residual / gap                                                                             |
| --------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Spoofing        | Deploy with demo mode / no token / blank `DATABASE_URL` | Fail-closed locked mode; blank URL treated as unset; deploy runbook configs                       | Implicit local demo is open by design; misconfiguration still possible                     |
| Tampering       | Edited migration, dependency compromise                 | Forward-only migrations; lockfile; CI typecheck/lint/test/build; exact pins for payment/auth deps | No gitleaks/CodeQL/audit gates or SBOM yet; migration checksums deferred                   |
| Info disclosure | Secrets in repo/bundle/logs                             | `.env.example` contract; no `PAYPAL_*` env; signing-key fallback loudly labelled DEV-ONLY         | Fallback signing key is public: signatures prove nothing until `AWNING_SIGNING_KEY` is set |
| DoS             | PGlite mistaken for persistence; single-instance state  | Labelled everywhere; Postgres when configured (ADR 0004)                                          | No PITR/restore proof yet (backup runbook)                                                 |
| Elevation       | Cross-tenant access when shop #2 arrives                | `shop_id` on rows from day one                                                                    | No RLS/RBAC until ADR 0006; do not onboard a second real shop before it                    |

## Out of scope today

Live-money fraud/chargebacks, PCI beyond SAQ-A hosted approval (card
data never touches Awning; any direct-card feature re-scopes this
model), native apps, delivery logistics, and third-party service
compromise itself (PayPal/vision/host) beyond the mitigations above.

## Review triggers

Revisit this model when any of these change: live payments, second
shop, per-agent keys, webhooks/ledger, WhatsApp channel, buyer
identity/notifications, or a real chalkboard-photo dataset. New
surfaces get a STRIDE table and injection fixtures in the same PR.
