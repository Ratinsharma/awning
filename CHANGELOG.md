# Changelog

All notable changes to Awning are recorded here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Awning is
pre-1.0: no releases are tagged yet, versions are not promised, and
"live" still means PayPal sandbox — no real payment has ever moved.

## Unreleased

### Changed

- README is a short front door. The status table, judge tour, and
  architecture diagram moved to `docs/detail.md`. The 6.5/10 and
  2.5/10 scores are gone. Security docs match the code: `src/start.ts`
  applies security headers, and MCP CORS is an exact-origin allowlist
  (`AWNING_CORS_ORIGINS`), not a hardcoded `*`.

### Added

- Eval fixtures and runner: synthetic matching (72), rules-compilation
  (44), injection (36), and vision board-text (17) suites in `evals/`,
  executed by `src/lib/evals.test.ts` against the real matcher, rules
  compiler, `authorize()`, untrusted-text handling, and vision parser.
  Known gaps are labelled `todo` / `assert-safe` with reasons and
  counted in test output — no fake green. Run standalone:
  `node --experimental-strip-types --test src/lib/evals.test.ts`
  (not yet wired into `npm test`/CI).
- Architecture decision records 0001–0007 in `docs/adr/`
  (deterministic rules; replay/sandbox/live; idempotency;
  PGlite/Postgres; MCP surface; tenancy/RBAC proposed; ledger/outbox/
  webhooks proposed), with honest Accepted vs Proposed statuses.
- Runbooks in `docs/runbooks/`: money incidents (duplicate charge,
  stuck capture, reconciliation diff), backup/restore, deploy.
- `docs/threat-model.md` (STRIDE per surface) and `docs/data-map.md`
  (inventory, proposed retention, manual DSAR/erasure procedures).
- README architecture diagram (Mermaid), engineering status table,
  and links to ADRs/evals/runbooks; CONTRIBUTING eval/ADR guidance;
  SECURITY known-limitations expanded (cap-from-query, allergen
  unknowns, vision price validation, MCP CORS/rate limits, signing-key
  fallback).
- `CODE_OF_CONDUCT.md`, GitHub issue templates, and a pull request
  template with money-path risk and test-evidence sections.

## 2026-12-26 — Phase 0: truth & safety

### Added

- CI (typecheck, lint, test, build on Node 24), `.env.example`
  documenting every variable the codebase reads, honest README and
  SECURITY policy (demo-mode warning, owner-token guidance).

### Changed

- Owner-token auth gate: owner actions (prices, rules, approvals,
  refunds, board changes) require `AWNING_OWNER_TOKEN` outside the
  fenced demo; production with neither token nor demo mode fails
  closed. Anonymous callers receive a redacted snapshot.
- Idempotency and replay quarantine: client-supplied idempotency keys
  with request-hash conflict detection, stable `PayPal-Request-Id`
  derivation, unique PayPal order/capture/refund ids, immutable order
  `mode`, capture/refund re-fetch verification, and
  `needs_attention` parking instead of fake captures.

### Removed

- Scaffold/dead code and 41 unused dependencies; fresh-clone test
  baseline restored.

## 2026-11-12 — Initial demo

### Added

- Chalkboard café demo (Linden, sample data): board photo re-sync
  with diff, demand-gap loop (unmatched ask → owner adds item → agent
  buys), judge tour, rogue-agent attack demo.
- MCP endpoint (`browse_menu`, `ask`, `quote`, `place_order`,
  `order_status`) with Cart-API-shaped validation issues, plain-
  language rules compiled to deterministic checks, owner approval
  cards for refunds/over-limit orders, and PayPal sandbox checkout
  with labelled Replay when no sandbox keys are connected.
- Untrusted buyer-text handling: validation, length caps, and
  `<untrusted_input>` fencing.
